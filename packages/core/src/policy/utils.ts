/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { SafeRegExp } from './safe-regex.js';

/**
 * Escapes a string for use in a regular expression.
 *
 * Only ASCII whitespace is escaped. Non-ASCII whitespace is an ordinary literal
 * in every regex dialect, and the linear-time engine used for policy patterns
 * rejects a backslash in front of a non-ASCII character.
 */
export function escapeRegex(text: string): string {
  return text.replace(/[-[\]{}()*+?.,\\^$|#"\t\n\v\f\r ]/g, '\\$&');
}

/** Patterns longer than this are rejected without being compiled. */
const MAX_PATTERN_LENGTH = 2048;

/**
 * Patterns that compile to more instructions than this are rejected. Matching
 * cost grows with the compiled size, and repetition counts multiply it. For
 * example, `.{1000}` compiles to about 1,000 instructions and `.{1000}.{1000}`
 * to about 2,000.
 */
export const MAX_PROGRAM_SIZE = 2000;

/**
 * Check for nested quantifiers such as (a+)+, (.*)*, or ([a-z]+)+: a group that
 * contains a quantifier and is itself followed by one.
 *
 * It predates the linear-time engine and is kept so that the set of accepted
 * patterns does not grow. It is evaluated by the linear-time engine as well.
 * `[^\n\r\x{2028}\x{2029}]` spells out what JavaScript's `.` matches.
 */
const NESTED_QUANTIFIER = SafeRegExp.compile(
  String.raw`\([^)]*[*+?{][^\n\r\x{2028}\x{2029}]*\)[*+?{]`,
);

/**
 * Outcome of validating and compiling a pattern that comes from a policy file
 * or a policy update.
 *
 * - `invalid`: the pattern is malformed or uses syntax that RE2 does not
 *   support, such as lookaround or backreferences.
 * - `restricted`: the pattern is longer than the length limit or contains a
 *   nested quantifier.
 * - `too_large`: the pattern compiles to more than `MAX_PROGRAM_SIZE`
 *   instructions.
 */
export type ArgsPatternResult =
  | { ok: true; regex: SafeRegExp }
  | { ok: false; reason: 'invalid'; error: string }
  | { ok: false; reason: 'restricted' }
  | { ok: false; reason: 'too_large'; programSize: number };

/**
 * Validates a pattern and compiles it with the linear-time engine.
 *
 * This is the single entry point for pattern text that the CLI did not build
 * itself. It never constructs a native `RegExp` from the pattern.
 *
 * @param pattern The full pattern to compile.
 * @param authoredPattern The part of the pattern written by the policy author.
 *   The nested-quantifier check runs on this text, so wrappers that the CLI
 *   adds aren't treated as nested quantifiers. Defaults to `pattern`.
 */
export function compileArgsPattern(
  pattern: string,
  authoredPattern: string = pattern,
): ArgsPatternResult {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return { ok: false, reason: 'restricted' };
  }

  let regex: SafeRegExp;
  try {
    regex = SafeRegExp.compile(pattern);
  } catch (e) {
    return {
      ok: false,
      reason: 'invalid',
      error: e instanceof Error ? e.message : String(e),
    };
  }

  if (NESTED_QUANTIFIER.test(authoredPattern)) {
    return { ok: false, reason: 'restricted' };
  }

  if (regex.programSize > MAX_PROGRAM_SIZE) {
    return { ok: false, reason: 'too_large', programSize: regex.programSize };
  }

  return { ok: true, regex };
}

/**
 * Returns true if a pattern compiles with the linear-time engine and passes
 * the length limit, the nested-quantifier check, and the compiled size limit.
 */
export function isSafeRegExp(pattern: string): boolean {
  return compileArgsPattern(pattern).ok;
}

/**
 * The whitespace set of JavaScript's `\s`, written for RE2, whose own `\s` is
 * ASCII-only ([\t\n\f\r ]). Command-prefix patterns were designed for the
 * JavaScript engine and treat any of these characters as the end of the
 * prefix, so the set is spelled out to keep them matching the same commands.
 */
const JS_WHITESPACE = String.raw`\s\x0b\x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`;

/**
 * What may follow a command prefix in a JSON-stringified `command` argument:
 * whitespace, a JSON-escaped tab (`\t`), or the closing quote of the JSON
 * string. A bare backslash is not accepted, because that would let `git\status`
 * match the prefix `git`, and an escaped quote (`\"`) is omitted here because
 * an immediately adjacent quote continues the same shell word (for example,
 * `git"status"`).
 */
export const COMMAND_PREFIX_BOUNDARY = `(?:[${JS_WHITESPACE}"]|\\\\t)`;

/**
 * Boundary used when a command prefix already ends with an unescaped ASCII
 * space or tab (for example, `echo `), allowing a quoted next argument such as
 * `echo "foo"` to match.
 */
const COMMAND_PREFIX_TRAILING_BLANK_BOUNDARY = `(?:[${JS_WHITESPACE}"]|\\\\t|\\\\")`;

function endsWithUnescapedAsciiBlank(prefix: string): boolean {
  if (prefix.length === 0) {
    return false;
  }
  const last = prefix[prefix.length - 1];
  if (last !== ' ' && last !== '\t') {
    return false;
  }
  let backslashes = 0;
  for (let i = prefix.length - 2; i >= 0 && prefix[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  if (backslashes % 2 === 1) {
    return false;
  }
  let backticks = 0;
  for (let i = prefix.length - 2; i >= 0 && prefix[i] === '`'; i -= 1) {
    backticks += 1;
  }
  return backticks % 2 === 0;
}

/**
 * Builds a list of args patterns for policy matching.
 *
 * This function handles the transformation of command prefixes and regexes into
 * the internal argsPattern representation used by the PolicyEngine.
 *
 * @param argsPattern An optional raw regex string for arguments.
 * @param commandPrefix An optional command prefix (or list of prefixes) to allow.
 * @param commandRegex An optional command regex string to allow.
 * @returns An array of string patterns (or undefined) for the PolicyEngine.
 */
export function buildArgsPatterns(
  argsPattern?: string,
  commandPrefix?: string | string[],
  commandRegex?: string,
): Array<string | undefined> {
  if (commandPrefix) {
    const prefixes = Array.isArray(commandPrefix)
      ? commandPrefix
      : [commandPrefix];

    return prefixes.map((prefix) => {
      // JSON.stringify safely encodes the prefix in quotes.
      // We remove ONLY the trailing quote to match it as an open prefix string.
      const encodedPrefix = JSON.stringify(prefix);
      const openQuotePrefix = encodedPrefix.substring(
        0,
        encodedPrefix.length - 1,
      );

      // Escape the exact JSON literal segment we expect to see
      const matchSegment = escapeRegex(`"command":${openQuotePrefix}`);

      // Require a token boundary after the prefix. Only allow a JSON-escaped
      // quote (\") when the prefix already ends with an unescaped ASCII blank.
      // Anchor the pattern to the top-level marker that stableStringify()
      // adds, so only the top-level `command` argument can match.
      const boundary = endsWithUnescapedAsciiBlank(prefix)
        ? COMMAND_PREFIX_TRAILING_BLANK_BOUNDARY
        : COMMAND_PREFIX_BOUNDARY;
      return `\\x00${matchSegment}${boundary}`;
    });
  }

  if (commandRegex) {
    // Same anchor as above. The group keeps a top-level alternation in the
    // regex within the `command` value.
    return [`\\x00"command":"(?:${commandRegex})`];
  }

  return [argsPattern];
}

/**
 * Builds a regex pattern to match a specific parameter and value in tool arguments.
 * This is used to narrow tool approvals to specific parameters.
 *
 * @param paramName The name of the parameter.
 * @param value The value to match.
 * @returns A regex string that matches "<paramName>":<value> in a JSON string.
 */
export function buildParamArgsPattern(
  paramName: string,
  value: unknown,
): string {
  const encodedValue = JSON.stringify(value);
  // We wrap the JSON string in escapeRegex and prepend/append \\0 to explicitly
  // match top-level JSON properties generated by stableStringify, preventing
  // argument injection bypass attacks.
  return `\\\\0${escapeRegex(`"${paramName}":${encodedValue}`)}\\\\0`;
}

/**
 * Builds a regex pattern to match a specific file path in tool arguments.
 * This is used to narrow tool approvals for edit tools to specific files.
 *
 * @param filePath The relative path to the file.
 * @returns A regex string that matches "file_path":"<path>" in a JSON string.
 */
export function buildFilePathArgsPattern(filePath: string): string {
  return buildParamArgsPattern('file_path', filePath);
}

/**
 * Builds a regex pattern to match a specific directory path in tool arguments.
 * This is used to narrow tool approvals for list_directory tool.
 *
 * @param dirPath The path to the directory.
 * @returns A regex string that matches "dir_path":"<path>" in a JSON string.
 */
export function buildDirPathArgsPattern(dirPath: string): string {
  return buildParamArgsPattern('dir_path', dirPath);
}

/**
 * Builds a regex pattern to match a specific "pattern" in tool arguments.
 * This is used to narrow tool approvals for search tools like glob/grep to specific patterns.
 *
 * @param pattern The pattern to match.
 * @returns A regex string that matches "pattern":"<pattern>" in a JSON string.
 */
export function buildPatternArgsPattern(pattern: string): string {
  return buildParamArgsPattern('pattern', pattern);
}
