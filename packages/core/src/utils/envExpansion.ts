/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

const POSIX_ENV_VAR_REGEX =
  /\\\$|\$\{([A-Za-z_]\w*)(?:(:-|-)([^}]*))?\}|\$([A-Za-z_]\w*)/g;

const WINDOWS_AND_POSIX_ENV_VAR_REGEX =
  /\\\$|\$\{([A-Za-z_]\w*)(?:(:-|-)([^}]*))?\}|\$([A-Za-z_]\w*)|%(\w+)%/g;

/**
 * Expands environment variables in a string in a single pass using the provided
 * environment record so substituted values containing `$` are never rescanned.
 *
 * Supports POSIX/Bash syntax (`$VAR`, `${VAR}`, `${VAR:-default}`,
 * `${VAR-default}`, and escaped `\$`), plus `%VAR%` on Windows.
 *
 * @param str - The string containing environment variable placeholders.
 * @param env - A record of environment variable names and their values.
 * @returns The string with environment variables expanded. Missing variables resolve to an empty string.
 */
export function expandEnvVars(
  str: string,
  env: Record<string, string | undefined>,
): string {
  if (!str) return str;

  const pattern =
    process.platform === 'win32'
      ? WINDOWS_AND_POSIX_ENV_VAR_REGEX
      : POSIX_ENV_VAR_REGEX;

  return str.replace(
    pattern,
    (
      match: string,
      bracedName: string | undefined,
      operator: string | undefined,
      defaultValue: string | undefined,
      bareName: string | undefined,
      windowsName: string | undefined,
    ) => {
      if (match === '\\$') {
        return '$';
      }
      if (bracedName !== undefined) {
        const value = env[bracedName];
        if (operator === ':-') {
          return value !== undefined && value !== ''
            ? value
            : (defaultValue ?? '');
        }
        if (operator === '-') {
          return value !== undefined ? value : (defaultValue ?? '');
        }
        return value ?? '';
      }
      if (bareName !== undefined) {
        return env[bareName] ?? '';
      }
      if (windowsName !== undefined) {
        return env[windowsName] ?? '';
      }
      return match;
    },
  );
}
