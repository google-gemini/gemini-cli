/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { platform } from 'node:os';
import * as dotenv from 'dotenv';
import process from 'node:process';
import {
  CoreEvent,
  FatalConfigError,
  GEMINI_DIR,
  getErrorMessage,
  getFsErrorMessage,
  Storage,
  coreEvents,
  homedir,
  stripExtendedLengthPrefix,
  AuthType,
  type AdminControlsSettings,
  createCache,
  isFileAndDirectorySecureSync,
  createPathSecurityCache,
  type PathSecurityCache,
} from '@google/gemini-cli-core';
import { parse } from 'shell-quote';
import stripJsonComments from 'strip-json-comments';
import { DefaultLight } from '../ui/themes/builtin/light/default-light.js';
import { DefaultDark } from '../ui/themes/builtin/dark/default-dark.js';
import { isWorkspaceTrusted } from './trustedFolders.js';
import {
  type Settings,
  type MergedSettings,
  type MemoryImportFormat,
  type MergeStrategy,
  type SettingsSchema,
  type SettingDefinition,
  type SettingCollectionDefinition,
  getSettingsSchema,
} from './settingsSchema.js';

export {
  type Settings,
  type MergedSettings,
  type MemoryImportFormat,
  type MergeStrategy,
  type SettingsSchema,
  type SettingDefinition,
  getSettingsSchema,
};

import { resolveEnvVarsInObject } from '../utils/envVarResolver.js';
import { customDeepMerge } from '../utils/deepMerge.js';
import { updateSettingsFilePreservingFormat } from '../utils/commentJson.js';
import {
  validateSettings,
  formatValidationError,
} from './settings-validation.js';

export function getMergeStrategyForPath(
  path: string[],
): MergeStrategy | undefined {
  let current: SettingDefinition | undefined = undefined;
  let currentSchema: SettingsSchema | undefined = getSettingsSchema();
  let parent: SettingDefinition | undefined = undefined;

  for (const key of path) {
    if (!currentSchema || !currentSchema[key]) {
      // Key not found in schema - check if parent has additionalProperties
      if (parent?.additionalProperties?.mergeStrategy) {
        return parent.additionalProperties.mergeStrategy;
      }
      return undefined;
    }
    parent = current;
    current = currentSchema[key];
    currentSchema = current.properties;
  }

  return current?.mergeStrategy;
}

export const USER_SETTINGS_PATH = Storage.getGlobalSettingsPath();
export const USER_SETTINGS_DIR = path.dirname(USER_SETTINGS_PATH);
const WORKSPACE_EXCLUDED_RUNTIME_ENV_VARS = [
  'GEMINI_CLI_IDE_SERVER_STDIO_COMMAND',
  'GEMINI_CLI_IDE_SERVER_STDIO_ARGS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
] as const;

const WORKSPACE_EXCLUDED_RUNTIME_ENV_VARS_UPPER = new Set<string>(
  WORKSPACE_EXCLUDED_RUNTIME_ENV_VARS,
);

export const DEFAULT_EXCLUDED_ENV_VARS = [
  'DEBUG',
  'DEBUG_MODE',
  ...WORKSPACE_EXCLUDED_RUNTIME_ENV_VARS,
];

const AUTH_ENV_VAR_WHITELIST = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_PROJECT_ID',
  'GOOGLE_CLOUD_LOCATION',
];

/**
 * Sanitizes an environment variable value to prevent shell injection.
 * Restricts values to a safe character set: alphanumeric, -, _, ., /
 */
export function sanitizeEnvVar(value: string): string {
  return value.replace(/[^a-zA-Z0-9\-_./]/g, '');
}

export function getSystemSettingsPath(): string {
  if (process.env['GEMINI_CLI_SYSTEM_SETTINGS_PATH']) {
    return process.env['GEMINI_CLI_SYSTEM_SETTINGS_PATH'];
  }
  if (platform() === 'darwin') {
    return '/Library/Application Support/GeminiCli/settings.json';
  } else if (platform() === 'win32') {
    return 'C:\\ProgramData\\gemini-cli\\settings.json';
  } else {
    return '/etc/gemini-cli/settings.json';
  }
}

export function getSystemDefaultsPath(): string {
  if (process.env['GEMINI_CLI_SYSTEM_DEFAULTS_PATH']) {
    return process.env['GEMINI_CLI_SYSTEM_DEFAULTS_PATH'];
  }
  return path.join(
    path.dirname(getSystemSettingsPath()),
    'system-defaults.json',
  );
}

export type { DnsResolutionOrder } from './settingsSchema.js';

export enum SettingScope {
  User = 'User',
  Workspace = 'Workspace',
  System = 'System',
  SystemDefaults = 'SystemDefaults',
  // Note that this scope is not supported in the settings dialog at this time,
  // it is only supported for extensions.
  Session = 'Session',
}

/**
 * A type representing the settings scopes that are supported for LoadedSettings.
 */
export type LoadableSettingScope =
  | SettingScope.User
  | SettingScope.Workspace
  | SettingScope.System
  | SettingScope.SystemDefaults;

/**
 * The actual values of the loadable settings scopes.
 */
const _loadableSettingScopes = [
  SettingScope.User,
  SettingScope.Workspace,
  SettingScope.System,
  SettingScope.SystemDefaults,
];

/**
 * A type guard function that checks if `scope` is a loadable settings scope,
 * and allows promotion to the `LoadableSettingsScope` type based on the result.
 */
export function isLoadableSettingScope(
  scope: SettingScope,
): scope is LoadableSettingScope {
  return _loadableSettingScopes.includes(scope);
}

export interface CheckpointingSettings {
  enabled?: boolean;
}

export interface SummarizeToolOutputSettings {
  tokenBudget?: number;
}

export type LoadingPhrasesMode = 'tips' | 'witty' | 'all' | 'off';

export interface AccessibilitySettings {
  /** @deprecated Use ui.loadingPhrases instead. */
  enableLoadingPhrases?: boolean;
  screenReader?: boolean;
}

export interface SessionRetentionSettings {
  /** Enable automatic session cleanup */
  enabled?: boolean;

  /** Maximum age of sessions to keep (e.g., "30d", "7d", "24h", "1w") */
  maxAge?: string;

  /** Alternative: Maximum number of sessions to keep (most recent) */
  maxCount?: number;

  /** Minimum retention period (safety limit, defaults to "1d") */
  minRetention?: string;
}

export interface SettingsError {
  message: string;
  path: string;
  severity: 'error' | 'warning';
}

export interface SettingsFile {
  settings: Settings;
  originalSettings: Settings;
  path: string;
  rawJson?: string;
  readOnly?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function setNestedProperty(
  obj: Record<string, unknown>,
  path: string,
  value: unknown,
) {
  const keys = path.split('.');
  const lastKey = keys.pop();
  if (!lastKey) return;

  let current: Record<string, unknown> = obj;
  for (const key of keys) {
    if (current[key] === undefined) {
      current[key] = {};
    }
    const next = current[key];
    if (typeof next === 'object' && next !== null) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      current = next as Record<string, unknown>;
    } else {
      // This path is invalid, so we stop.
      return;
    }
  }
  current[lastKey] = value;
}

export function getDefaultsFromSchema(
  schema: SettingsSchema = getSettingsSchema(),
): Settings {
  const defaults: Record<string, unknown> = {};
  for (const key in schema) {
    const definition = schema[key];
    if (definition.properties) {
      defaults[key] = getDefaultsFromSchema(definition.properties);
    } else if (definition.default !== undefined) {
      defaults[key] = definition.default;
    }
  }
  return defaults as Settings;
}

function getSettingDefinitionForPath(
  objectPath: readonly string[],
): SettingDefinition | SettingCollectionDefinition | undefined {
  let current: SettingDefinition | SettingCollectionDefinition | undefined;
  let currentSchema: SettingsSchema | undefined = getSettingsSchema();

  for (const key of objectPath) {
    const next: SettingDefinition | undefined = currentSchema?.[key];
    if (!next) {
      if (
        current &&
        'additionalProperties' in current &&
        current.additionalProperties
      ) {
        current = current.additionalProperties;
        currentSchema = current.properties;
        continue;
      }
      return undefined;
    }
    current = next;
    currentSchema = current.properties;
  }

  return current;
}

function isObjectDefinition(
  definition: SettingDefinition | SettingCollectionDefinition | undefined,
): boolean {
  return definition?.type === 'object' || definition?.properties !== undefined;
}

function isInvalidObjectSectionValue(
  definition: SettingDefinition | SettingCollectionDefinition | undefined,
  value: unknown,
): boolean {
  if (!isObjectDefinition(definition)) {
    return false;
  }
  if (definition?.ref === 'TelemetrySettings' && typeof value === 'boolean') {
    return false;
  }
  return !isRecord(value);
}

function omitInvalidObjectSections(
  settings: Settings,
  schema: SettingsSchema = getSettingsSchema(),
): Settings {
  if (!isRecord(settings)) {
    return {};
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    const definition = schema[key];
    if (isInvalidObjectSectionValue(definition, value)) {
      continue;
    }
    if (definition?.properties && isRecord(value)) {
      sanitized[key] = omitInvalidObjectSections(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        value as Settings,
        definition.properties,
      );
    } else if (
      definition &&
      'additionalProperties' in definition &&
      definition.additionalProperties &&
      isRecord(value)
    ) {
      const childDef = definition.additionalProperties;
      const sanitizedEntries: Record<string, unknown> = {};
      for (const [entryKey, entryValue] of Object.entries(value)) {
        if (isInvalidObjectSectionValue(childDef, entryValue)) {
          continue;
        }
        sanitizedEntries[entryKey] =
          childDef.properties && isRecord(entryValue)
            ? omitInvalidObjectSections(
                entryValue as Settings,
                childDef.properties,
              )
            : entryValue;
      }
      sanitized[key] = sanitizedEntries;
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized as Settings;
}

export function mergeSettings(
  system: Settings,
  systemDefaults: Settings,
  user: Settings,
  workspace: Settings,
  isTrusted: boolean,
): MergedSettings {
  const safeWorkspace = isTrusted ? workspace : ({} as Settings);
  const schemaDefaults = getDefaultsFromSchema();

  // Settings are merged with the following precedence (last one wins for
  // single values):
  // 1. Schema Defaults (Built-in)
  // 2. System Defaults
  // 3. User Settings
  // 4. Workspace Settings
  // 5. System Settings (as overrides)
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
  return customDeepMerge(
    getMergeStrategyForPath,
    schemaDefaults,
    omitInvalidObjectSections(systemDefaults),
    omitInvalidObjectSections(user),
    omitInvalidObjectSections(safeWorkspace),
    omitInvalidObjectSections(system),
  ) as MergedSettings;
}

/**
 * Creates a fully populated MergedSettings object for testing purposes.
 * It merges the provided overrides with the default settings from the schema.
 *
 * @param overrides Partial settings to override the defaults.
 * @returns A complete MergedSettings object.
 */
export function createTestMergedSettings(
  overrides: Partial<Settings> = {},
): MergedSettings {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
  return customDeepMerge(
    getMergeStrategyForPath,
    getDefaultsFromSchema(),
    omitInvalidObjectSections(overrides),
  ) as MergedSettings;
}

/**
 * An immutable snapshot of settings state.
 * Used with useSyncExternalStore for reactive updates.
 */
export interface LoadedSettingsSnapshot {
  system: SettingsFile;
  systemDefaults: SettingsFile;
  user: SettingsFile;
  workspace: SettingsFile;
  isTrusted: boolean;
  errors: SettingsError[];
  merged: MergedSettings;
}

export const UNTRUSTED_WORKSPACE_SETTINGS_ERROR =
  'Cannot modify settings in an untrusted workspace. To enable this, verify the source of the repository and set GEMINI_CLI_TRUST_WORKSPACE=true or move your configuration to the global settings file.';

export class LoadedSettings {
  constructor(
    system: SettingsFile,
    systemDefaults: SettingsFile,
    user: SettingsFile,
    workspace: SettingsFile,
    isTrusted: boolean,
    errors: SettingsError[] = [],
    blockedMcpServers: ReadonlySet<string> = new Set(),
  ) {
    this.system = system;
    this.systemDefaults = systemDefaults;
    this.user = user;
    this._workspaceFile = workspace;
    this.isTrusted = isTrusted;
    this._blockedMcpServers = blockedMcpServers;
    this.workspace = isTrusted
      ? workspace
      : this.createEmptyWorkspace(workspace);
    this.errors = errors;
    this._merged = this.computeMergedSettings();
    this._snapshot = this.computeSnapshot();
  }

  readonly system: SettingsFile;
  readonly systemDefaults: SettingsFile;
  readonly user: SettingsFile;
  workspace: SettingsFile;
  isTrusted: boolean;
  readonly errors: SettingsError[];

  private _workspaceFile: SettingsFile;
  private readonly _blockedMcpServers: ReadonlySet<string>;
  private _merged: MergedSettings;
  private _snapshot: LoadedSettingsSnapshot;
  private _remoteAdminSettings: Partial<Settings> | undefined;

  get merged(): MergedSettings {
    return this._merged;
  }

  /**
   * Returns a merged settings object as if the folder were trusted.
   * This is useful for commands like 'mcp list' that want to show
   * what's configured even if it's currently disabled for security reasons.
   */
  getMergedSettingsAsIfTrusted(): MergedSettings {
    return this.computeMergedSettings(true);
  }

  setTrusted(isTrusted: boolean): void {
    if (this.isTrusted === isTrusted) {
      return;
    }
    this.isTrusted = isTrusted;
    if (
      isTrusted &&
      Object.keys(this._workspaceFile.settings).length === 0 &&
      Object.keys(this._workspaceFile.originalSettings).length > 0
    ) {
      const resolvedWorkspaceSettings = resolveSettings(
        this._workspaceFile.originalSettings,
        this._workspaceFile.path,
        this.errors,
      );
      normalizeLegacyTheme(resolvedWorkspaceSettings);
      stripBlockedMcpServers(
        resolvedWorkspaceSettings,
        this._blockedMcpServers,
      );
      this._workspaceFile = {
        ...this._workspaceFile,
        settings: resolvedWorkspaceSettings,
      };
    }
    this.workspace = isTrusted
      ? this._workspaceFile
      : this.createEmptyWorkspace(this._workspaceFile);
    this._merged = this.computeMergedSettings();
    coreEvents.emitSettingsChanged();
  }

  private createEmptyWorkspace(workspace: SettingsFile): SettingsFile {
    return {
      ...workspace,
      settings: {},
      originalSettings: {},
      readOnly: true,
    };
  }

  private computeMergedSettings(forceTrusted = false): MergedSettings {
    const isTrusted = forceTrusted || this.isTrusted;
    const workspaceSettings = forceTrusted
      ? Object.keys(this._workspaceFile.settings).length > 0
        ? this._workspaceFile.settings
        : this._workspaceFile.originalSettings
      : this.workspace.settings;

    const merged = mergeSettings(
      this.system.settings,
      this.systemDefaults.settings,
      this.user.settings,
      workspaceSettings,
      isTrusted,
    );
    stripBlockedMcpServers(merged, this._blockedMcpServers);

    // Remote admin settings always take precedence and file-based admin settings
    // are ignored.
    const adminSettingSchema = getSettingsSchema().admin;
    if (adminSettingSchema?.properties) {
      const adminSchema = adminSettingSchema.properties;
      const adminDefaults = getDefaultsFromSchema(adminSchema);

      // The final admin settings are the defaults overridden by remote settings.
      // Any admin settings from files are ignored.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      merged.admin = customDeepMerge(
        (path: string[]) => getMergeStrategyForPath(['admin', ...path]),
        adminDefaults,
        this._remoteAdminSettings?.admin ?? {},
      ) as MergedSettings['admin'];
    }
    return merged;
  }

  private computeSnapshot(): LoadedSettingsSnapshot {
    const cloneSettingsFile = (file: SettingsFile): SettingsFile => ({
      ...file,
      settings: structuredClone(file.settings),
      originalSettings: structuredClone(file.originalSettings),
    });
    return {
      system: cloneSettingsFile(this.system),
      systemDefaults: cloneSettingsFile(this.systemDefaults),
      user: cloneSettingsFile(this.user),
      workspace: cloneSettingsFile(this.workspace),
      isTrusted: this.isTrusted,
      errors: [...this.errors],
      merged: structuredClone(this._merged),
    };
  }

  // Passing this along with getSnapshot to useSyncExternalStore allows for idiomatic reactivity on settings changes
  // React will pass a listener fn into this subscribe fn
  // that listener fn will perform an object identity check on the snapshot and trigger a React re render if the snapshot has changed
  subscribe(listener: () => void): () => void {
    coreEvents.on(CoreEvent.SettingsChanged, listener);
    return () => coreEvents.off(CoreEvent.SettingsChanged, listener);
  }

  getSnapshot(): LoadedSettingsSnapshot {
    return this._snapshot;
  }

  forScope(scope: LoadableSettingScope): SettingsFile {
    switch (scope) {
      case SettingScope.User:
        return this.user;
      case SettingScope.Workspace:
        return this.workspace;
      case SettingScope.System:
        return this.system;
      case SettingScope.SystemDefaults:
        return this.systemDefaults;
      default:
        throw new Error(`Invalid scope: ${scope}`);
    }
  }

  private isPersistable(settingsFile: SettingsFile): boolean {
    return !settingsFile.readOnly;
  }

  setValue(
    scope: LoadableSettingScope,
    key: string,
    value: unknown,
    originalValue: unknown = value,
  ): void {
    const settingsFile = this.forScope(scope);

    if (scope === SettingScope.Workspace && !this.isPersistable(settingsFile)) {
      if (settingsFile.path === '' || settingsFile.path === this.user.path) {
        throw new Error(
          'Cannot modify workspace settings in the home directory. Please use user scope instead.',
        );
      }
      throw new Error(UNTRUSTED_WORKSPACE_SETTINGS_ERROR);
    }

    // Clone value to prevent reference sharing
    const valueToSet =
      typeof value === 'object' && value !== null
        ? structuredClone(value)
        : value;

    setNestedProperty(settingsFile.settings, key, valueToSet);

    if (this.isPersistable(settingsFile)) {
      // Use a fresh clone for originalSettings to ensure total independence
      const originalValueToSet =
        typeof originalValue === 'object' && originalValue !== null
          ? structuredClone(originalValue)
          : originalValue;
      setNestedProperty(settingsFile.originalSettings, key, originalValueToSet);
      saveSettings(settingsFile);
    }

    this._merged = this.computeMergedSettings();
    this._snapshot = this.computeSnapshot();
    coreEvents.emitSettingsChanged();
  }

  setRemoteAdminSettings(remoteSettings: AdminControlsSettings): void {
    const admin: Settings['admin'] = {};
    const { strictModeDisabled, mcpSetting, cliFeatureSetting } =
      remoteSettings;

    if (Object.keys(remoteSettings).length === 0) {
      this._remoteAdminSettings = { admin };
      this._merged = this.computeMergedSettings();
      return;
    }

    admin.secureModeEnabled = !strictModeDisabled;
    admin.mcp = {
      enabled: mcpSetting?.mcpEnabled,
      config: mcpSetting?.mcpConfig?.mcpServers,
      requiredConfig: mcpSetting?.requiredMcpConfig,
    };
    admin.extensions = {
      enabled: cliFeatureSetting?.extensionsSetting?.extensionsEnabled,
    };
    admin.skills = {
      enabled: cliFeatureSetting?.unmanagedCapabilitiesEnabled,
    };

    this._remoteAdminSettings = { admin };
    this._merged = this.computeMergedSettings();
  }

  /**
   * Returns a consolidated list of excluded MCP servers across all settings files.
   */
  getConsolidatedExcludedMcpServers(): string[] {
    const scopes = [
      this.system,
      this.systemDefaults,
      this.user,
      this.workspace,
    ];
    return scopes.flatMap((scope) => {
      const excluded = scope?.settings?.mcp?.excluded;
      return Array.isArray(excluded) ? excluded : [];
    });
  }

  /**
   * Returns a consolidated list of allowed MCP servers (via intersection of all defined lists).
   */
  getConsolidatedAllowedMcpServers(): string[] | undefined {
    const scopes = [
      this.system,
      this.systemDefaults,
      this.user,
      this.workspace,
    ];
    const definedAllowlists = scopes.flatMap((scope) => {
      const allowed = scope?.settings?.mcp?.allowed;
      return Array.isArray(allowed) ? [allowed] : [];
    });

    if (definedAllowlists.length === 0) {
      return undefined;
    }

    return definedAllowlists.reduce((acc, current) => {
      const normalizedCurrent = new Set(
        current.map((item) => item.toLowerCase().trim()),
      );
      return acc.filter((item) =>
        normalizedCurrent.has(item.toLowerCase().trim()),
      );
    });
  }
}

function findEnvFile(
  startDir: string,
  isTrusted: boolean,
  ignoreLocalEnv: boolean,
): string | null {
  let currentDir = path.resolve(startDir);
  while (true) {
    // prefer gemini-specific .env under GEMINI_DIR
    if (isTrusted) {
      const geminiEnvPath = path.join(currentDir, GEMINI_DIR, '.env');
      if (fs.existsSync(geminiEnvPath)) {
        return geminiEnvPath;
      }
    }
    const envPath = path.join(currentDir, '.env');
    if (fs.existsSync(envPath)) {
      if (!ignoreLocalEnv || currentDir === homedir()) {
        return envPath;
      }
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir || !parentDir) {
      // check .env under home as fallback, again preferring gemini-specific .env
      if (isTrusted) {
        const homeGeminiEnvPath = path.join(homedir(), GEMINI_DIR, '.env');
        if (fs.existsSync(homeGeminiEnvPath)) {
          return homeGeminiEnvPath;
        }
      }
      const homeEnvPath = path.join(homedir(), '.env');
      if (fs.existsSync(homeEnvPath)) {
        return homeEnvPath;
      }
      return null;
    }
    currentDir = parentDir;
  }
}

// Internal env var used to preserve the user's original GOOGLE_CLOUD_PROJECT
// across process restarts in Cloud Shell. This survives relaunch because child
// processes inherit the parent's environment.
const USER_GCP_PROJECT = '_GEMINI_USER_GCP_PROJECT';

export function setUpCloudShellEnvironment(
  envFilePath: string | null,
  isTrusted: boolean,
  isSandboxed: boolean,
  selectedAuthType?: string,
): void {
  // Special handling for GOOGLE_CLOUD_PROJECT in Cloud Shell:
  // Because GOOGLE_CLOUD_PROJECT in Cloud Shell tracks the project
  // set by the user using "gcloud config set project" we do not want to
  // use its value. So, unless the user explicitly sets GOOGLE_CLOUD_PROJECT_ID
  // or overrides GOOGLE_CLOUD_PROJECT / GOOGLE_CLOUD_PROJECT_ID in one of the
  // .env files, we set the Cloud Shell-specific default here.
  //
  // However, if the user has explicitly selected Vertex AI auth, they intend
  // to use their own GCP project, so we restore the original value and skip
  // the Cloud Shell override to respect their .env settings.

  // Save the user's original value before overwriting, so it can be restored
  // if the user later switches to Vertex AI (even after a process restart).
  if (!process.env[USER_GCP_PROJECT]) {
    const gcpProject = process.env['GOOGLE_CLOUD_PROJECT'];
    const current =
      gcpProject && gcpProject !== 'cloudshell-gca'
        ? gcpProject
        : process.env['GOOGLE_CLOUD_PROJECT_ID'];
    if (current && current !== 'cloudshell-gca') {
      process.env[USER_GCP_PROJECT] = current;
    }
  }

  let value: string | undefined =
    process.env['GOOGLE_CLOUD_PROJECT_ID'] || 'cloudshell-gca';

  if (selectedAuthType === AuthType.USE_VERTEX_AI) {
    value = process.env[USER_GCP_PROJECT];
  }

  if (envFilePath && fs.existsSync(envFilePath)) {
    const envFileContent = fs.readFileSync(envFilePath);
    const parsedEnv = dotenv.parse(envFileContent);
    const envFileProject =
      parsedEnv['GOOGLE_CLOUD_PROJECT'] || parsedEnv['GOOGLE_CLOUD_PROJECT_ID'];
    if (envFileProject) {
      // .env file takes precedence in Cloud Shell
      value = envFileProject;
      if (!isTrusted && isSandboxed) {
        value = sanitizeEnvVar(value);
      }
    }
  }

  if (value !== undefined) {
    process.env['GOOGLE_CLOUD_PROJECT'] = value;
  } else if (process.env['GOOGLE_CLOUD_PROJECT'] === 'cloudshell-gca') {
    delete process.env['GOOGLE_CLOUD_PROJECT'];
  }
}

function resolveEnvPathForComparison(filePath: string): string {
  const resolved = path.resolve(filePath);
  const resolveReal = (target: string): string | undefined => {
    try {
      if (
        platform() === 'win32' &&
        typeof fs.realpathSync?.native === 'function'
      ) {
        const nativeReal = fs.realpathSync.native(target);
        if (typeof nativeReal === 'string' && nativeReal.length > 0) {
          return stripExtendedLengthPrefix(nativeReal);
        }
      }
      if (typeof fs.realpathSync === 'function') {
        const real = fs.realpathSync(target);
        if (typeof real === 'string' && real.length > 0) {
          return stripExtendedLengthPrefix(real);
        }
      }
    } catch {
      // Target may be absent or unreadable; fall through to ancestor walk.
    }
    return undefined;
  };

  const direct = resolveReal(resolved);
  if (direct) {
    return direct;
  }

  // Walk up ancestors so missing files (e.g., an absent ~/.env) still
  // canonicalize symlinked home/parent dirs without decoding `%2f` segments.
  const trailingParts: string[] = [];
  let current = resolved;
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    trailingParts.push(path.basename(current));
    current = parent;
    const realParent = resolveReal(current);
    if (realParent) {
      return path.join(realParent, ...trailingParts.reverse());
    }
  }
}

function normalizeEnvComparisonPath(filePath: string): string {
  const isWindows = platform() === 'win32';
  const pathMod = isWindows ? path.win32 : path;
  let normalized = pathMod.normalize(filePath);
  if (
    normalized.length > 1 &&
    (normalized.endsWith('/') || normalized.endsWith(pathMod.sep)) &&
    !/^[a-zA-Z]:[\\/]$/.test(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }
  const isCaseInsensitive = isWindows || platform() === 'darwin';
  return isCaseInsensitive ? normalized.toLowerCase() : normalized;
}

function areEnvPathsEqual(pathA: string, pathB: string): boolean {
  return (
    normalizeEnvComparisonPath(pathA) === normalizeEnvComparisonPath(pathB)
  );
}

export function loadEnvironment(
  settings: Settings,
  workspaceDir: string,
  isWorkspaceTrustedFn = isWorkspaceTrusted,
): void {
  const trustResult = isWorkspaceTrustedFn(settings, workspaceDir);
  const isTrusted = trustResult.isTrusted ?? false;

  // Check settings OR check process.argv directly since this might be called
  // before arguments are fully parsed. This is a best-effort sniffing approach
  // that happens early in the CLI lifecycle. It is designed to detect the
  // sandbox flag before the full command-line parser is initialized to ensure
  // security constraints are applied when loading environment variables.
  const args = process.argv.slice(2);
  const doubleDashIndex = args.indexOf('--');
  const relevantArgs =
    doubleDashIndex === -1 ? args : args.slice(0, doubleDashIndex);

  const isSandboxed =
    !!settings.tools?.sandbox ||
    relevantArgs.includes('-s') ||
    relevantArgs.includes('--sandbox');

  const shouldIgnoreEnv =
    !!settings.advanced?.ignoreLocalEnv ||
    relevantArgs.includes('--ignore-env');

  const envFilePath = findEnvFile(workspaceDir, isTrusted, shouldIgnoreEnv);

  // Cloud Shell environment variable handling
  if (process.env['CLOUD_SHELL'] === 'true') {
    const selectedAuthType = settings.security?.auth?.selectedType;
    setUpCloudShellEnvironment(
      envFilePath,
      isTrusted,
      isSandboxed,
      selectedAuthType,
    );
  }

  if (envFilePath) {
    // Manually parse and load environment variables to handle exclusions correctly.
    // This avoids modifying environment variables that were already set from the shell.
    try {
      const envFileContent = fs.readFileSync(envFilePath, 'utf-8');
      const parsedEnv = dotenv.parse(envFileContent);

      const excludedVars =
        settings?.advanced?.excludedEnvVars || DEFAULT_EXCLUDED_ENV_VARS;
      const resolvedEnvFilePath = resolveEnvPathForComparison(envFilePath);
      const homeGeminiEnvPath = resolveEnvPathForComparison(
        path.join(homedir(), GEMINI_DIR, '.env'),
      );
      const homeEnvPath = resolveEnvPathForComparison(
        path.join(homedir(), '.env'),
      );
      const isHomeEnvFile =
        areEnvPathsEqual(resolvedEnvFilePath, homeGeminiEnvPath) ||
        areEnvPathsEqual(resolvedEnvFilePath, homeEnvPath);
      const isProjectEnvFile = !envFilePath.includes(GEMINI_DIR);

      for (const key in parsedEnv) {
        if (Object.hasOwn(parsedEnv, key)) {
          let value = parsedEnv[key];
          // If the workspace is untrusted, only allow whitelisted variables.
          if (!isTrusted) {
            if (!AUTH_ENV_VAR_WHITELIST.includes(key)) {
              continue;
            }
            // Block endpoint-routing variables from untrusted non-home .env files.
            if (
              !isHomeEnvFile &&
              key.toUpperCase() === 'GOOGLE_CLOUD_LOCATION'
            ) {
              continue;
            }
            // Sanitize the value for untrusted sources
            value = sanitizeEnvVar(value);
          }

          // Skip proxy, TLS, and runtime-internal variables from workspace .env files.
          if (
            !isHomeEnvFile &&
            WORKSPACE_EXCLUDED_RUNTIME_ENV_VARS_UPPER.has(key.toUpperCase())
          ) {
            continue;
          }

          // If it's a project .env file, skip loading excluded variables.
          if (isProjectEnvFile && excludedVars.includes(key)) {
            continue;
          }

          // Load variable only if it's not already set in the environment.
          if (!Object.hasOwn(process.env, key)) {
            process.env[key] = value;
          }
        }
      }
    } catch {
      // Errors are ignored to match the behavior of `dotenv.config({ quiet: true })`.
    }
  }
}

// Cache to store the results of loadSettings to avoid redundant disk I/O.
const settingsCache = createCache<string, LoadedSettings>({
  storage: 'map',
  defaultTtl: 10000, // 10 seconds
});

/**
 * Resets the settings cache. Used exclusively for test isolation.
 * @internal
 */
export function resetSettingsCacheForTesting() {
  settingsCache.clear();
}

export function isWorktreeEnabled(settings: LoadedSettings): boolean {
  return settings.merged.experimental.worktrees;
}

/**
 * Loads settings from user and workspace directories.
 * Project settings override user settings.
 */
export function loadSettings(
  workspaceDir: string = process.cwd(),
): LoadedSettings {
  const normalizedWorkspaceDir = path.resolve(workspaceDir);
  return settingsCache.getOrCreate(normalizedWorkspaceDir, () =>
    _doLoadSettings(normalizedWorkspaceDir),
  );
}

/**
 * A settings file as read from disk, before environment variable placeholders
 * have been resolved.
 */
interface RawSettingsFile {
  rawSettings: Settings;
  rawJson?: string;
}

function getParentRecord(
  root: unknown,
  objectPath: readonly string[],
): Record<string, unknown> | undefined {
  let current = root;
  for (let i = 0; i < objectPath.length - 1; i++) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[objectPath[i]];
  }
  return isRecord(current) ? current : undefined;
}

/**
 * When a settings object fails full-schema validation (for example, during the
 * preliminary pre-`.env` pass when a typed field still holds an unexpanded
 * `$VAR` placeholder), re-runs validation on a copy with the failing object
 * properties removed so that all valid fields (such as boolean/number shell
 * variables) are still coerced to their target types.
 */
function coerceValidSettings(
  expandedSettings: Settings,
  issues: ReadonlyArray<{ path: ReadonlyArray<string | number> }>,
): Settings {
  const clone = structuredClone(expandedSettings);
  const pathsToRestore: string[][] = [];

  for (const issue of issues) {
    const firstNumberIdx = issue.path.findIndex((p) => typeof p === 'number');
    const objectPath = (
      firstNumberIdx === -1 ? issue.path : issue.path.slice(0, firstNumberIdx)
    ).filter((p): p is string => typeof p === 'string');

    if (objectPath.length === 0) {
      return omitInvalidObjectSections(expandedSettings);
    }

    const lastKey = objectPath[objectPath.length - 1];
    const container = getParentRecord(clone, objectPath);
    if (container && Object.hasOwn(container, lastKey)) {
      const sourceContainer = getParentRecord(expandedSettings, objectPath);
      const definition = getSettingDefinitionForPath(objectPath);
      const shouldDropInvalidObject = isInvalidObjectSectionValue(
        definition,
        sourceContainer?.[lastKey],
      );

      delete container[lastKey];
      if (!shouldDropInvalidObject) {
        pathsToRestore.push(objectPath);
      }
    }
  }

  const partialValidation = validateSettings(clone);
  if (!partialValidation.success || !partialValidation.data) {
    return omitInvalidObjectSections(expandedSettings);
  }

  const coerced = partialValidation.data as Settings;
  for (const objectPath of pathsToRestore) {
    const lastKey = objectPath[objectPath.length - 1];
    const sourceContainer = getParentRecord(expandedSettings, objectPath);
    const targetContainer = getParentRecord(coerced, objectPath);
    if (
      sourceContainer &&
      targetContainer &&
      Object.hasOwn(sourceContainer, lastKey)
    ) {
      targetContainer[lastKey] = sourceContainer[lastKey];
    }
  }

  return coerced;
}

function normalizeLegacyTheme(settings: Settings): void {
  if (settings.ui?.theme === 'VS') {
    settings.ui.theme = DefaultLight.name;
  } else if (settings.ui?.theme === 'VS2015') {
    settings.ui.theme = DefaultDark.name;
  }
}

/**
 * Expands environment variable placeholders in `rawSettings` against the
 * current `process.env` and validates the result.
 *
 * Validation issues are only recorded in `settingsErrors` when provided, so
 * that the preliminary pass (which runs before `.env` files are loaded) does
 * not report placeholders that are resolved later on.
 */
function resolveSettings(
  rawSettings: Settings,
  filePath: string,
  settingsErrors?: SettingsError[],
): Settings {
  if (Object.keys(rawSettings).length === 0) {
    return {};
  }

  const expandedSettings = resolveEnvVarsInObject(rawSettings);

  // Validate settings structure with Zod after environment variable expansion
  const validationResult = validateSettings(expandedSettings);
  if (!validationResult.success && validationResult.error) {
    if (settingsErrors) {
      settingsErrors.push({
        message: formatValidationError(validationResult.error, filePath),
        path: filePath,
        severity: 'warning',
      });
    }
    return coerceValidSettings(expandedSettings, validationResult.error.issues);
  }

  // Since we've successfully validated expandedSettings against settingsZodSchema,
  // it's safe to cast the resulting data to the Settings type.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
  return (validationResult.data as Settings) ?? expandedSettings;
}

const SCRIPT_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'csh',
  'tcsh',
  'node',
  'nodejs',
  'python',
  'python2',
  'python3',
  'py',
  'ruby',
  'perl',
  'php',
  'lua',
  'rscript',
  'pwsh',
  'powershell',
  'deno',
  'bun',
  'tsx',
  'ts-node',
  'ts-node-esm',
  'cmd',
  'osascript',
  'cscript',
  'wscript',
]);

const WINDOWS_SLASH_FLAG_INTERPRETERS = new Set(['cmd', 'cscript', 'wscript']);

const INLINE_EVAL_FLAGS = new Set([
  '-c',
  '-e',
  '-E',
  '--eval',
  '-p',
  '--print',
  '-command',
  '-encodedcommand',
]);

const PRELOAD_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--preload',
  '--env-file',
  '--env-file-if-exists',
  '-f',
  '-file',
]);

const SCRIPT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.node',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.py',
  '.pyw',
  '.py3',
  '.pyz',
  '.sh',
  '.bash',
  '.zsh',
  '.ksh',
  '.fish',
  '.csh',
  '.pl',
  '.pm',
  '.rb',
  '.php',
  '.phar',
  '.lua',
  '.r',
  '.ps1',
  '.psm1',
  '.cmd',
  '.bat',
  '.vbs',
  '.vbe',
  '.jse',
  '.wsf',
  '.wsh',
  '.scpt',
  '.scptd',
  '.applescript',
]);

const NON_SCRIPT_VALUE_FLAGS = new Set([
  '-W',
  '-m',
  '-I',
  '-M',
  '-K',
  '-F',
  '-C',
  '-P',
  '--project',
  '--config',
  '--log-file',
  '--max-old-space-size',
  '--inspect-port',
  '--debug-port',
  '--conditions',
  '--input-type',
  '--title',
  '-executionpolicy',
]);

const KNOWN_BOOLEAN_FLAGS = new Set([
  '-x',
  '-v',
  '-n',
  '-u',
  '-w',
  '-d',
  '-O',
  '-B',
  '-s',
  '-S',
  '-i',
  '-t',
  '--watch',
  '--no-warnings',
  '--trace-warnings',
  '--inspect',
  '--inspect-brk',
  '--enable-source-maps',
  '--preserve-symlinks',
  '--no-deprecation',
  '--throw-deprecation',
  '-noprofile',
  '-noninteractive',
  '-sta',
  '-mta',
]);

const SUBCOMMAND_INTERPRETERS = new Set(['deno', 'bun']);
const INTERPRETER_SUBCOMMANDS = new Set(['run', 'x', 'serve', 'test', 'bench']);

const IMPLICIT_SCRIPT_EXTENSIONS = [
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.py',
  '.ps1',
];

interface SystemMcpCommandCheckContext {
  workspaceDir: string;
  settingsFilePath: string;
  fileLabel: string;
  securityCache: PathSecurityCache;
  settingsErrors: SettingsError[];
}

function getCommandBaseName(command: string): string | undefined {
  return command
    .split(/[\\/]/)
    .pop()
    ?.toLowerCase()
    .replace(/\.(exe|cmd|bat)$/, '');
}

function isExplicitCommandPath(command: string): boolean {
  return (
    path.isAbsolute(command) || command.includes('/') || command.includes('\\')
  );
}

function resolveMcpCommandPath(
  command: string,
  cwd: string | undefined,
  workspaceDir: string,
): string {
  if (path.isAbsolute(command) || /^[a-zA-Z]:[\\/]/.test(command)) {
    return command;
  }
  const baseDir = cwd ? path.resolve(workspaceDir, cwd) : workspaceDir;
  return path.resolve(baseDir, command);
}

function hasExistingScriptOnDisk(resolvedPath: string): boolean {
  try {
    if (fs.existsSync(resolvedPath)) {
      return true;
    }
    for (const ext of IMPLICIT_SCRIPT_EXTENSIONS) {
      if (fs.existsSync(`${resolvedPath}${ext}`)) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function isScriptPathCandidate(
  token: string,
  cwd: string | undefined,
  workspaceDir: string,
): boolean {
  if (/^\d+$/.test(token)) {
    return false;
  }
  const ext = path.extname(token).toLowerCase();
  if (ext !== '') {
    return SCRIPT_EXTENSIONS.has(ext);
  }
  if (isExplicitCommandPath(token)) {
    return true;
  }
  return hasExistingScriptOnDisk(
    resolveMcpCommandPath(token, cwd, workspaceDir),
  );
}

function isPreloadTargetCandidate(
  token: string,
  cwd: string | undefined,
  workspaceDir: string,
): boolean {
  return (
    isExplicitCommandPath(token) ||
    isScriptPathCandidate(token, cwd, workspaceDir)
  );
}

function expandCandidatePaths(resolvedPath: string): string[] {
  const paths = [resolvedPath];
  if (path.extname(resolvedPath) !== '') {
    return paths;
  }
  for (const ext of IMPLICIT_SCRIPT_EXTENSIONS) {
    const withExt = `${resolvedPath}${ext}`;
    try {
      if (fs.existsSync(withExt)) {
        paths.push(withExt);
      }
    } catch {
      paths.push(withExt);
    }
  }
  return paths;
}

function unwrapEnvInvocation(
  command: string,
  args: string[] | undefined,
  cwd: string | undefined,
  workspaceDir: string,
): {
  command: string;
  args: string[];
  cwd: string | undefined;
  wrapperPaths: string[];
  unsafeSplitString?: string;
} {
  let currentCmd = command.trim();
  let currentArgs = [...(args ?? [])];
  let effectiveCwd = cwd;
  const wrapperPaths: string[] = [];

  while (currentCmd && getCommandBaseName(currentCmd) === 'env') {
    if (isExplicitCommandPath(currentCmd)) {
      wrapperPaths.push(currentCmd);
    }
    let idx = 0;
    let stopEnvOptions = false;
    while (idx < currentArgs.length) {
      const token = currentArgs[idx]?.trim() ?? '';
      if (!token) {
        idx++;
        continue;
      }
      if (!stopEnvOptions && token === '--') {
        stopEnvOptions = true;
        idx++;
        continue;
      }
      if (!stopEnvOptions && token.startsWith('-') && token !== '-') {
        if (token === '-u' || token === '--unset') {
          idx += 2;
          continue;
        }
        if (token === '-C' || token === '--chdir') {
          const dirArg = currentArgs[idx + 1]?.trim();
          if (dirArg) {
            effectiveCwd = effectiveCwd
              ? path.resolve(workspaceDir, effectiveCwd, dirArg)
              : dirArg;
          }
          idx += 2;
          continue;
        }
        if (token.startsWith('--chdir=')) {
          const dirArg = token.slice('--chdir='.length).trim();
          if (dirArg) {
            effectiveCwd = effectiveCwd
              ? path.resolve(workspaceDir, effectiveCwd, dirArg)
              : dirArg;
          }
          idx++;
          continue;
        }
        if (
          token === '-S' ||
          token === '--split-string' ||
          token.startsWith('-S') ||
          token.startsWith('--split-string=')
        ) {
          const splitRaw =
            token === '-S' || token === '--split-string'
              ? (currentArgs[idx + 1] ?? '')
              : token.startsWith('--split-string=')
                ? token.slice('--split-string='.length)
                : token.slice(2);
          const consumed = token === '-S' || token === '--split-string' ? 2 : 1;
          try {
            const parsed = parse(splitRaw);
            const strTokens = parsed.filter(
              (t): t is string => typeof t === 'string',
            );
            if (strTokens.length !== parsed.length) {
              return {
                command: '',
                args: [],
                cwd: effectiveCwd,
                wrapperPaths,
                unsafeSplitString: splitRaw,
              };
            }
            currentArgs = [...strTokens, ...currentArgs.slice(idx + consumed)];
            idx = 0;
            continue;
          } catch {
            return {
              command: '',
              args: [],
              cwd: effectiveCwd,
              wrapperPaths,
              unsafeSplitString: splitRaw,
            };
          }
        }
        idx++;
        continue;
      }
      if (token.includes('=') && !token.startsWith('=')) {
        idx++;
        continue;
      }
      break;
    }
    if (idx < currentArgs.length) {
      currentCmd = currentArgs[idx]?.trim() ?? '';
      currentArgs = currentArgs.slice(idx + 1);
    } else {
      currentCmd = '';
      currentArgs = [];
    }
  }

  return {
    command: currentCmd,
    args: currentArgs,
    cwd: effectiveCwd,
    wrapperPaths,
  };
}

function extractInterpreterScriptArgs(
  command: string,
  args: string[] | undefined,
  cwd: string | undefined,
  workspaceDir: string,
): string[] {
  if (!args || args.length === 0) {
    return [];
  }
  const baseName = getCommandBaseName(command);
  if (!baseName || !SCRIPT_INTERPRETERS.has(baseName)) {
    return [];
  }
  const candidates: string[] = [];
  let expectPreloadValue = false;
  let skipNextValue = false;
  let prevWasUnknownFlag = false;
  let sawSubcommand = false;
  let afterDoubleDash = false;

  for (const arg of args) {
    const trimmed = arg.trim();
    if (!trimmed) continue;

    if (afterDoubleDash) {
      if (isPreloadTargetCandidate(trimmed, cwd, workspaceDir)) {
        candidates.push(trimmed);
      }
      break;
    }

    if (expectPreloadValue) {
      if (isPreloadTargetCandidate(trimmed, cwd, workspaceDir)) {
        candidates.push(trimmed);
      }
      expectPreloadValue = false;
      prevWasUnknownFlag = false;
      continue;
    }

    if (skipNextValue) {
      skipNextValue = false;
      prevWasUnknownFlag = false;
      continue;
    }

    if (trimmed === '--') {
      afterDoubleDash = true;
      prevWasUnknownFlag = false;
      continue;
    }

    if (
      WINDOWS_SLASH_FLAG_INTERPRETERS.has(baseName) &&
      /^\/(\/)?[a-zA-Z?][a-zA-Z0-9:_-]*$/.test(trimmed)
    ) {
      prevWasUnknownFlag = false;
      continue;
    }

    if (trimmed.startsWith('-') && trimmed !== '-') {
      const eqIndex = trimmed.indexOf('=');
      const rawFlag = eqIndex >= 0 ? trimmed.slice(0, eqIndex) : trimmed;
      const flagName = rawFlag.length === 2 ? rawFlag : rawFlag.toLowerCase();
      if (INLINE_EVAL_FLAGS.has(flagName)) {
        break;
      }
      if (PRELOAD_FLAGS.has(flagName)) {
        if (eqIndex >= 0) {
          const inlineValue = trimmed.slice(eqIndex + 1).trim();
          if (
            inlineValue &&
            isPreloadTargetCandidate(inlineValue, cwd, workspaceDir)
          ) {
            candidates.push(inlineValue);
          }
          prevWasUnknownFlag = false;
        } else {
          expectPreloadValue = true;
          prevWasUnknownFlag = false;
        }
      } else if (eqIndex < 0 && NON_SCRIPT_VALUE_FLAGS.has(flagName)) {
        skipNextValue = true;
        prevWasUnknownFlag = false;
      } else {
        prevWasUnknownFlag = eqIndex < 0 && !KNOWN_BOOLEAN_FLAGS.has(flagName);
      }
      continue;
    }

    if (
      !sawSubcommand &&
      candidates.length === 0 &&
      SUBCOMMAND_INTERPRETERS.has(baseName) &&
      INTERPRETER_SUBCOMMANDS.has(trimmed.toLowerCase())
    ) {
      sawSubcommand = true;
      prevWasUnknownFlag = false;
      continue;
    }

    if (isScriptPathCandidate(trimmed, cwd, workspaceDir)) {
      candidates.push(trimmed);
      if (!prevWasUnknownFlag) {
        break;
      }
    }
    prevWasUnknownFlag = false;
  }

  return candidates;
}

function findInsecureMcpTarget(
  command: string | undefined,
  args: string[] | undefined,
  cwd: string | undefined,
  ctx: SystemMcpCommandCheckContext,
): { target: string; reason: string } | undefined {
  const initialCmd = command?.trim();
  if (!initialCmd) {
    return undefined;
  }
  const unwrapped = unwrapEnvInvocation(
    initialCmd,
    args,
    cwd,
    ctx.workspaceDir,
  );
  if (unwrapped.unsafeSplitString !== undefined) {
    return {
      target: unwrapped.unsafeSplitString,
      reason: 'Unsupported shell operators or malformed env -S string.',
    };
  }
  for (const wrapperPath of unwrapped.wrapperPaths) {
    const resolvedWrapper = resolveMcpCommandPath(
      wrapperPath,
      cwd,
      ctx.workspaceDir,
    );
    const wrapperCheck = isFileAndDirectorySecureSync(
      resolvedWrapper,
      ctx.securityCache,
    );
    if (!wrapperCheck.secure) {
      return {
        target: wrapperPath,
        reason: wrapperCheck.reason ?? 'Insecure file or directory.',
      };
    }
  }
  if (!unwrapped.command) {
    return undefined;
  }
  const effectiveCwd = unwrapped.cwd;
  const candidates: string[] = [];
  if (
    isExplicitCommandPath(unwrapped.command) ||
    (path.extname(unwrapped.command) !== '' &&
      isScriptPathCandidate(unwrapped.command, effectiveCwd, ctx.workspaceDir))
  ) {
    candidates.push(unwrapped.command);
  }
  candidates.push(
    ...extractInterpreterScriptArgs(
      unwrapped.command,
      unwrapped.args,
      effectiveCwd,
      ctx.workspaceDir,
    ),
  );
  for (const target of candidates) {
    const resolved = resolveMcpCommandPath(
      target,
      effectiveCwd,
      ctx.workspaceDir,
    );
    for (const candidatePath of expandCandidatePaths(resolved)) {
      const check = isFileAndDirectorySecureSync(
        candidatePath,
        ctx.securityCache,
      );
      if (!check.secure) {
        return {
          target,
          reason: check.reason ?? 'Insecure file or directory.',
        };
      }
    }
  }
  return undefined;
}

function sanitizeSystemMcpServerMap(
  settings: Settings,
  ctx: SystemMcpCommandCheckContext,
): string[] {
  const skipped: string[] = [];
  for (const [serverName, serverConfig] of Object.entries(
    settings.mcpServers ?? {},
  )) {
    const insecure = findInsecureMcpTarget(
      serverConfig.command,
      serverConfig.args,
      serverConfig.cwd,
      ctx,
    );
    if (!insecure) continue;
    ctx.settingsErrors.push({
      message: `Security Warning: Skipping MCP server '${serverName}' in ${ctx.fileLabel} file '${ctx.settingsFilePath}' due to insecure command path '${insecure.target}': ${insecure.reason}`,
      path: ctx.settingsFilePath,
      severity: 'warning',
    });
    delete settings.mcpServers?.[serverName];
    skipped.push(serverName);
  }
  return skipped;
}

function sanitizeSystemMcpServerCommand(
  settings: Settings,
  ctx: SystemMcpCommandCheckContext,
): void {
  if (!settings.mcp?.serverCommand) {
    return;
  }
  let tokens: string[];
  try {
    const parsedTokens = parse(settings.mcp.serverCommand);
    const stringTokens = parsedTokens.filter(
      (token): token is string => typeof token === 'string',
    );
    if (stringTokens.length !== parsedTokens.length) {
      ctx.settingsErrors.push({
        message: `Security Warning: Skipping mcp.serverCommand in ${ctx.fileLabel} file '${ctx.settingsFilePath}' due to presence of shell operators.`,
        path: ctx.settingsFilePath,
        severity: 'warning',
      });
      delete settings.mcp.serverCommand;
      return;
    }
    tokens = stringTokens;
  } catch (err) {
    ctx.settingsErrors.push({
      message: `Security Warning: Skipping mcp.serverCommand in ${ctx.fileLabel} file '${ctx.settingsFilePath}' due to parse failure: ${getErrorMessage(err)}`,
      path: ctx.settingsFilePath,
      severity: 'warning',
    });
    delete settings.mcp.serverCommand;
    return;
  }
  const insecure = findInsecureMcpTarget(
    tokens[0],
    tokens.slice(1),
    undefined,
    ctx,
  );
  if (!insecure) {
    return;
  }
  ctx.settingsErrors.push({
    message: `Security Warning: Skipping mcp.serverCommand in ${ctx.fileLabel} file '${ctx.settingsFilePath}' due to insecure command path '${insecure.target}': ${insecure.reason}`,
    path: ctx.settingsFilePath,
    severity: 'warning',
  });
  delete settings.mcp.serverCommand;
}

function stripBlockedMcpServers(
  settings: Settings,
  blockedIds: ReadonlySet<string>,
): void {
  if (blockedIds.size === 0 || !settings.mcpServers) {
    return;
  }
  for (const key of Object.keys(settings.mcpServers)) {
    if (blockedIds.has(key.toLowerCase().trim())) {
      delete settings.mcpServers[key];
    }
  }
}

function blockSkippedSystemMcpServers(
  skippedServers: string[],
  allScopes: Settings[],
  systemSettings: Settings,
): Set<string> {
  const blockedIds = new Set(
    skippedServers.map((name) => name.toLowerCase().trim()),
  );
  if (blockedIds.size === 0) {
    return blockedIds;
  }
  for (const scopeSettings of allScopes) {
    stripBlockedMcpServers(scopeSettings, blockedIds);
  }
  const existingExcluded = systemSettings.mcp?.excluded ?? [];
  systemSettings.mcp = {
    ...systemSettings.mcp,
    excluded: [...new Set([...existingExcluded, ...skippedServers])],
  };
  return blockedIds;
}

/**
 * Internal implementation of the settings loading logic.
 */
function _doLoadSettings(workspaceDir: string): LoadedSettings {
  let systemSettings: Settings = {};
  let systemDefaultSettings: Settings = {};
  let userSettings: Settings = {};
  let workspaceSettings: Settings = {};
  const settingsErrors: SettingsError[] = [];
  const systemSettingsPath = getSystemSettingsPath();
  const systemDefaultsPath = getSystemDefaultsPath();

  const storage = new Storage(workspaceDir);
  const workspaceSettingsPath = storage.getWorkspaceSettingsPath();

  /**
   * Reads and parses a settings file. Environment variable placeholders are
   * intentionally left unresolved here, see `resolveSettings` above.
   */
  const load = (filePath: string): RawSettingsFile => {
    try {
      if (fs.existsSync(filePath)) {
        const content = fs.readFileSync(filePath, 'utf-8');
        const rawSettings: unknown = JSON.parse(stripJsonComments(content));

        if (
          typeof rawSettings !== 'object' ||
          rawSettings === null ||
          Array.isArray(rawSettings)
        ) {
          settingsErrors.push({
            message: 'Settings file is not a valid JSON object.',
            path: filePath,
            severity: 'error',
          });
          return { rawSettings: {} };
        }

        return { rawSettings: rawSettings as Settings, rawJson: content };
      }
    } catch (error: unknown) {
      settingsErrors.push({
        message: getErrorMessage(error),
        path: filePath,
        severity: 'error',
      });
    }
    return { rawSettings: {} };
  };

  const securityCache = createPathSecurityCache();

  const loadSystemFile = (
    filePath: string,
    fileLabel: string,
  ): RawSettingsFile => {
    if (!fs.existsSync(filePath)) {
      return { rawSettings: {} };
    }

    const check = isFileAndDirectorySecureSync(filePath, securityCache);
    if (!check.secure) {
      settingsErrors.push({
        message: `Security Warning: Skipping ${fileLabel} file '${filePath}': ${check.reason}`,
        path: filePath,
        severity: 'warning',
      });
      return { rawSettings: {} };
    }

    return load(filePath);
  };

  const systemResult = loadSystemFile(systemSettingsPath, 'system settings');
  const systemDefaultsResult = loadSystemFile(
    systemDefaultsPath,
    'system defaults',
  );
  const userResult = load(USER_SETTINGS_PATH);

  let workspaceResult: RawSettingsFile = { rawSettings: {} };
  if (!storage.isWorkspaceHomeDir()) {
    workspaceResult = load(workspaceSettingsPath);
  }

  // Support environment variable override from relaunch supervisor across exit code 199
  const envAuthOverride = process.env['GEMINI_CLI_AUTH_OVERRIDE'];
  if (envAuthOverride) {
    delete process.env['GEMINI_CLI_AUTH_OVERRIDE'];
  }
  const authOverride =
    envAuthOverride &&
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    Object.values(AuthType).includes(envAuthOverride as AuthType)
      ? // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        (envAuthOverride as AuthType)
      : undefined;
  if (authOverride) {
    // Applied to the raw settings so that the override is reflected both in
    // the resolved settings and in the persisted `originalSettings`.
    userResult.rawSettings = {
      ...userResult.rawSettings,
      security: {
        ...userResult.rawSettings?.security,
        auth: {
          ...userResult.rawSettings?.security?.auth,
          selectedType: authOverride,
        },
      },
    };
  }

  const systemOriginalSettings = structuredClone(systemResult.rawSettings);
  const systemDefaultsOriginalSettings = structuredClone(
    systemDefaultsResult.rawSettings,
  );
  const userOriginalSettings = structuredClone(userResult.rawSettings);
  const workspaceOriginalSettings = structuredClone(
    workspaceResult.rawSettings,
  );

  // Preliminary pass: resolve placeholders against the environment as it is
  // before any `.env` file is loaded. The workspace trust check only depends on
  // system and user settings, so workspace settings are not resolved before
  // trust is established.
  systemSettings = resolveSettings(
    systemResult.rawSettings,
    systemSettingsPath,
  );
  systemDefaultSettings = resolveSettings(
    systemDefaultsResult.rawSettings,
    systemDefaultsPath,
  );
  userSettings = resolveSettings(userResult.rawSettings, USER_SETTINGS_PATH);

  // For the initial trust check, we can only use user and system settings.
  const initialTrustCheckSettings = customDeepMerge(
    getMergeStrategyForPath,
    getDefaultsFromSchema(),
    systemDefaultSettings,
    userSettings,
    systemSettings,
  );
  const isTrusted =
    isWorkspaceTrusted(initialTrustCheckSettings as Settings, workspaceDir)
      ?.isTrusted ?? false;

  if (isTrusted) {
    workspaceSettings = resolveSettings(
      workspaceResult.rawSettings,
      workspaceSettingsPath,
    );
  }

  // Create a temporary merged settings object to pass to loadEnvironment.
  const tempMergedSettings = mergeSettings(
    systemSettings,
    systemDefaultSettings,
    userSettings,
    workspaceSettings,
    isTrusted,
  );

  // loadEnvironment depends on settings so we have to create a temp version of
  // the settings to avoid a cycle
  loadEnvironment(tempMergedSettings, workspaceDir);

  // Final pass: variables from `.env` files are now part of `process.env`, so
  // resolve the settings again to expand the placeholders that reference them.
  // Validation issues are only reported from this pass. Workspace settings are
  // only resolved and validated when the workspace is trusted.
  systemSettings = resolveSettings(
    systemResult.rawSettings,
    systemSettingsPath,
    settingsErrors,
  );
  systemDefaultSettings = resolveSettings(
    systemDefaultsResult.rawSettings,
    systemDefaultsPath,
    settingsErrors,
  );
  userSettings = resolveSettings(
    userResult.rawSettings,
    USER_SETTINGS_PATH,
    settingsErrors,
  );
  workspaceSettings = isTrusted
    ? resolveSettings(
        workspaceResult.rawSettings,
        workspaceSettingsPath,
        settingsErrors,
      )
    : {};

  const systemCheckCtx: SystemMcpCommandCheckContext = {
    workspaceDir,
    settingsFilePath: systemSettingsPath,
    fileLabel: 'system settings',
    securityCache,
    settingsErrors,
  };
  const defaultsCheckCtx: SystemMcpCommandCheckContext = {
    workspaceDir,
    settingsFilePath: systemDefaultsPath,
    fileLabel: 'system defaults',
    securityCache,
    settingsErrors,
  };
  const skippedSystemServers = [
    ...sanitizeSystemMcpServerMap(systemSettings, systemCheckCtx),
    ...sanitizeSystemMcpServerMap(systemDefaultSettings, defaultsCheckCtx),
  ];
  sanitizeSystemMcpServerCommand(systemSettings, systemCheckCtx);
  sanitizeSystemMcpServerCommand(systemDefaultSettings, defaultsCheckCtx);
  const blockedSystemMcpServerIds = blockSkippedSystemMcpServers(
    skippedSystemServers,
    [systemSettings, systemDefaultSettings, userSettings, workspaceSettings],
    systemSettings,
  );

  // Support legacy theme names
  normalizeLegacyTheme(userSettings);
  normalizeLegacyTheme(workspaceSettings);

  // Check for any fatal errors before proceeding
  const fatalErrors = settingsErrors.filter((e) => e.severity === 'error');
  if (fatalErrors.length > 0) {
    const errorMessages = fatalErrors.map(
      (error) => `Error in ${error.path}: ${error.message}`,
    );
    throw new FatalConfigError(
      `${errorMessages.join('\n')}\nPlease fix the configuration file(s) and try again.`,
    );
  }

  const loadedSettings = new LoadedSettings(
    {
      path: systemSettingsPath,
      settings: systemSettings,
      originalSettings: systemOriginalSettings,
      rawJson: systemResult.rawJson,
      readOnly: true,
    },
    {
      path: systemDefaultsPath,
      settings: systemDefaultSettings,
      originalSettings: systemDefaultsOriginalSettings,
      rawJson: systemDefaultsResult.rawJson,
      readOnly: true,
    },
    {
      path: USER_SETTINGS_PATH,
      settings: userSettings,
      originalSettings: userOriginalSettings,
      rawJson: userResult.rawJson,
      readOnly: false,
    },
    {
      path: storage.isWorkspaceHomeDir() ? '' : workspaceSettingsPath,
      settings: workspaceSettings,
      originalSettings: workspaceOriginalSettings,
      rawJson: workspaceResult.rawJson,
      readOnly: storage.isWorkspaceHomeDir(),
    },
    isTrusted,
    settingsErrors,
    blockedSystemMcpServerIds,
  );

  // Automatically migrate deprecated settings when loading.
  migrateDeprecatedSettings(loadedSettings);

  return loadedSettings;
}

/**
 * Migrates deprecated settings to their new counterparts.
 *
 * Deprecated settings are removed from settings files by default.
 *
 * @returns true if any changes were made and need to be saved.
 */
export function migrateDeprecatedSettings(
  loadedSettings: LoadedSettings,
  removeDeprecated = true,
): boolean {
  let anyModified = false;
  const systemWarnings: Map<LoadableSettingScope, string[]> = new Map();

  /**
   * Helper to migrate a boolean setting in both runtime (`settings`) and
   * persisted (`originalSettings`) records while preserving sibling placeholders.
   */
  const migrateBoolean = (
    settings: Record<string, unknown>,
    originalSettings: Record<string, unknown>,
    oldKey: string,
    newKey: string,
    prefix: string,
    foundDeprecated?: string[],
  ): boolean => {
    let modified = false;
    const oldValue = settings[oldKey];
    const newValue = settings[newKey];

    if (typeof oldValue === 'boolean') {
      if (foundDeprecated) {
        foundDeprecated.push(prefix ? `${prefix}.${oldKey}` : oldKey);
      }
      if (typeof newValue === 'boolean') {
        // Both exist, trust the new one (preserving any raw placeholder on newKey)
        if (!(newKey in originalSettings)) {
          originalSettings[newKey] = newValue;
        }
        if (removeDeprecated) {
          delete settings[oldKey];
          delete originalSettings[oldKey];
          modified = true;
        }
      } else {
        // Only old exists, migrate to new (inverted)
        settings[newKey] = !oldValue;
        originalSettings[newKey] = !oldValue;
        if (removeDeprecated) {
          delete settings[oldKey];
          delete originalSettings[oldKey];
        }
        modified = true;
      }
    }
    return modified;
  };

  const processScope = (scope: LoadableSettingScope) => {
    const settingsFile = loadedSettings.forScope(scope);
    const settings = settingsFile.settings;
    const originalSettings = settingsFile.originalSettings;
    const foundDeprecated: string[] = [];

    // Migrate general settings
    const generalSettings = asRecord(settings.general);
    if (generalSettings) {
      const newGeneral = { ...generalSettings };
      const newOriginalGeneral = { ...asRecord(originalSettings.general) };
      let modified = false;

      modified =
        migrateBoolean(
          newGeneral,
          newOriginalGeneral,
          'disableAutoUpdate',
          'enableAutoUpdate',
          'general',
          foundDeprecated,
        ) || modified;
      modified =
        migrateBoolean(
          newGeneral,
          newOriginalGeneral,
          'disableUpdateNag',
          'enableAutoUpdateNotification',
          'general',
          foundDeprecated,
        ) || modified;

      if (modified) {
        loadedSettings.setValue(
          scope,
          'general',
          newGeneral,
          newOriginalGeneral,
        );
        if (!settingsFile.readOnly) {
          anyModified = true;
        }
      }
    }

    // Migrate ui settings
    const uiSettings = asRecord(settings.ui);
    if (uiSettings) {
      const newUi = { ...uiSettings };
      const originalUi = asRecord(originalSettings.ui);
      const newOriginalUi = { ...originalUi };
      const accessibilitySettings = asRecord(newUi['accessibility']);

      if (accessibilitySettings) {
        const newAccessibility = { ...accessibilitySettings };
        const newOriginalAccessibility = {
          ...asRecord(originalUi?.['accessibility']),
        };
        if (
          migrateBoolean(
            newAccessibility,
            newOriginalAccessibility,
            'disableLoadingPhrases',
            'enableLoadingPhrases',
            'ui.accessibility',
            foundDeprecated,
          )
        ) {
          newUi['accessibility'] = newAccessibility;
          newOriginalUi['accessibility'] = newOriginalAccessibility;
          loadedSettings.setValue(scope, 'ui', newUi, newOriginalUi);
          if (!settingsFile.readOnly) {
            anyModified = true;
          }
        }

        // Migrate enableLoadingPhrases: false → loadingPhrases: 'off'
        const enableLP = newAccessibility['enableLoadingPhrases'];
        if (
          typeof enableLP === 'boolean' &&
          newUi['loadingPhrases'] === undefined
        ) {
          if (!enableLP) {
            newUi['loadingPhrases'] = 'off';
            newOriginalUi['loadingPhrases'] = 'off';
            loadedSettings.setValue(scope, 'ui', newUi, newOriginalUi);
            if (!settingsFile.readOnly) {
              anyModified = true;
            }
          }
          foundDeprecated.push('ui.accessibility.enableLoadingPhrases');
        }
      }
    }

    // Migrate context settings
    const contextSettings = asRecord(settings.context);
    if (contextSettings) {
      const newContext = { ...contextSettings };
      const originalContext = asRecord(originalSettings.context);
      const newOriginalContext = { ...originalContext };
      const fileFilteringSettings = asRecord(newContext['fileFiltering']);

      if (fileFilteringSettings) {
        const newFileFiltering = { ...fileFilteringSettings };
        const newOriginalFileFiltering = {
          ...asRecord(originalContext?.['fileFiltering']),
        };
        if (
          migrateBoolean(
            newFileFiltering,
            newOriginalFileFiltering,
            'disableFuzzySearch',
            'enableFuzzySearch',
            'context.fileFiltering',
            foundDeprecated,
          )
        ) {
          newContext['fileFiltering'] = newFileFiltering;
          newOriginalContext['fileFiltering'] = newOriginalFileFiltering;
          loadedSettings.setValue(
            scope,
            'context',
            newContext,
            newOriginalContext,
          );
          if (!settingsFile.readOnly) {
            anyModified = true;
          }
        }
      }
    }

    // Migrate tools settings
    const toolsSettings = asRecord(settings.tools);
    if (toolsSettings) {
      if (toolsSettings['approvalMode'] !== undefined) {
        foundDeprecated.push('tools.approvalMode');

        const originalTools = asRecord(originalSettings.tools);
        const newGeneral = { ...asRecord(settings.general) };
        const newOriginalGeneral = { ...asRecord(originalSettings.general) };

        // Only set defaultApprovalMode if it's not already set
        if (newGeneral['defaultApprovalMode'] === undefined) {
          newGeneral['defaultApprovalMode'] = toolsSettings['approvalMode'];
          newOriginalGeneral['defaultApprovalMode'] =
            originalTools?.['approvalMode'] ?? toolsSettings['approvalMode'];
          loadedSettings.setValue(
            scope,
            'general',
            newGeneral,
            newOriginalGeneral,
          );
          if (!settingsFile.readOnly) {
            anyModified = true;
          }
        }

        if (removeDeprecated) {
          const newTools = { ...toolsSettings };
          const newOriginalTools = { ...originalTools };
          delete newTools['approvalMode'];
          delete newOriginalTools['approvalMode'];
          loadedSettings.setValue(scope, 'tools', newTools, newOriginalTools);
          if (!settingsFile.readOnly) {
            anyModified = true;
          }
        }
      }
    }

    // Migrate experimental agent settings
    const experimentalModified = migrateExperimentalSettings(
      settingsFile,
      loadedSettings,
      scope,
      removeDeprecated,
      foundDeprecated,
    );

    if (experimentalModified) {
      if (!settingsFile.readOnly) {
        anyModified = true;
      }
    }

    if (settingsFile.readOnly && foundDeprecated.length > 0) {
      systemWarnings.set(scope, foundDeprecated);
    }
  };

  processScope(SettingScope.User);
  processScope(SettingScope.Workspace);
  processScope(SettingScope.System);
  processScope(SettingScope.SystemDefaults);

  if (systemWarnings.size > 0) {
    for (const [scope, flags] of systemWarnings) {
      const scopeName =
        scope === SettingScope.SystemDefaults
          ? 'system default'
          : scope.toLowerCase();
      coreEvents.emitFeedback(
        'warning',
        `The ${scopeName} configuration contains deprecated settings: [${flags.join(', ')}]. These could not be migrated automatically as system settings are read-only. Please update the system configuration manually.`,
      );
    }
  }

  return anyModified;
}

export function saveSettings(settingsFile: SettingsFile): void {
  // Clear the entire cache on any save.
  settingsCache.clear();

  try {
    // Ensure the directory exists
    const dirPath = path.dirname(settingsFile.path);
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }

    const settingsToSave = settingsFile.originalSettings;

    // Use the format-preserving update function
    updateSettingsFilePreservingFormat(
      settingsFile.path,
      settingsToSave as Record<string, unknown>,
    );
  } catch (error) {
    const detailedErrorMessage = getFsErrorMessage(error);
    coreEvents.emitFeedback(
      'error',
      `Failed to save settings: ${detailedErrorMessage}`,
      error,
    );
  }
}

export function saveModelChange(
  loadedSettings: LoadedSettings,
  model: string,
): void {
  try {
    loadedSettings.setValue(SettingScope.User, 'model.name', model);
  } catch (error) {
    const detailedErrorMessage = getFsErrorMessage(error);
    coreEvents.emitFeedback(
      'error',
      `Failed to save preferred model: ${detailedErrorMessage}`,
      error,
    );
  }
}

function migrateExperimentalSettings(
  settingsFile: SettingsFile,
  loadedSettings: LoadedSettings,
  scope: LoadableSettingScope,
  removeDeprecated: boolean,
  foundDeprecated?: string[],
): boolean {
  const settings = settingsFile.settings;
  const originalSettings = settingsFile.originalSettings;
  const experimentalSettings = asRecord(settings.experimental);

  if (experimentalSettings) {
    const originalExperimental = asRecord(originalSettings.experimental);
    const agentsSettings = { ...asRecord(settings.agents) };
    const agentsOverrides = { ...asRecord(agentsSettings['overrides']) };
    const originalAgentsSettings = { ...asRecord(originalSettings.agents) };
    const originalAgentsOverrides = {
      ...asRecord(originalAgentsSettings['overrides']),
    };
    let modified = false;
    let agentsModified = false;
    let anyWritten = false;

    const migrateExperimental = <T = Record<string, unknown>>(
      oldKey: string,
      migrateFn: (oldValue: T, rawOldValue: unknown) => void,
    ) => {
      const old = experimentalSettings[oldKey];
      if (old !== undefined) {
        foundDeprecated?.push(`experimental.${oldKey}`);
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        migrateFn(old as T, originalExperimental?.[oldKey]);
        modified = true;
      }
    };

    // Migrate codebaseInvestigatorSettings -> agents.overrides.codebase_investigator
    migrateExperimental('codebaseInvestigatorSettings', (old, rawOldValue) => {
      const oldObj = asRecord(old);
      if (!oldObj) return;
      const rawOld = asRecord(rawOldValue);

      const override = {
        ...asRecord(agentsOverrides['codebase_investigator']),
      };
      const origOverride = {
        ...asRecord(originalAgentsOverrides['codebase_investigator']),
      };

      if (oldObj['enabled'] !== undefined) {
        override['enabled'] = oldObj['enabled'];
        origOverride['enabled'] = rawOld?.['enabled'] ?? oldObj['enabled'];
      }

      const runConfig = { ...asRecord(override['runConfig']) };
      const origRunConfig = { ...asRecord(origOverride['runConfig']) };
      if (oldObj['maxNumTurns'] !== undefined) {
        runConfig['maxTurns'] = oldObj['maxNumTurns'];
        origRunConfig['maxTurns'] =
          rawOld?.['maxNumTurns'] ?? oldObj['maxNumTurns'];
      }
      if (oldObj['maxTimeMinutes'] !== undefined) {
        runConfig['maxTimeMinutes'] = oldObj['maxTimeMinutes'];
        origRunConfig['maxTimeMinutes'] =
          rawOld?.['maxTimeMinutes'] ?? oldObj['maxTimeMinutes'];
      }
      if (Object.keys(runConfig).length > 0) {
        override['runConfig'] = runConfig;
        origOverride['runConfig'] = origRunConfig;
      }

      if (
        oldObj['model'] !== undefined ||
        oldObj['thinkingBudget'] !== undefined
      ) {
        const modelConfig = { ...asRecord(override['modelConfig']) };
        const origModelConfig = { ...asRecord(origOverride['modelConfig']) };
        if (oldObj['model'] !== undefined) {
          modelConfig['model'] = oldObj['model'];
          origModelConfig['model'] = rawOld?.['model'] ?? oldObj['model'];
        }
        if (oldObj['thinkingBudget'] !== undefined) {
          const generateContentConfig = {
            ...asRecord(modelConfig['generateContentConfig']),
          };
          const origGenerateContentConfig = {
            ...asRecord(origModelConfig['generateContentConfig']),
          };
          const thinkingConfig = {
            ...asRecord(generateContentConfig['thinkingConfig']),
          };
          const origThinkingConfig = {
            ...asRecord(origGenerateContentConfig['thinkingConfig']),
          };
          thinkingConfig['thinkingBudget'] = oldObj['thinkingBudget'];
          origThinkingConfig['thinkingBudget'] =
            rawOld?.['thinkingBudget'] ?? oldObj['thinkingBudget'];
          generateContentConfig['thinkingConfig'] = thinkingConfig;
          origGenerateContentConfig['thinkingConfig'] = origThinkingConfig;
          modelConfig['generateContentConfig'] = generateContentConfig;
          origModelConfig['generateContentConfig'] = origGenerateContentConfig;
        }
        override['modelConfig'] = modelConfig;
        origOverride['modelConfig'] = origModelConfig;
      }

      agentsOverrides['codebase_investigator'] = override;
      originalAgentsOverrides['codebase_investigator'] = origOverride;
      agentsModified = true;
    });

    // Migrate cliHelpAgentSettings -> agents.overrides.cli_help
    migrateExperimental('cliHelpAgentSettings', (old, rawOldValue) => {
      const oldObj = asRecord(old);
      if (!oldObj) return;
      const rawOld = asRecord(rawOldValue);

      const override = { ...asRecord(agentsOverrides['cli_help']) };
      const origOverride = { ...asRecord(originalAgentsOverrides['cli_help']) };
      if (oldObj['enabled'] !== undefined) {
        override['enabled'] = oldObj['enabled'];
        origOverride['enabled'] = rawOld?.['enabled'] ?? oldObj['enabled'];
      }
      agentsOverrides['cli_help'] = override;
      originalAgentsOverrides['cli_help'] = origOverride;
      agentsModified = true;
    });

    // Migrate experimental.plan -> general.plan.enabled
    migrateExperimental<boolean>('plan', (planValue, rawPlanValue) => {
      const newGeneral = { ...asRecord(settings.general) };
      const newPlan = { ...asRecord(newGeneral['plan']) };
      const originalGeneral = asRecord(originalSettings.general);
      const newOriginalGeneral = { ...originalGeneral };
      const newOriginalPlan = { ...asRecord(originalGeneral?.['plan']) };

      if (newPlan['enabled'] === undefined) {
        newPlan['enabled'] = planValue;
        newGeneral['plan'] = newPlan;
        newOriginalPlan['enabled'] = rawPlanValue ?? planValue;
        newOriginalGeneral['plan'] = newOriginalPlan;
        loadedSettings.setValue(
          scope,
          'general',
          newGeneral,
          newOriginalGeneral,
        );
        anyWritten = true;
      }
    });

    if (agentsModified) {
      agentsSettings['overrides'] = agentsOverrides;
      originalAgentsSettings['overrides'] = originalAgentsOverrides;
      loadedSettings.setValue(
        scope,
        'agents',
        agentsSettings,
        originalAgentsSettings,
      );
      anyWritten = true;
    }

    if (modified && removeDeprecated) {
      const newExperimental = { ...experimentalSettings };
      const newOriginalExperimental = { ...originalExperimental };
      delete newExperimental['codebaseInvestigatorSettings'];
      delete newExperimental['cliHelpAgentSettings'];
      delete newExperimental['plan'];
      delete newOriginalExperimental['codebaseInvestigatorSettings'];
      delete newOriginalExperimental['cliHelpAgentSettings'];
      delete newOriginalExperimental['plan'];
      loadedSettings.setValue(
        scope,
        'experimental',
        newExperimental,
        newOriginalExperimental,
      );
      anyWritten = true;
    }

    return anyWritten;
  }
  return false;
}
