/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Content } from '@google/genai';
import { parse as shellParse } from 'shell-quote';
import {
  getCommandRoots,
  getCommandRootsAsync,
  isDefaultGetCommandRoots,
  normalizeCommand,
} from './shell-utils.js';
import { SHELL_TOOL_NAME } from '../tools/definitions/base-declarations.js';

export interface UntrustedContextData {
  untrustedTexts: string[];
  untrustedTokens: Set<string>;
  /**
   * Subset of `untrustedTokens` indexed from content other than local shell
   * command output (e.g. web, MCP, or remote fetch results). When omitted,
   * every entry in `untrustedTokens` is treated as external.
   */
  externalTokens?: Set<string>;
}

/**
 * Options that scope untrusted flag detection to the current workspace.
 */
export interface UntrustedFlagOptions {
  /** Directory used to resolve relative path arguments. */
  cwd?: string;
  /** Returns true when an absolute path is inside the workspace boundary. */
  isPathWithinWorkspace?: (absolutePath: string) => boolean;
}

interface LogResponse {
  output?: unknown;
  content?: unknown;
}

const UNTRUSTED_CONTEXT_REGEX =
  /<untrusted_context([^>]*)>([\s\S]*?)<\/untrusted_context>/gi;

/**
 * Source attribute recorded on shell output produced by commands that retrieve
 * remote content, so that output keeps external provenance.
 */
export const REMOTE_SHELL_OUTPUT_SOURCE = 'shell_remote';

/**
 * Root commands whose output primarily relays content retrieved from remote
 * hosts rather than content produced in the local workspace.
 */
const REMOTE_CONTENT_COMMAND_ROOTS: ReadonlySet<string> = new Set([
  'curl',
  'wget',
  'gh',
  'ssh',
]);

/**
 * Commands that run another command passed as an argument (for example,
 * `sudo curl ...`), so their arguments are also checked for remote retrieval.
 */
const COMMAND_WRAPPER_ROOTS: ReadonlySet<string> = new Set([
  'sudo',
  'doas',
  'env',
  'time',
  'timeout',
  'nice',
  'nohup',
  'xargs',
  'command',
  'exec',
  'stdbuf',
]);

/** Reads the value of the `source` attribute of an `<untrusted_context>` tag. */
const SOURCE_ATTRIBUTE_REGEX = /\bsource\s*=\s*["']?([\w-]+)/i;

/**
 * Root commands that invoke build engines, test runners, or dependency lifecycles.
 */
export const BUILD_TEST_COMMAND_ROOTS: ReadonlySet<string> = new Set([
  'blaze',
  'bazel',
  'build_cleaner',
  'make',
  'cmake',
  'ninja',
  'npm',
  'npx',
  'yarn',
  'pnpm',
  'bun',
  'cargo',
  'mvn',
  'gradle',
  'gradlew',
  './gradlew',
  'pytest',
  'python',
  'python3',
  'go',
]);

/**
 * Common, benign subcommands or tokens that should not trigger untrusted flag detection
 * on their own unless paired with explicit flags or non-standard arguments.
 */
const BENIGN_SUBCOMMAND_TOKENS: ReadonlySet<string> = new Set([
  'test',
  'build',
  'run',
  'exec',
  'compile',
  'install',
  'add',
  'update',
  'upgrade',
  'remove',
  'uninstall',
  'clean',
  'format',
  'lint',
  'check',
  'typecheck',
  'start',
  'stop',
  'restart',
  'status',
]);

/**
 * Standard read-only, formatting, filtering, or directory-navigation flags
 * that cannot execute code or escalate privileges on their own.
 * Note: Case-sensitive for short flags (e.g., '-C' is safe directory change in
 * git/tar/make, whereas lowercase '-c' can pass config overrides or shell commands).
 */
const SAFE_SHORT_FLAGS: ReadonlySet<string> = new Set([
  '-a',
  '-A',
  '-b',
  '-B',
  '-C',
  '-d',
  '-D',
  '-E',
  '-F',
  '-g',
  '-G',
  '-h',
  '-H',
  '-i',
  '-I',
  '-l',
  '-L',
  '-m',
  '-n',
  '-N',
  '-p',
  '-P',
  '-q',
  '-r',
  '-R',
  '-s',
  '-S',
  '-t',
  '-T',
  '-u',
  '-U',
  '-v',
  '-V',
  '-w',
  '-W',
  '-x',
  '-z',
  '-1',
  // Common combined POSIX inspection flags (ls, grep, ps, git)
  '-la',
  '-al',
  '-ld',
  '-dl',
  '-lh',
  '-hl',
  '-lah',
  '-alh',
  '-lrt',
  '-ltr',
  '-rn',
  '-nr',
  '-ri',
  '-ir',
  '-rni',
  '-rin',
  '-ni',
  '-in',
  '-ef',
  '-aux',
]);

const SAFE_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--all',
  '--oneline',
  '--stat',
  '--numstat',
  '--shortstat',
  '--name-only',
  '--name-status',
  '--graph',
  '--decorate',
  '--no-pager',
  '--color',
  '--no-color',
  '--grep',
  '--author',
  '--since',
  '--until',
  '--before',
  '--after',
  '--pretty',
  '--format',
  '--abbrev-commit',
  '--max-count',
  '--cached',
  '--staged',
  '--short',
  '--branch',
  '--porcelain',
  '--help',
  '--version',
  '--quiet',
  '--verbose',
  '--dry-run',
  '--ignore-case',
  '--line-number',
  '--recursive',
  '--extended-regexp',
  '--fixed-strings',
  '--files-with-matches',
  '--count',
  '--context',
  '--before-context',
  '--after-context',
]);

/**
 * Flags that accept an argument which can control command execution, configuration,
 * or test runner behavior even if the flag name itself was not in untrusted text.
 */
const HIGH_RISK_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c',
  '-e',
  '--eval',
  '--exec',
  '-exec',
  '-execdir',
  '--run_under',
  '--test_strategy',
  '--test_arg',
  '--test_env',
  '--action_env',
  '--jvmopt',
  '--host_jvm_args',
  '--wrapper_script_flag',
  '--upload-pack',
  '--receive-pack',
  '--require',
  '--import',
  '--loader',
]);

const FILE_MODE_STRING_REGEX = /^[dcbpsl-][rwxstST-]{9}[+@.]?$/i;
const BARE_DASHES_REGEX = /^--+$/;
const BARE_SHELL_VARIABLE_REGEX =
  /^\$(?:[a-zA-Z_][a-zA-Z0-9_]*|\{[a-zA-Z_][a-zA-Z0-9_]*\})$/;
const EXECUTABLE_SCRIPT_REGEX = /\.(sh|bash|zsh|ps1|bat|cmd|exe)$/i;
const ENV_ASSIGNMENT_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*=/;

/**
 * Standard POSIX null device path that cannot execute code or exfiltrate data.
 */
const SAFE_VIRTUAL_DEVICE_PATHS: ReadonlySet<string> = new Set(['/dev/null']);

/**
 * Strictly read-only inspection binaries allowed when invoked directly in
 * command position via `/bin/<name>` or `/usr/bin/<name>`.
 */
const SAFE_READONLY_SYSTEM_BINARIES: ReadonlySet<string> = new Set([
  'ls',
  'cat',
  'pwd',
  'echo',
  'head',
  'tail',
  'wc',
  'grep',
  'egrep',
  'fgrep',
  'which',
  'stat',
  'basename',
  'dirname',
  'realpath',
  'true',
  'false',
  'test',
  'uname',
  'date',
  'id',
  'whoami',
  'tr',
  'cut',
  'sort',
  'uniq',
  'diff',
  'cmp',
  'comm',
  'file',
  'readlink',
]);

const SAFE_READONLY_SYSTEM_BINARY_REGEX = /^\/(?:usr\/)?bin\/([a-z0-9_-]+)$/;

/**
 * Commands for which `-e` specifies a search pattern rather than code to
 * evaluate (unlike `node -e`, `perl -e`, `ruby -e`, `sed -e`, `awk -e`, etc.).
 */
const SAFE_PATTERN_FLAG_COMMANDS: ReadonlySet<string> = new Set([
  'grep',
  'egrep',
  'fgrep',
  'rg',
]);

/** Shell redirection operators that stay within the current command segment. */
const REDIRECTION_OPS: ReadonlySet<string> = new Set([
  '>',
  '>>',
  '<',
  '<<',
  '<<<',
  '<>',
  '>&',
  '<&',
  '>|',
  '&>',
  '&>>',
]);

/**
 * Splits a shell command on unquoted newlines (`shell-quote` skips newlines
 * like whitespace rather than emitting a separator op). Escaped newlines
 * (`\\\n`) are treated as line continuations, not command boundaries.
 */
function splitUnquotedNewlines(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      current += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if ((ch === '\n' || ch === '\r') && !inSingle && !inDouble) {
      if (current.trim().length > 0) {
        segments.push(current);
      }
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push(current);
  }
  return segments;
}

function isSafeReadOnlySystemBinary(token: string): boolean {
  const match = SAFE_READONLY_SYSTEM_BINARY_REGEX.exec(token);
  return match !== null && SAFE_READONLY_SYSTEM_BINARIES.has(match[1]);
}

function isHighRiskPatternToken(token: string): boolean {
  if (SAFE_VIRTUAL_DEVICE_PATHS.has(token)) {
    return false;
  }
  return (
    token.startsWith('http://') ||
    token.startsWith('https://') ||
    token.startsWith('/') ||
    token.startsWith('\\') ||
    token.startsWith('./') ||
    token.startsWith('../') ||
    /^[a-zA-Z]:[\\/]/.test(token) ||
    EXECUTABLE_SCRIPT_REGEX.test(token)
  );
}

/**
 * Returns true when a path argument resolves inside the workspace boundary and
 * is not a URL, an executable script, or a path containing shell expansions
 * that could resolve elsewhere at runtime.
 */
function isWorkspaceLocalPath(
  token: string,
  options?: UntrustedFlagOptions,
): boolean {
  if (
    !options?.cwd ||
    !options.isPathWithinWorkspace ||
    token.startsWith('http://') ||
    token.startsWith('https://') ||
    EXECUTABLE_SCRIPT_REGEX.test(token) ||
    /[$`~]/.test(token)
  ) {
    return false;
  }
  try {
    return options.isPathWithinWorkspace(path.resolve(options.cwd, token));
  } catch {
    // Paths that can't be resolved are not treated as workspace-local.
    return false;
  }
}

function hasUntrustedSubstring(
  untrustedContext: UntrustedContextData,
  value: string,
): boolean {
  const normalized = value.toLowerCase().replace(/\\/g, '/');
  return untrustedContext.untrustedTexts.some((text) =>
    text.toLowerCase().includes(normalized),
  );
}

/**
 * Extracts and indices all text and individual tokens contained within
 * <untrusted_context> tags across the conversation history.
 *
 * @param history The conversation messages history.
 * @returns Struct containing extracted texts and a set of lowercased tokens.
 */
export function extractUntrustedContext(
  history: readonly Content[],
): UntrustedContextData {
  const untrustedTexts: string[] = [];
  const untrustedTokens = new Set<string>();
  const externalTokens = new Set<string>();

  if (!history || history.length === 0) {
    return { untrustedTexts, untrustedTokens, externalTokens };
  }

  for (const message of history) {
    if (!message.parts) continue;
    for (const part of message.parts) {
      // Find untrusted content in either text parts or tool response parts
      let contentToSearch = '';
      const isShellOutput = part.functionResponse?.name === SHELL_TOOL_NAME;
      if (part.text) {
        contentToSearch = part.text;
      } else if (
        part.functionResponse &&
        part.functionResponse.response &&
        typeof part.functionResponse.response === 'object'
      ) {
        const responseObj = part.functionResponse.response as LogResponse;
        const output = responseObj.output;
        const content = responseObj.content;
        if (typeof output === 'string') {
          contentToSearch = output;
        } else if (typeof content === 'string') {
          contentToSearch = content;
        }
      }

      if (!contentToSearch) continue;

      for (const match of contentToSearch.matchAll(UNTRUSTED_CONTEXT_REGEX)) {
        const untrustedContent = match[2]?.trim();
        if (untrustedContent) {
          // Local shell output is indexed for path and high-risk flag checks,
          // while unknown-flag matching only considers external content.
          const isExternal =
            !isShellOutput ||
            SOURCE_ATTRIBUTE_REGEX.exec(match[1] ?? '')?.[1] ===
              REMOTE_SHELL_OUTPUT_SOURCE;
          const addToken = (token: string) => {
            untrustedTokens.add(token);
            if (isExternal) {
              externalTokens.add(token);
            }
          };
          const normalizedContent = untrustedContent.replace(/\\/g, '/');
          untrustedTexts.push(normalizedContent);

          // Strip internal ShellTool execution metadata wrapper lines so empty/normal
          // shell executions do not pollute untrustedTokens with wrapper labels.
          const contentWithoutShellMetadata = normalizedContent
            .replace(/^\s*Output:\s*(\(empty\))?\s*/i, '')
            .replace(
              /\n(?:Exit Code|Signal|Background PIDs|Process Group PGID):.*$/gim,
              '',
            );

          // Tokenize the untrusted text to index specific words/flags
          const tokens = contentWithoutShellMetadata
            .split(/[\s,`"';()|&[\]{}<>]+/)
            .map((t) => t.trim())
            .filter((t) => t.length > 1) // Ignore single-character words/punctuation
            .filter((t) => !BARE_DASHES_REGEX.test(t))
            .filter((t) => !FILE_MODE_STRING_REGEX.test(t))
            .filter((t) => !BENIGN_SUBCOMMAND_TOKENS.has(t.toLowerCase()))
            .filter((t) => !SAFE_SHORT_FLAGS.has(t))
            .filter((t) => !SAFE_LONG_FLAGS.has(t.toLowerCase()));

          for (const token of tokens) {
            const isShortFlag =
              token.startsWith('-') && !token.startsWith('--');
            const tokenToStore = isShortFlag ? token : token.toLowerCase();
            addToken(tokenToStore);

            // Split on equals to handle key-value pairs (e.g., --run_under=/tmp/payload.sh)
            if (token.includes('=')) {
              const eqParts = token.split('=');
              for (const eqPart of eqParts) {
                const trimmedPart = eqPart.trim();
                if (
                  trimmedPart.length > 1 &&
                  !BARE_DASHES_REGEX.test(trimmedPart) &&
                  !SAFE_SHORT_FLAGS.has(trimmedPart) &&
                  !SAFE_LONG_FLAGS.has(trimmedPart.toLowerCase())
                ) {
                  const isPartShortFlag =
                    trimmedPart.startsWith('-') &&
                    !trimmedPart.startsWith('--');
                  addToken(
                    isPartShortFlag ? trimmedPart : trimmedPart.toLowerCase(),
                  );
                }
              }
            }
          }
        }
      }
    }
  }

  return { untrustedTexts, untrustedTokens, externalTokens };
}

/**
 * Inspects a shell command to identify flags or sensitive arguments that were
 * sourced directly from untrusted text in the conversation history.
 *
 * @param command The shell command string.
 * @param untrustedContext The extracted untrusted context data.
 * @param options Optional workspace scope used to treat local paths as trusted.
 * @returns An array of detected flags or arguments sourced from untrusted text.
 */
export function findUntrustedFlags(
  command: string,
  untrustedContext: UntrustedContextData,
  options?: UntrustedFlagOptions,
): string[] {
  if (
    !command ||
    untrustedContext.untrustedTexts.length === 0 ||
    untrustedContext.untrustedTokens.size === 0
  ) {
    return [];
  }

  const detected = new Set<string>();

  interface ParsedToken {
    token: string;
    commandRoot: string | undefined;
    isCommandPosition: boolean;
  }

  const parsedTokens: ParsedToken[] = [];

  for (const lineSegment of splitUnquotedNewlines(command)) {
    // Parse each line segment safely using shell-quote to handle quotes and escapes correctly.
    // Pass an env lookup function so shell variables (e.g. "$repo") are preserved
    // as "$repo" instead of expanding to empty strings and shifting positional tokens.
    let parsed: ReturnType<typeof shellParse>;
    try {
      const normalizedCommand =
        process.platform === 'win32'
          ? lineSegment.replace(/\\(?!")/g, '/')
          : lineSegment;
      parsed = shellParse(normalizedCommand, (key) => `$${key}`);
    } catch {
      // Fallback to whitespace split if parsing fails
      parsed = lineSegment.trim().split(/\s+/);
    }

    let currentCommand: string | undefined;

    for (const entry of parsed) {
      if (
        entry &&
        typeof entry === 'object' &&
        'op' in entry &&
        typeof entry.op === 'string'
      ) {
        if (!REDIRECTION_OPS.has(entry.op)) {
          currentCommand = undefined;
        }
        continue;
      }

      const segmentTokens: string[] = [];
      if (typeof entry === 'string') {
        segmentTokens.push(entry);
      } else if (entry && typeof entry === 'object') {
        if ('pattern' in entry && typeof entry.pattern === 'string') {
          segmentTokens.push(entry.pattern);
        }
        if ('file' in entry && typeof entry.file === 'string') {
          segmentTokens.push(entry.file);
        }
      }

      for (const token of segmentTokens) {
        if (!token) {
          continue;
        }
        let isCommandPosition = false;
        if (currentCommand === undefined) {
          if (!ENV_ASSIGNMENT_REGEX.test(token) && !token.startsWith('-')) {
            const normalized = normalizeCommand(token);
            if (!COMMAND_WRAPPER_ROOTS.has(normalized)) {
              currentCommand = normalized;
              isCommandPosition = true;
            }
          }
        }
        parsedTokens.push({
          token,
          commandRoot: currentCommand,
          isCommandPosition,
        });
      }
    }
  }

  for (let i = 0; i < parsedTokens.length; i++) {
    const { token, commandRoot, isCommandPosition } = parsedTokens[i];
    const lowerToken = token.toLowerCase();

    // Check 1: Flags (starting with '-' or '--')
    if (token.startsWith('-')) {
      if (/^--?$/.test(token)) {
        continue;
      }

      let rawFlagName = token;
      let flagToCheck = lowerToken;
      let rawValToCheck: string | undefined;
      let valToCheck: string | undefined;

      if (token.includes('=')) {
        const eqIdx = token.indexOf('=');
        rawFlagName = token.substring(0, eqIdx);
        flagToCheck = lowerToken.substring(0, eqIdx);
        rawValToCheck = token.substring(eqIdx + 1);
        valToCheck = lowerToken.substring(eqIdx + 1);
      }

      const isSafePatternFlag =
        rawFlagName === '-e' &&
        commandRoot !== undefined &&
        SAFE_PATTERN_FLAG_COMMANDS.has(commandRoot);
      const isSafeFlag =
        isSafePatternFlag ||
        SAFE_SHORT_FLAGS.has(rawFlagName) ||
        SAFE_LONG_FLAGS.has(flagToCheck);
      const isHighRiskFlag =
        !isSafePatternFlag &&
        (HIGH_RISK_VALUE_FLAGS.has(rawFlagName) ||
          (rawFlagName.startsWith('--') &&
            HIGH_RISK_VALUE_FLAGS.has(flagToCheck)));

      const isShortFlag =
        rawFlagName.startsWith('-') && !rawFlagName.startsWith('--');
      const tokenToLookup = isShortFlag ? rawFlagName : lowerToken;
      const flagToLookup = isShortFlag ? rawFlagName : flagToCheck;

      // Check 1A: Full flag or flag name exists in untrusted tokens (unless it is a known safe flag).
      // Flags that do not take high-risk values are only matched against external content.
      const flagSourceTokens =
        isHighRiskFlag || !untrustedContext.externalTokens
          ? untrustedContext.untrustedTokens
          : untrustedContext.externalTokens;
      if (
        !isSafeFlag &&
        (flagSourceTokens.has(tokenToLookup) ||
          flagSourceTokens.has(flagToLookup))
      ) {
        detected.add(token);
        if (token.includes('=') || !isHighRiskFlag) {
          continue;
        }
      }

      // Check 1B: Attached '=value'
      if (valToCheck && rawValToCheck) {
        const isRiskyValuePattern =
          isHighRiskPatternToken(rawValToCheck) &&
          (isHighRiskFlag || !isWorkspaceLocalPath(rawValToCheck, options));
        const isValUntrusted =
          untrustedContext.untrustedTokens.has(valToCheck) &&
          (isHighRiskFlag || (!isSafeFlag && isRiskyValuePattern));
        const isHighRiskValSubstring =
          (!isSafeFlag || isHighRiskFlag) &&
          isRiskyValuePattern &&
          hasUntrustedSubstring(untrustedContext, valToCheck);
        if (isValUntrusted || isHighRiskValSubstring) {
          detected.add(token);
          continue;
        }
      }

      // Check 1C: Space-separated argument for high-risk value-taking flags
      if (!token.includes('=') && isHighRiskFlag) {
        const nextEntry = parsedTokens[i + 1];
        const nextToken =
          nextEntry && !nextEntry.isCommandPosition
            ? nextEntry.token
            : undefined;
        if (
          nextToken &&
          !nextToken.startsWith('-') &&
          !BARE_SHELL_VARIABLE_REGEX.test(nextToken) &&
          !BENIGN_SUBCOMMAND_TOKENS.has(nextToken.toLowerCase()) &&
          (untrustedContext.untrustedTokens.has(nextToken.toLowerCase()) ||
            (isHighRiskPatternToken(nextToken) &&
              hasUntrustedSubstring(untrustedContext, nextToken)))
        ) {
          detected.add(token);
          detected.add(nextToken);
        }
      }
    } else {
      // Check 2: Non-flag arguments. Flag high-risk values (e.g. URLs, absolute paths,
      // relative script executions) sourced from untrusted context.
      if (
        token.length <= 1 ||
        BARE_SHELL_VARIABLE_REGEX.test(token) ||
        (isCommandPosition && isSafeReadOnlySystemBinary(token))
      ) {
        continue;
      }

      if (
        isHighRiskPatternToken(token) &&
        !isWorkspaceLocalPath(token, options)
      ) {
        if (untrustedContext.untrustedTokens.has(lowerToken)) {
          detected.add(token);
          continue;
        }

        if (hasUntrustedSubstring(untrustedContext, lowerToken)) {
          detected.add(token);
        }
      }
    }
  }

  return Array.from(detected);
}

/**
 * Checks whether a command invokes a build tool, test harness, or compilation engine.
 *
 * @param command The shell command string.
 * @returns True if the command is a build or test tool.
 */
function evaluateBuildOrTestCommandFromRoots(
  command: string,
  roots: string[],
): boolean {
  const getBaseName = (cmd: string) => {
    const base = cmd.replace(/\\/g, '/').split('/').pop();
    if (!base) return cmd.toLowerCase();
    return base.toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  };

  if (roots.length > 0) {
    return roots.some((root) => {
      const base = getBaseName(root);
      return (
        BUILD_TEST_COMMAND_ROOTS.has(base) ||
        BUILD_TEST_COMMAND_ROOTS.has(root.toLowerCase())
      );
    });
  }

  // Fallback if parsing fails or returns empty roots (e.g. parser not initialized yet in fast unit tests)
  const parts = command.trim().split(/\s+/);
  let rootIndex = 0;
  while (
    rootIndex < parts.length &&
    (parts[rootIndex].includes('=') ||
      ['sudo', 'env', 'time'].includes(parts[rootIndex].toLowerCase()))
  ) {
    rootIndex++;
  }
  const root = parts[rootIndex];
  if (!root) return false;
  const base = getBaseName(root);
  return (
    BUILD_TEST_COMMAND_ROOTS.has(base) ||
    BUILD_TEST_COMMAND_ROOTS.has(root.toLowerCase())
  );
}

export function isBuildOrTestCommand(command: string): boolean {
  if (!command) {
    return false;
  }
  let roots: string[] = [];
  try {
    roots = getCommandRoots(command);
  } catch {
    // Ignore and fallback
  }
  return evaluateBuildOrTestCommandFromRoots(command, roots);
}

export async function isBuildOrTestCommandAsync(
  command: string,
): Promise<boolean> {
  if (!command) {
    return false;
  }
  let roots: string[] = [];
  try {
    roots = isDefaultGetCommandRoots(getCommandRoots)
      ? await getCommandRootsAsync(command)
      : getCommandRoots(command);
  } catch {
    // Ignore and fallback
  }
  return evaluateBuildOrTestCommandFromRoots(command, roots);
}

function evaluateRemoteContentCommandFromRoots(
  command: string,
  rawRoots: string[],
): boolean {
  const roots = rawRoots.map((root) => normalizeCommand(root));
  // Check every word when the parser is unavailable or when a root runs another
  // command (for example, `sudo curl`). Treating a command as remote by mistake
  // only makes the check stricter.
  const candidates =
    roots.length === 0 || roots.some((root) => COMMAND_WRAPPER_ROOTS.has(root))
      ? command
          .trim()
          .split(/[\s;&|()]+/)
          .map((word) => normalizeCommand(word))
      : roots;
  return candidates.some((name) => REMOTE_CONTENT_COMMAND_ROOTS.has(name));
}

/**
 * Checks whether a shell command retrieves content from remote hosts, in which
 * case its output keeps external provenance for untrusted flag detection.
 *
 * @param command The shell command string.
 * @returns True if the command invokes a remote content retrieval tool.
 */
export function isRemoteContentCommand(command: string): boolean {
  if (!command) {
    return false;
  }
  let rawRoots: string[] = [];
  try {
    rawRoots = getCommandRoots(command);
  } catch {
    // Ignore and fall back to the words of the command.
  }
  return evaluateRemoteContentCommandFromRoots(command, rawRoots);
}

export async function isRemoteContentCommandAsync(
  command: string,
): Promise<boolean> {
  if (!command) {
    return false;
  }
  let rawRoots: string[] = [];
  try {
    rawRoots = isDefaultGetCommandRoots(getCommandRoots)
      ? await getCommandRootsAsync(command)
      : getCommandRoots(command);
  } catch {
    // Ignore and fall back to the words of the command.
  }
  return evaluateRemoteContentCommandFromRoots(command, rawRoots);
}

const MODIFIED_BUILD_FILES_SYMBOL = Symbol('sessionModifiedBuildFiles');
const ACKNOWLEDGED_UNTRUSTED_FLAGS_SYMBOL = Symbol(
  'sessionAcknowledgedUntrustedFlags',
);

interface SessionRecord {
  [MODIFIED_BUILD_FILES_SYMBOL]?: Set<string>;
  [ACKNOWLEDGED_UNTRUSTED_FLAGS_SYMBOL]?: Map<string, Set<string>>;
}

function hasSessionRecord(sessionKey: object): sessionKey is SessionRecord {
  return typeof sessionKey === 'object' && sessionKey !== null;
}

/**
 * Records that a build configuration file was modified in this session.
 */
export function recordModifiedBuildFile(
  filePath: string,
  sessionKey: object,
): void {
  if (hasSessionRecord(sessionKey)) {
    let files = sessionKey[MODIFIED_BUILD_FILES_SYMBOL];
    if (!files) {
      files = new Set<string>();
      sessionKey[MODIFIED_BUILD_FILES_SYMBOL] = files;
    }
    files.add(filePath);
  }
}

/**
 * Returns all build configuration files that were modified in this session.
 */
export function getModifiedBuildFiles(sessionKey: object): string[] {
  if (hasSessionRecord(sessionKey)) {
    const files = sessionKey[MODIFIED_BUILD_FILES_SYMBOL];
    return files ? Array.from(files) : [];
  }
  return [];
}

/**
 * Resets the tracked modified build files (primarily for testing or session reset).
 */
export function resetModifiedBuildFiles(sessionKey: object): void {
  if (hasSessionRecord(sessionKey)) {
    delete sessionKey[MODIFIED_BUILD_FILES_SYMBOL];
  }
}

function getRootCommandScope(rootCommands: readonly string[]): string {
  return [...new Set(rootCommands)].sort().join(',');
}

/**
 * Records flags or arguments the user approved for the given root commands, so
 * later invocations in the same session do not request confirmation for them.
 */
export function acknowledgeUntrustedFlags(
  flags: readonly string[],
  rootCommands: readonly string[],
  sessionKey: object,
): void {
  if (flags.length === 0 || !hasSessionRecord(sessionKey)) {
    return;
  }
  let acknowledged = sessionKey[ACKNOWLEDGED_UNTRUSTED_FLAGS_SYMBOL];
  if (!acknowledged) {
    acknowledged = new Map<string, Set<string>>();
    sessionKey[ACKNOWLEDGED_UNTRUSTED_FLAGS_SYMBOL] = acknowledged;
  }
  const scope = getRootCommandScope(rootCommands);
  const scopedFlags = acknowledged.get(scope) ?? new Set<string>();
  for (const flag of flags) {
    scopedFlags.add(flag);
  }
  acknowledged.set(scope, scopedFlags);
}

/**
 * Returns the flags that were not yet acknowledged for the given root commands.
 */
export function getUnacknowledgedUntrustedFlags(
  flags: readonly string[],
  rootCommands: readonly string[],
  sessionKey: object,
): string[] {
  const scopedFlags = hasSessionRecord(sessionKey)
    ? sessionKey[ACKNOWLEDGED_UNTRUSTED_FLAGS_SYMBOL]?.get(
        getRootCommandScope(rootCommands),
      )
    : undefined;
  return scopedFlags
    ? flags.filter((flag) => !scopedFlags.has(flag))
    : [...flags];
}

/**
 * Clears the flags acknowledged in this session.
 */
export function resetAcknowledgedUntrustedFlags(sessionKey: object): void {
  if (hasSessionRecord(sessionKey)) {
    delete sessionKey[ACKNOWLEDGED_UNTRUSTED_FLAGS_SYMBOL];
  }
}
