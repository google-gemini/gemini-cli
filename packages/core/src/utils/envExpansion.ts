/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

const UNBRACED_VAR_PATTERN = /[A-Za-z_][A-Za-z0-9_]*/y;
const BRACED_HEADER_PATTERN = /([A-Za-z_][A-Za-z0-9_]*)(:-|:\+|-|\+)?/y;
const WINDOWS_VAR_PATTERN = /%(\w+)%/y;

function getEnvValue(
  env: Record<string, string | undefined>,
  name: string,
): string | undefined {
  return Object.hasOwn(env, name) ? env[name] : undefined;
}

function buildClosingBraceMap(str: string): Map<number, number> {
  const closingBraces = new Map<number, number>();
  const openStack: number[] = [];

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && str[i + 1] === '$') {
      i++;
      continue;
    }
    if (ch === '{') {
      openStack.push(i);
    } else if (ch === '}') {
      const openIndex = openStack.pop();
      if (
        openIndex !== undefined &&
        openIndex > 0 &&
        str[openIndex - 1] === '$'
      ) {
        closingBraces.set(openIndex, i);
      }
    }
  }

  return closingBraces;
}

function expandString(
  str: string,
  env: Record<string, string | undefined>,
  isWindows: boolean,
): string {
  if (!str) return str;

  const closingBraces =
    str.includes('${') && str.includes('}') ? buildClosingBraceMap(str) : null;

  let result = '';
  const pendingRanges: Array<[number, number]> = [[0, str.length]];

  while (pendingRanges.length > 0) {
    const range = pendingRanges.pop();
    if (!range) break;
    let [i, end] = range;

    while (i < end) {
      const ch = str[i];

      if (ch === '\\' && i + 1 < end && str[i + 1] === '$') {
        result += '$';
        i += 2;
        continue;
      }

      if (ch === '$') {
        if (i + 1 < end && str[i + 1] === '{') {
          const closeIndex = closingBraces?.get(i + 1);
          if (closeIndex !== undefined && closeIndex < end) {
            BRACED_HEADER_PATTERN.lastIndex = i + 2;
            const match = BRACED_HEADER_PATTERN.exec(str);
            if (match) {
              const name = match[1];
              const operator = match[2];
              const wordStart = i + 2 + match[0].length;
              const isValid =
                operator !== undefined
                  ? wordStart <= closeIndex
                  : wordStart === closeIndex;

              if (isValid) {
                const value = getEnvValue(env, name);
                const nextIndex = closeIndex + 1;

                if (!operator) {
                  result += value ?? '';
                  i = nextIndex;
                  continue;
                }

                const hasValue =
                  operator === ':-' || operator === ':+'
                    ? value !== undefined && value !== ''
                    : value !== undefined;
                const isDefaultOp = operator === ':-' || operator === '-';
                const shouldExpandWord = isDefaultOp ? !hasValue : hasValue;

                if (!shouldExpandWord) {
                  if (isDefaultOp) {
                    result += value ?? '';
                  }
                  i = nextIndex;
                  continue;
                }

                if (wordStart < closeIndex) {
                  if (nextIndex < end) {
                    pendingRanges.push([nextIndex, end]);
                  }
                  i = wordStart;
                  end = closeIndex;
                } else {
                  i = nextIndex;
                }
                continue;
              }
            }
          }
          result += '$';
          i++;
          continue;
        }

        if (i + 1 < end) {
          UNBRACED_VAR_PATTERN.lastIndex = i + 1;
          const match = UNBRACED_VAR_PATTERN.exec(str);
          if (match && i + 1 + match[0].length <= end) {
            const name = match[0];
            result += getEnvValue(env, name) ?? '';
            i += 1 + name.length;
            continue;
          }
        }

        result += '$';
        i++;
        continue;
      }

      if (isWindows && ch === '%') {
        WINDOWS_VAR_PATTERN.lastIndex = i;
        const match = WINDOWS_VAR_PATTERN.exec(str);
        if (match && i + match[0].length <= end) {
          const name = match[1];
          const matchLength = match[0].length;
          result += getEnvValue(env, name) ?? '';
          i += matchLength;
          continue;
        }
      }

      result += ch;
      i++;
    }
  }

  return result;
}

/**
 * Expands environment variables in a string using the provided environment record
 * in a single pass so substituted values are never rescanned.
 *
 * Supports POSIX/Bash syntax (`$VAR`, `${VAR}`, `${VAR:-default}`, `${VAR-default}`,
 * `${VAR:+alt}`, `${VAR+alt}`, and escaped `\$`) on all platforms, plus Windows
 * `%VAR%` syntax when running on Windows.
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
  return expandString(str, env, process.platform === 'win32');
}
