/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as dotenv from 'dotenv';
import * as path from 'node:path';

import { ExtensionStorage } from './storage.js';
import type { ExtensionConfig } from '../extension.js';

import prompts from 'prompts';
import { debugLogger, KeychainTokenStorage } from '@google/gemini-cli-core';
import { EXTENSION_SETTINGS_FILENAME } from './variables.js';

export enum ExtensionSettingScope {
  USER = 'user',
  WORKSPACE = 'workspace',
}

export interface ExtensionSetting {
  name: string;
  description: string;
  envVar: string;
  // NOTE: If no value is set, this setting will be considered NOT sensitive.
  sensitive?: boolean;
}

const getKeychainStorageName = (
  extensionName: string,
  extensionId: string,
  scope: ExtensionSettingScope,
  workspaceDir?: string,
): string => {
  const base = `Gemini CLI Extensions ${extensionName} ${extensionId}`;
  if (scope === ExtensionSettingScope.WORKSPACE) {
    if (!workspaceDir) {
      throw new Error('Workspace directory is required for workspace scope');
    }
    return `${base} ${workspaceDir}`;
  }
  return base;
};

export const getEnvFilePath = (
  extensionName: string,
  scope: ExtensionSettingScope,
  workspaceDir?: string,
): string => {
  if (scope === ExtensionSettingScope.WORKSPACE) {
    if (!workspaceDir) {
      throw new Error('Workspace directory is required for workspace scope');
    }
    return path.join(workspaceDir, EXTENSION_SETTINGS_FILENAME);
  }
  return new ExtensionStorage(extensionName).getEnvFilePath();
};

export async function maybePromptForSettings(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  requestSetting: (setting: ExtensionSetting) => Promise<string | undefined>,
  previousExtensionConfig?: ExtensionConfig,
  previousSettings?: Record<string, string>,
): Promise<void> {
  const { name: extensionName, settings } = extensionConfig;
  if (
    (!settings || settings.length === 0) &&
    (!previousExtensionConfig?.settings ||
      previousExtensionConfig.settings.length === 0)
  ) {
    return;
  }
  // We assume user scope here because we don't have a way to ask the user for scope during the initial setup.
  // The user can change the scope later using the `settings set` command.
  const scope = ExtensionSettingScope.USER;
  const envFilePath = getEnvFilePath(extensionName, scope);
  const keychain = new KeychainTokenStorage(
    getKeychainStorageName(extensionName, extensionId, scope),
  );

  if (!settings || settings.length === 0) {
    await clearSettings(envFilePath, keychain);
    return;
  }

  const settingsChanges = getSettingsChanges(
    settings,
    previousExtensionConfig?.settings ?? [],
  );

  const allSettings: Record<string, string> = { ...previousSettings };

  for (const removedEnvSetting of settingsChanges.removeEnv) {
    delete allSettings[removedEnvSetting.envVar];
  }

  for (const removedSensitiveSetting of settingsChanges.removeSensitive) {
    await keychain.deleteSecret(removedSensitiveSetting.envVar);
  }

  for (const setting of settingsChanges.promptForSensitive.concat(
    settingsChanges.promptForEnv,
  )) {
    const answer = await requestSetting(setting);
    if (answer !== undefined) {
      allSettings[setting.envVar] = answer;
    }
  }

  const nonSensitiveSettings: Record<string, string> = {};
  for (const setting of settings) {
    const value = allSettings[setting.envVar];
    if (value === undefined || value === '') {
      continue;
    }
    if (setting.sensitive) {
      await keychain.setSecret(setting.envVar, value);
    } else {
      nonSensitiveSettings[setting.envVar] = value;
    }
  }

  const envContent = formatEnvContent(nonSensitiveSettings);

  if (fsSync.existsSync(envFilePath)) {
    const stat = fsSync.statSync(envFilePath);
    if (stat.isDirectory()) {
      throw new Error(
        `Cannot write extension settings to ${envFilePath} because it is a directory.`,
      );
    }
  }

  await fs.writeFile(envFilePath, envContent);
}

// Characters that force quoting: dotenv reads '#' as a comment start, trims
// whitespace and treats quotes and backslashes specially.
const UNSAFE_UNQUOTED_ENV_VALUE = /[^A-Za-z0-9_\-./:@+,%]/;

// Quotes a value so that dotenv.parse reads back exactly what was written.
// dotenv treats single-quoted and backtick-quoted values literally, so they
// need no escaping. Double quotes are preferred while the value holds no quote
// or backslash, since dotenv expands "\n" and "\r" inside them and unescapes
// nothing else.
function formatEnvValue(key: string, value: string): string {
  if (value.includes('\n') || value.includes('\r')) {
    throw new Error(
      `Invalid environment variable value for "${key}". Values cannot contain newlines.`,
    );
  }
  if (value !== '' && !UNSAFE_UNQUOTED_ENV_VALUE.test(value)) {
    return value;
  }
  if (!value.includes('"') && !value.includes('\\')) {
    return `"${value}"`;
  }
  if (!value.includes("'")) {
    return `'${value}'`;
  }
  if (!value.includes('`')) {
    return `\`${value}\``;
  }
  throw new Error(
    `Invalid environment variable value for "${key}". Values cannot contain single quotes, backticks and double quotes together.`,
  );
}

const ENV_VAR_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function formatEnvContent(settings: Record<string, string>): string {
  let envContent = '';
  for (const [key, value] of Object.entries(settings)) {
    if (!ENV_VAR_NAME_PATTERN.test(key)) {
      throw new Error(
        `Invalid environment variable name: "${key}". Must contain only alphanumeric characters and underscores.`,
      );
    }
    envContent += `${key}=${formatEnvValue(key, value)}\n`;
  }
  return envContent;
}

export async function promptForSetting(
  setting: ExtensionSetting,
): Promise<string | undefined> {
  const response = await prompts({
    type: setting.sensitive ? 'password' : 'text',
    name: 'value',
    message: `${setting.name}\n${setting.description}`,
  });
  return typeof response.value === 'string' ? response.value : undefined;
}

export async function getScopedEnvContents(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  scope: ExtensionSettingScope,
  workspaceDir?: string,
): Promise<Record<string, string>> {
  const { name: extensionName } = extensionConfig;
  const keychain = new KeychainTokenStorage(
    getKeychainStorageName(extensionName, extensionId, scope, workspaceDir),
  );
  const envFilePath = getEnvFilePath(extensionName, scope, workspaceDir);
  let customEnv: Record<string, string> = {};
  if (fsSync.existsSync(envFilePath)) {
    const stat = fsSync.statSync(envFilePath);
    if (!stat.isDirectory()) {
      const envFile = fsSync.readFileSync(envFilePath, 'utf-8');
      customEnv = dotenv.parse(envFile);
    }
  }

  if (extensionConfig.settings) {
    for (const setting of extensionConfig.settings) {
      if (setting.sensitive) {
        const secret = await keychain.getSecret(setting.envVar);
        if (secret) {
          customEnv[setting.envVar] = secret;
        }
      }
    }
  }
  return customEnv;
}

export async function getEnvContents(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  workspaceDir: string,
): Promise<Record<string, string>> {
  if (!extensionConfig.settings || extensionConfig.settings.length === 0) {
    return Promise.resolve({});
  }

  const userSettings = await getScopedEnvContents(
    extensionConfig,
    extensionId,
    ExtensionSettingScope.USER,
  );
  const workspaceSettings = await getScopedEnvContents(
    extensionConfig,
    extensionId,
    ExtensionSettingScope.WORKSPACE,
    workspaceDir,
  );

  return { ...userSettings, ...workspaceSettings };
}

export async function updateSetting(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  settingKey: string,
  requestSetting: (setting: ExtensionSetting) => Promise<string | undefined>,
  scope: ExtensionSettingScope,
  workspaceDir: string,
): Promise<void> {
  const { name: extensionName, settings } = extensionConfig;
  if (!settings || settings.length === 0) {
    debugLogger.log('This extension does not have any settings.');
    return;
  }

  const settingToUpdate = settings.find(
    (s) => s.name === settingKey || s.envVar === settingKey,
  );

  if (!settingToUpdate) {
    debugLogger.log(`Setting ${settingKey} not found.`);
    return;
  }

  const newValue = await requestSetting(settingToUpdate);
  if (newValue === undefined) {
    return;
  }

  const keychain = new KeychainTokenStorage(
    getKeychainStorageName(extensionName, extensionId, scope, workspaceDir),
  );

  if (settingToUpdate.sensitive) {
    if (newValue) {
      await keychain.setSecret(settingToUpdate.envVar, newValue);
    } else {
      try {
        await keychain.deleteSecret(settingToUpdate.envVar);
      } catch {
        // Ignore if secret does not exist
      }
    }
    return;
  }

  if (!ENV_VAR_NAME_PATTERN.test(settingToUpdate.envVar)) {
    throw new Error(
      `Invalid environment variable name: "${settingToUpdate.envVar}". Must contain only alphanumeric characters and underscores.`,
    );
  }

  // For non-sensitive settings, we need to read the existing .env file,
  // update the value, and write it back, preserving any other values.
  const envFilePath = getEnvFilePath(extensionName, scope, workspaceDir);
  let envContent = '';
  if (fsSync.existsSync(envFilePath)) {
    const stat = fsSync.statSync(envFilePath);
    if (stat.isDirectory()) {
      throw new Error(
        `Cannot write extension settings to ${envFilePath} because it is a directory.`,
      );
    }
    envContent = await fs.readFile(envFilePath, 'utf-8');
  }

  // Only the updated setting's line is rewritten, so unrelated variables,
  // comments and quoting already in the file stay exactly as the user wrote
  // them. Sensitive settings are never written to the .env file.
  const sensitiveEnvVars = new Set(
    settings.filter((s) => s.sensitive).map((s) => s.envVar),
  );
  const newEnvContent = upsertEnvVariable(
    envContent,
    settingToUpdate.envVar,
    newValue,
    sensitiveEnvVars,
  );
  await fs.writeFile(envFilePath, newEnvContent);
}

const ENV_LINE_PATTERN = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

function getEnvLineKey(line: string): string | undefined {
  const match = ENV_LINE_PATTERN.exec(line);
  return match ? match[1] : undefined;
}

// Sets `key` to `value` by rewriting only the line that defines it. Every other
// line is preserved verbatim. An empty value removes the key, and lines for
// sensitive settings are dropped since those values live in the keychain.
function upsertEnvVariable(
  envContent: string,
  key: string,
  value: string | undefined,
  sensitiveEnvVars: ReadonlySet<string>,
): string {
  const eol = envContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = envContent.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const result: string[] = [];
  let written = false;
  for (const line of lines) {
    const lineKey = getEnvLineKey(line);
    if (lineKey !== undefined && sensitiveEnvVars.has(lineKey)) {
      continue;
    }
    if (lineKey === key) {
      if (!written && value) {
        result.push(`${key}=${formatEnvValue(key, value)}`);
      }
      written = true;
      continue;
    }
    result.push(line);
  }
  if (!written && value) {
    result.push(`${key}=${formatEnvValue(key, value)}`);
  }

  return result.length === 0 ? '' : `${result.join(eol)}${eol}`;
}

interface settingsChanges {
  promptForSensitive: ExtensionSetting[];
  removeSensitive: ExtensionSetting[];
  promptForEnv: ExtensionSetting[];
  removeEnv: ExtensionSetting[];
}
function getSettingsChanges(
  settings: ExtensionSetting[],
  oldSettings: ExtensionSetting[],
): settingsChanges {
  const isSameSetting = (a: ExtensionSetting, b: ExtensionSetting) =>
    a.envVar === b.envVar && (a.sensitive ?? false) === (b.sensitive ?? false);

  const sensitiveOld = oldSettings.filter((s) => s.sensitive ?? false);
  const sensitiveNew = settings.filter((s) => s.sensitive ?? false);
  const envOld = oldSettings.filter((s) => !(s.sensitive ?? false));
  const envNew = settings.filter((s) => !(s.sensitive ?? false));

  return {
    promptForSensitive: sensitiveNew.filter(
      (s) => !sensitiveOld.some((old) => isSameSetting(s, old)),
    ),
    removeSensitive: sensitiveOld.filter(
      (s) => !sensitiveNew.some((neu) => isSameSetting(s, neu)),
    ),
    promptForEnv: envNew.filter(
      (s) => !envOld.some((old) => isSameSetting(s, old)),
    ),
    removeEnv: envOld.filter(
      (s) => !envNew.some((neu) => isSameSetting(s, neu)),
    ),
  };
}

async function clearSettings(
  envFilePath: string,
  keychain: KeychainTokenStorage,
) {
  if (fsSync.existsSync(envFilePath)) {
    const stat = fsSync.statSync(envFilePath);
    if (!stat.isDirectory()) {
      await fs.writeFile(envFilePath, '');
    }
  }
  if (!(await keychain.isAvailable())) {
    return;
  }
  const secrets = await keychain.listSecrets();
  for (const secret of secrets) {
    await keychain.deleteSecret(secret);
  }
  return;
}

export async function getMissingSettings(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  workspaceDir: string,
): Promise<ExtensionSetting[]> {
  const { settings } = extensionConfig;
  if (!settings || settings.length === 0) {
    return [];
  }

  const existingSettings = await getEnvContents(
    extensionConfig,
    extensionId,
    workspaceDir,
  );
  const missingSettings: ExtensionSetting[] = [];

  for (const setting of settings) {
    if (existingSettings[setting.envVar] === undefined) {
      missingSettings.push(setting);
    }
  }

  return missingSettings;
}
