/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { coreEvents, type GeminiCLIExtension } from '@google/gemini-cli-core';
import { ExtensionStorage } from './storage.js';
import { z } from 'zod';

const extensionEnablementSchema = z.object({ overrides: z.array(z.string()) });
const reservedKeys = new Set(['__proto__', 'constructor', 'prototype']);

export interface ExtensionEnablementConfig {
  overrides: string[];
}

export interface AllExtensionsEnablementConfig {
  [extensionName: string]: ExtensionEnablementConfig;
}

export class Override {
  constructor(
    public baseRule: string,
    public isDisable: boolean,
    public includeSubdirs: boolean,
  ) {}

  static fromInput(inputRule: string, includeSubdirs: boolean): Override {
    const isDisable = inputRule.startsWith('!');
    let baseRule = isDisable ? inputRule.substring(1) : inputRule;
    baseRule = ensureLeadingAndTrailingSlash(baseRule);
    return new Override(baseRule, isDisable, includeSubdirs);
  }

  static fromFileRule(fileRule: string): Override {
    const isDisable = fileRule.startsWith('!');
    let baseRule = isDisable ? fileRule.substring(1) : fileRule;
    const includeSubdirs = baseRule.endsWith('*');
    baseRule = includeSubdirs
      ? baseRule.substring(0, baseRule.length - 1)
      : baseRule;
    return new Override(baseRule, isDisable, includeSubdirs);
  }

  conflictsWith(other: Override): boolean {
    if (this.baseRule === other.baseRule) {
      return (
        this.includeSubdirs !== other.includeSubdirs ||
        this.isDisable !== other.isDisable
      );
    }
    return false;
  }

  isEqualTo(other: Override): boolean {
    return (
      this.baseRule === other.baseRule &&
      this.includeSubdirs === other.includeSubdirs &&
      this.isDisable === other.isDisable
    );
  }

  asRegex(): RegExp {
    return globToRegex(`${this.baseRule}${this.includeSubdirs ? '*' : ''}`);
  }

  isChildOf(parent: Override) {
    if (!parent.includeSubdirs) {
      return false;
    }
    return parent.asRegex().test(this.baseRule);
  }

  output(): string {
    return `${this.isDisable ? '!' : ''}${this.baseRule}${this.includeSubdirs ? '*' : ''}`;
  }

  matchesPath(path: string) {
    return this.asRegex().test(path);
  }
}

const ensureLeadingAndTrailingSlash = function (dirPath: string): string {
  // Normalize separators to forward slashes for consistent matching across platforms.
  let result = dirPath.replace(/\\/g, '/');
  if (result.charAt(0) !== '/') {
    result = '/' + result;
  }
  if (result.charAt(result.length - 1) !== '/') {
    result = result + '/';
  }
  return result;
};

/**
 * Converts a glob pattern to a RegExp object.
 * This is a simplified implementation that supports `*`.
 *
 * @param glob The glob pattern to convert.
 * @returns A RegExp object.
 */
function globToRegex(glob: string): RegExp {
  const regexString = glob
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&') // Escape special regex characters
    .replace(/(\/?)\*/g, '($1.*)?'); // Convert * to optional group

  return new RegExp(`^${regexString}$`);
}

export class ExtensionEnablementManager {
  private configFilePath: string;
  private configDir: string;
  // If non-empty, this overrides all other extension configuration and enables
  // only the ones in this list.
  private readonly enabledExtensionNamesOverride: string[];
  private readonly disabledExtensionNames: string[];

  constructor(
    enabledExtensionNames?: string[],
    disabledExtensionNames?: string[],
  ) {
    this.configDir = ExtensionStorage.getUserExtensionsDir();
    this.configFilePath = path.join(
      this.configDir,
      'extension-enablement.json',
    );
    this.enabledExtensionNamesOverride =
      enabledExtensionNames?.map((name) => name.toLowerCase()) ?? [];
    this.disabledExtensionNames =
      disabledExtensionNames?.map((name) => name.toLowerCase()) ?? [];
  }

  validateExtensionOverrides(extensions: GeminiCLIExtension[]) {
    for (const name of this.enabledExtensionNamesOverride) {
      if (name === 'none') continue;
      if (
        !extensions.some((ext) => ext.name.toLowerCase() === name.toLowerCase())
      ) {
        coreEvents.emitFeedback('error', `Extension not found: ${name}`);
      }
    }
  }

  /** Returns the CLI or settings decision, if either overrides the saved rules. */
  getEnablementOverride(extensionName: string): boolean | undefined {
    // If we have a single override called 'none', this disables all extensions.
    // Typically, this comes from the user passing `-e none`.
    if (
      this.enabledExtensionNamesOverride.length === 1 &&
      this.enabledExtensionNamesOverride[0] === 'none'
    ) {
      return false;
    }

    const name = extensionName.toLowerCase();
    if (this.enabledExtensionNamesOverride.length > 0) {
      return this.enabledExtensionNamesOverride.includes(name);
    }
    if (this.disabledExtensionNames.includes(name)) {
      return false;
    }
    return undefined;
  }

  /** Extensions default to enabled. The last matching path rule wins. */
  isEnabled(extensionName: string, currentPath: string): boolean {
    const explicit = this.getEnablementOverride(extensionName);
    if (explicit !== undefined) return explicit;

    const config = this.readConfig();
    const rules = Object.hasOwn(config, extensionName)
      ? config[extensionName].overrides
      : [];
    if (rules.length === 0) return true;

    const parsedOverrides = rules.map(Override.fromFileRule);
    const hasRootRule = parsedOverrides.some(
      (o) => o.baseRule === '/' && o.includeSubdirs,
    );
    const normalizedHome = ensureLeadingAndTrailingSlash(os.homedir());
    const normalizedCurrentPath = ensureLeadingAndTrailingSlash(currentPath);
    let enabled = true;
    for (const override of parsedOverrides) {
      // Older versions wrote user rules under HOME. With an explicit root
      // rule, a HOME override applies only to workspaces under HOME.
      const legacyUserRule =
        !hasRootRule &&
        override.includeSubdirs &&
        normalizedHome !== '/' &&
        override.baseRule === normalizedHome;
      if (legacyUserRule || override.matchesPath(normalizedCurrentPath)) {
        enabled = !override.isDisable;
      }
    }
    return enabled;
  }

  readConfig(): AllExtensionsEnablementConfig {
    try {
      const content = fs.readFileSync(this.configFilePath, 'utf-8');
      const parsed: unknown = JSON.parse(content);
      if (
        parsed === null ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed)
      ) {
        throw new Error('Expected an object keyed by extension name.');
      }

      const config: AllExtensionsEnablementConfig = {};
      for (const [name, value] of Object.entries(parsed)) {
        if (reservedKeys.has(name)) continue;
        const entry = extensionEnablementSchema.safeParse(value);
        if (!entry.success) {
          coreEvents.emitFeedback(
            'error',
            `Invalid enablement config for extension "${name}".`,
            entry.error,
          );
          continue;
        }
        config[name] = entry.data;
      }
      return config;
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return {};
      }
      coreEvents.emitFeedback(
        'error',
        'Failed to read extension enablement config.',
        error,
      );
      return {};
    }
  }

  writeConfig(config: AllExtensionsEnablementConfig): void {
    fs.mkdirSync(this.configDir, { recursive: true });
    fs.writeFileSync(this.configFilePath, JSON.stringify(config, null, 2));
  }

  enable(
    extensionName: string,
    includeSubdirs: boolean,
    scopePath: string,
  ): void {
    const config = this.readConfig();
    if (!Object.hasOwn(config, extensionName)) {
      config[extensionName] = { overrides: [] };
    }
    const override = Override.fromInput(scopePath, includeSubdirs);
    const overrides = config[extensionName].overrides.filter((rule) => {
      const fileOverride = Override.fromFileRule(rule);
      if (
        fileOverride.conflictsWith(override) ||
        fileOverride.isEqualTo(override)
      ) {
        return false; // Remove conflicts and equivalent values.
      }
      return !fileOverride.isChildOf(override);
    });
    overrides.push(override.output());
    config[extensionName].overrides = overrides;
    this.writeConfig(config);
  }

  disable(
    extensionName: string,
    includeSubdirs: boolean,
    scopePath: string,
  ): void {
    this.enable(extensionName, includeSubdirs, `!${scopePath}`);
  }

  remove(extensionName: string): void {
    const config = this.readConfig();
    if (Object.hasOwn(config, extensionName)) {
      delete config[extensionName];
      this.writeConfig(config);
    }
  }
}
