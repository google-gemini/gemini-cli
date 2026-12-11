/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import toml from '@iarna/toml';
import { z } from 'zod';
import { fileURLToPath } from 'node:url';
import { debugLogger } from '../utils/debugLogger.js';
import { type SandboxPermissions } from '../services/sandboxManager.js';
import { deduplicateAbsolutePaths } from '../utils/paths.js';
import { normalizeCommand } from '../utils/shell-utils.js';

export const SandboxModeConfigSchema = z.object({
  network: z.boolean(),
  readonly: z.boolean(),
  approvedTools: z.array(z.string()),
  allowOverrides: z.boolean().optional(),
  yolo: z.boolean().optional(),
});

export const PersistentCommandConfigSchema = z.object({
  allowed_paths: z.array(z.string()).optional(),
  allow_network: z.boolean().optional(),
});

export const SandboxTomlSchema = z.object({
  modes: z.object({
    plan: SandboxModeConfigSchema,
    default: SandboxModeConfigSchema,
    accepting_edits: SandboxModeConfigSchema,
  }),
  commands: z.record(z.string(), PersistentCommandConfigSchema).default({}),
});

export type SandboxModeConfig = z.infer<typeof SandboxModeConfigSchema>;
export type PersistentCommandConfig = z.infer<
  typeof PersistentCommandConfigSchema
>;
export type SandboxTomlSchemaType = z.infer<typeof SandboxTomlSchema>;

export class SandboxPolicyManager {
  private static _DEFAULT_CONFIG: SandboxTomlSchemaType | null = null;
  /**
   * The most recent policy that parsed successfully. Keeping one entry (rather
   * than an unbounded per-path map) is enough for a reload of the active policy
   * and avoids retaining every config path a short-lived process touches.
   */
  private static _LAST_KNOWN_GOOD: {
    configPath: string;
    config: SandboxTomlSchemaType;
  } | null = null;

  private static get DEFAULT_CONFIG(): SandboxTomlSchemaType {
    if (!SandboxPolicyManager._DEFAULT_CONFIG) {
      const __filename = fileURLToPath(import.meta.url);
      const __dirname = path.dirname(__filename);
      const defaultPath = path.join(
        __dirname,
        'policies',
        'sandbox-default.toml',
      );
      try {
        const content = fs.readFileSync(defaultPath, 'utf8');
        if (typeof content !== 'string') {
          SandboxPolicyManager._DEFAULT_CONFIG = {
            modes: {
              plan: {
                network: false,
                readonly: true,
                approvedTools: [],
                allowOverrides: true,
              },
              default: {
                network: false,
                readonly: false,
                approvedTools: [],
                allowOverrides: true,
              },
              accepting_edits: {
                network: false,
                readonly: false,
                approvedTools: ['sed', 'grep', 'awk', 'perl', 'cat', 'echo'],
                allowOverrides: true,
              },
            },
            commands: {},
          };
          return SandboxPolicyManager._DEFAULT_CONFIG;
        }
        SandboxPolicyManager._DEFAULT_CONFIG = SandboxTomlSchema.parse(
          toml.parse(content),
        );
      } catch (e) {
        debugLogger.error(`Failed to parse default sandbox policy: ${e}`);
        throw new Error(`Failed to parse default sandbox policy: ${e}`);
      }
    }
    return SandboxPolicyManager._DEFAULT_CONFIG;
  }

  /**
   * Policy used when the configured file exists but cannot be read or parsed and
   * no valid policy has been loaded in this process yet. It applies the most
   * restrictive settings instead of widening to DEFAULT_CONFIG.
   */
  private static get FAIL_CLOSED_CONFIG(): SandboxTomlSchemaType {
    return {
      modes: {
        plan: {
          network: false,
          readonly: true,
          approvedTools: [],
          allowOverrides: false,
        },
        default: {
          network: false,
          readonly: true,
          approvedTools: [],
          allowOverrides: false,
        },
        accepting_edits: {
          network: false,
          readonly: true,
          approvedTools: [],
          allowOverrides: false,
        },
      },
      commands: {},
    };
  }

  private config: SandboxTomlSchemaType;
  private readonly configPath: string;
  private sessionApprovals: Record<string, SandboxPermissions> = {};

  constructor(customConfigPath?: string) {
    this.configPath =
      customConfigPath ??
      path.join(os.homedir(), '.gemini', 'policies', 'sandbox.toml');
    this.config = this.loadConfig();
  }

  private isProtectedKey(key: string): boolean {
    return key === '__proto__' || key === 'constructor' || key === 'prototype';
  }

  private loadConfig(): SandboxTomlSchemaType {
    if (!fs.existsSync(this.configPath)) {
      return SandboxPolicyManager.DEFAULT_CONFIG;
    }

    const configKey = path.resolve(this.configPath);
    try {
      const content = fs.readFileSync(this.configPath, 'utf8');
      const config = SandboxTomlSchema.parse(toml.parse(content));
      SandboxPolicyManager._LAST_KNOWN_GOOD = { configPath: configKey, config };
      return config;
    } catch (e) {
      debugLogger.error(`Failed to parse sandbox.toml: ${e}`);

      // A policy file that exists but cannot be read is not the same as no policy:
      // falling back to the built-in default would silently drop the operator's
      // restrictions. Keep the last valid policy, or apply the read-only fallback
      // if this process has not loaded a valid policy yet.
      const lastKnownGood =
        SandboxPolicyManager._LAST_KNOWN_GOOD?.configPath === configKey
          ? SandboxPolicyManager._LAST_KNOWN_GOOD.config
          : null;
      if (lastKnownGood) {
        debugLogger.error(
          `Using the last valid sandbox policy for ${this.configPath}. Fix the file to apply policy changes.`,
        );
        return lastKnownGood;
      }

      debugLogger.error(
        `Using a read-only fallback sandbox policy for ${this.configPath}. Fix the file to restore the configured policy.`,
      );
      return SandboxPolicyManager.FAIL_CLOSED_CONFIG;
    }
  }

  private saveConfig(): void {
    try {
      const dir = path.dirname(this.configPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      const content = toml.stringify(this.config as unknown as toml.JsonMap);
      fs.writeFileSync(this.configPath, content);
    } catch (e) {
      debugLogger.error(`Failed to save sandbox.toml: ${e}`);
    }
  }

  getModeConfig(
    mode: 'plan' | 'accepting_edits' | 'default' | 'yolo' | string,
  ): SandboxModeConfig {
    if (mode === 'yolo') {
      return {
        network: true,
        readonly: false,
        approvedTools: [],
        allowOverrides: true,
        yolo: true,
      };
    }
    if (mode === 'plan') return this.config.modes.plan;
    if (mode === 'accepting_edits' || mode === 'autoEdit')
      return this.config.modes.accepting_edits;
    if (mode === 'default') return this.config.modes.default;

    // Default fallback
    return this.config.modes.default ?? this.config.modes.plan;
  }

  getCommandPermissions(commandName: string): SandboxPermissions {
    const normalized = normalizeCommand(commandName);
    if (this.isProtectedKey(normalized)) {
      return {
        fileSystem: { read: [], write: [] },
        network: false,
      };
    }
    const persistent = this.config.commands[normalized];
    const session = this.sessionApprovals[normalized];

    return {
      fileSystem: {
        read: [
          ...(persistent?.allowed_paths ?? []),
          ...(session?.fileSystem?.read ?? []),
        ],
        write: [
          ...(persistent?.allowed_paths ?? []),
          ...(session?.fileSystem?.write ?? []),
        ],
      },
      network: persistent?.allow_network || session?.network || false,
    };
  }

  addSessionApproval(
    commandName: string,
    permissions: SandboxPermissions,
  ): void {
    const normalized = normalizeCommand(commandName);
    if (this.isProtectedKey(normalized)) {
      return;
    }
    const existing = this.sessionApprovals[normalized] || {
      fileSystem: { read: [], write: [] },
      network: false,
    };

    this.sessionApprovals[normalized] = {
      fileSystem: {
        read: deduplicateAbsolutePaths([
          ...(existing.fileSystem?.read ?? []),
          ...(permissions.fileSystem?.read ?? []),
        ]),
        write: deduplicateAbsolutePaths([
          ...(existing.fileSystem?.write ?? []),
          ...(permissions.fileSystem?.write ?? []),
        ]),
      },
      network: existing.network || permissions.network || false,
    };
  }

  addPersistentApproval(
    commandName: string,
    permissions: SandboxPermissions,
  ): void {
    const normalized = normalizeCommand(commandName);
    if (this.isProtectedKey(normalized)) {
      return;
    }
    const existing = this.config.commands[normalized] || {
      allowed_paths: [],
      allow_network: false,
    };

    const newPathsArray: string[] = [
      ...(existing.allowed_paths ?? []),
      ...(permissions.fileSystem?.read ?? []),
      ...(permissions.fileSystem?.write ?? []),
    ];
    const newPaths = new Set(deduplicateAbsolutePaths(newPathsArray));

    this.config.commands[normalized] = {
      allowed_paths: Array.from(newPaths),
      allow_network: existing.allow_network || permissions.network || false,
    };

    this.saveConfig();
  }
}
