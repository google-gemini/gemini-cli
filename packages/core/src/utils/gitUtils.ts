/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnAsync } from './shell-utils.js';

export interface SafeGitEnvOptions {
  /**
   * Whether to preserve and harden user-configured `GIT_SSH_COMMAND` / `GIT_SSH`
   * from `baseEnv`. Local-only internal git operations should pass `false`.
   */
  allowRemoteSsh?: boolean;
}

function getEnvValueCaseInsensitive(
  env: Record<string, string | undefined>,
  targetKey: string,
): string | undefined {
  if (Object.hasOwn(env, targetKey)) {
    return env[targetKey];
  }
  const upperTarget = targetKey.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upperTarget) {
      return value;
    }
  }
  return undefined;
}

export function getSafeGitEnv(
  baseEnv: Record<string, string | undefined> = process.env,
  options: SafeGitEnvOptions = {},
): Record<string, string | undefined> {
  const devNullPath = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const allowRemoteSsh = options.allowRemoteSsh ?? true;

  // Allowlist approach for GIT_* variables: strip all GIT_* variables (and
  // SSH_ASKPASS) from baseEnv so execution-affecting, protocol-relaxing, or
  // config-injecting variables (e.g., GIT_EXEC_PATH, GIT_PROXY_COMMAND,
  // GIT_ALLOW_PROTOCOL, GIT_TEMPLATE_DIR, GIT_CONFIG_*) cannot leak through.
  // Only explicitly validated variables are restored below.
  const cleanedEnv: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    const upperKey = key.toUpperCase();
    if (!upperKey.startsWith('GIT_') && upperKey !== 'SSH_ASKPASS') {
      cleanedEnv[key] = value;
    }
  }

  let baseSshCommand = allowRemoteSsh
    ? getEnvValueCaseInsensitive(baseEnv, 'GIT_SSH_COMMAND')
    : undefined;
  if (allowRemoteSsh && !baseSshCommand) {
    const gitSsh = getEnvValueCaseInsensitive(baseEnv, 'GIT_SSH');
    if (gitSsh) {
      baseSshCommand =
        gitSsh.includes(' ') &&
        !gitSsh.startsWith('"') &&
        !gitSsh.startsWith("'")
          ? '"' + gitSsh + '"'
          : gitSsh;
    }
  }
  if (!baseSshCommand) {
    baseSshCommand = 'ssh';
  }

  const execMatch = baseSshCommand.match(/^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const executable = execMatch
    ? execMatch[1] || execMatch[2] || execMatch[3] || ''
    : '';
  const execName = executable.split(/[/\\]/).pop() || '';
  const isPlink = /^(?:tortoise(?:git)?)?plink(?:\.exe)?$/i.test(execName);
  const batchFlag = isPlink ? '-batch' : '-o BatchMode=yes';
  const hasBatchFlag = isPlink
    ? /(?:^|\s)-batch(?:\s|$)/.test(baseSshCommand)
    : /\bbatchmode\s*=\s*yes\b/i.test(baseSshCommand) &&
      !/\bbatchmode\s*=\s*no\b/i.test(baseSshCommand);

  let gitSshCommand = baseSshCommand;
  if (!hasBatchFlag && execMatch) {
    const execLength = execMatch[0].length;
    gitSshCommand =
      baseSshCommand.slice(0, execLength) +
      ' ' +
      batchFlag +
      baseSshCommand.slice(execLength);
  }

  const gitConfigGlobal = getEnvValueCaseInsensitive(
    baseEnv,
    'GIT_CONFIG_GLOBAL',
  );

  return {
    ...cleanedEnv,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GIT_SSH_COMMAND: gitSshCommand,
    GH_PROMPT_DISABLED: '1',
    GCM_INTERACTIVE: 'never',
    ...(gitConfigGlobal ? { GIT_CONFIG_GLOBAL: gitConfigGlobal } : {}),
    GIT_CONFIG_SYSTEM: devNullPath,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '7',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'core.fsmonitor',
    GIT_CONFIG_VALUE_1: '',
    GIT_CONFIG_KEY_2: 'core.hooksPath',
    GIT_CONFIG_VALUE_2: '',
    GIT_CONFIG_KEY_3: 'core.sshCommand',
    GIT_CONFIG_VALUE_3: '',
    GIT_CONFIG_KEY_4: 'core.pager',
    GIT_CONFIG_VALUE_4: 'cat',
    GIT_CONFIG_KEY_5: 'core.editor',
    GIT_CONFIG_VALUE_5: '',
    GIT_CONFIG_KEY_6: 'sequence.editor',
    GIT_CONFIG_VALUE_6: '',
  };
}

/**
 * Gets the absolute path to the git directory (.git) for the given working directory.
 * This handles standard git repositories, subdirectories, and worktrees.
 */
export async function getAbsoluteGitDir(cwd: string): Promise<string> {
  const result = await spawnAsync('git', ['rev-parse', '--absolute-git-dir'], {
    cwd,
    env: getSafeGitEnv(process.env, { allowRemoteSsh: false }),
  });
  return result.stdout.trim();
}

/**
 * Checks if a directory is within a git repository
 * @param directory The directory to check
 * @returns true if the directory is in a git repository, false otherwise
 */
export function isGitRepository(directory: string): boolean {
  try {
    let currentDir = path.resolve(directory);

    while (true) {
      const gitDir = path.join(currentDir, '.git');

      // Check if .git exists (either as directory or file for worktrees)
      if (fs.existsSync(gitDir)) {
        return true;
      }

      const parentDir = path.dirname(currentDir);

      // If we've reached the root directory, stop searching
      if (parentDir === currentDir) {
        break;
      }

      currentDir = parentDir;
    }

    return false;
  } catch {
    // If any filesystem error occurs, assume not a git repo
    return false;
  }
}

/**
 * Finds the root directory of a git repository
 * @param directory Starting directory to search from
 * @returns The git repository root path, or null if not in a git repository
 */
export function findGitRoot(directory: string): string | null {
  try {
    let currentDir = path.resolve(directory);

    while (true) {
      const gitDir = path.join(currentDir, '.git');

      if (fs.existsSync(gitDir)) {
        return currentDir;
      }

      const parentDir = path.dirname(currentDir);

      if (parentDir === currentDir) {
        break;
      }

      currentDir = parentDir;
    }

    return null;
  } catch {
    return null;
  }
}
