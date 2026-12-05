/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

const BRACED_VAR_PREFIX_REGEX = /^([A-Za-z_]\w*)(?:(:\+|\+|:-|-)(.*))?$/s;
const BARE_VAR_REGEX = /^[A-Za-z_]\w*/;
const WINDOWS_VAR_REGEX = /^%(\w+)%/;

function findClosingBrace(str: string, openBraceIndex: number): number {
  let depth = 1;
  for (let i = openBraceIndex + 1; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) {
      i++;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Expands environment variables in a string in a single pass using the provided
 * environment record so substituted values containing `$` are never rescanned.
 *
 * Supports POSIX/Bash syntax (`$VAR`, `${VAR}`, `${VAR:-default}`,
 * `${VAR-default}`, `${VAR:+alt}`, `${VAR+alt}`, nested config-authored
 * defaults/alternatives, and escaped `\$`), plus `%VAR%` on Windows.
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

  const isWindows = process.platform === 'win32';
  let result = '';
  let i = 0;

  while (i < str.length) {
    if (str[i] === '\\' && str[i + 1] === '$') {
      result += '$';
      i += 2;
      continue;
    }

    if (str[i] === '$') {
      if (str[i + 1] === '{') {
        const closeIndex = findClosingBrace(str, i + 1);
        if (closeIndex !== -1) {
          const inner = str.slice(i + 2, closeIndex);
          const match = BRACED_VAR_PREFIX_REGEX.exec(inner);
          if (match) {
            const [, varName, operator, word] = match;
            const value = env[varName];
            if (operator === ':-') {
              result +=
                value !== undefined && value !== ''
                  ? value
                  : expandEnvVars(word ?? '', env);
            } else if (operator === '-') {
              result +=
                value !== undefined ? value : expandEnvVars(word ?? '', env);
            } else if (operator === ':+') {
              result +=
                value !== undefined && value !== ''
                  ? expandEnvVars(word ?? '', env)
                  : '';
            } else if (operator === '+') {
              result +=
                value !== undefined ? expandEnvVars(word ?? '', env) : '';
            } else {
              result += value ?? '';
            }
            i = closeIndex + 1;
            continue;
          }
        }
      } else {
        const bareMatch = BARE_VAR_REGEX.exec(str.slice(i + 1));
        if (bareMatch) {
          result += env[bareMatch[0]] ?? '';
          i += 1 + bareMatch[0].length;
          continue;
        }
      }
    }

    if (isWindows && str[i] === '%') {
      const winMatch = WINDOWS_VAR_REGEX.exec(str.slice(i));
      if (winMatch) {
        result += env[winMatch[1]] ?? '';
        i += winMatch[0].length;
        continue;
      }
    }

    result += str[i];
    i++;
  }

  return result;
}
