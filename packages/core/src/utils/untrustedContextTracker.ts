/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Content } from '@google/genai';
import { parse as shellParse } from 'shell-quote';
import { homedir, tildeifyPath } from './paths.js';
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
  /** Non-local-shell subset of `untrustedTexts`; omitted means all are external. */
  externalTexts?: string[];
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

// Match through a closing tag or end-of-string so unclosed truncated blocks remain scoped as untrusted.
const UNTRUSTED_CONTEXT_REGEX =
  /<untrusted_context([^>]*)>([\s\S]*?)(?:<\/untrusted_context>|$)/gi;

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

function isHighRiskPatternToken(token: string): boolean {
  return (
    token.startsWith('http://') ||
    token.startsWith('https://') ||
    token.startsWith('/') ||
    token.startsWith('\\') ||
    token.startsWith('./') ||
    token.startsWith('../') ||
    /^~[^/\\]*[\\/]/.test(token) ||
    /^[a-zA-Z]:[\\/]/.test(token) ||
    EXECUTABLE_SCRIPT_REGEX.test(token)
  );
}

/**
 * Returns true when a path argument resolves inside the allowed workspace /
 * project boundary and is not a URL or a path containing shell expansions that
 * could resolve elsewhere at runtime. Expands a leading `~/` via homedir()
 * before boundary checking so paths inside the workspace or project temp dir
 * (e.g. `~/.gemini/tmp/...`) resolve accurately while other `~/` paths fail.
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
    /[$`]/.test(token)
  ) {
    return false;
  }
  let pathToResolve = token;
  if (token === '~' || token.startsWith('~/') || token.startsWith('~\\')) {
    pathToResolve = path.join(homedir(), token.slice(2));
  } else if (token.includes('~')) {
    return false;
  }
  try {
    return options.isPathWithinWorkspace(
      path.resolve(options.cwd, pathToResolve),
    );
  } catch {
    // Paths that can't be resolved are not treated as workspace-local.
    return false;
  }
}

function hasSubstringInTexts(texts: readonly string[], value: string): boolean {
  const normalized = value.toLowerCase().replace(/\\/g, '/');
  return texts.some((text) => text.toLowerCase().includes(normalized));
}

function normalizePathLookup(value: string): string {
  return path.posix.normalize(value.replace(/\\/g, '/'));
}

function getPathLookupCandidates(rawToken: string): string[] {
  const lower = rawToken.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    return [lower];
  }
  const candidates = new Set<string>([lower, normalizePathLookup(lower)]);
  if (rawToken.startsWith('~/') || rawToken.startsWith('~\\')) {
    const expanded = path.join(homedir(), rawToken.slice(2));
    candidates.add(normalizePathLookup(expanded.toLowerCase()));
    const tildeified = tildeifyPath(expanded);
    if (tildeified !== expanded) {
      candidates.add(normalizePathLookup(tildeified.toLowerCase()));
    }
  } else {
    const normalized = path.normalize(rawToken);
    const tildeified = tildeifyPath(normalized);
    if (tildeified !== normalized) {
      candidates.add(normalizePathLookup(tildeified.toLowerCase()));
    }
  }
  return Array.from(candidates);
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
  const externalTexts: string[] = [];
  const untrustedTokens = new Set<string>();
  const externalTokens = new Set<string>();

  if (!history || history.length === 0) {
    return { untrustedTexts, externalTexts, untrustedTokens, externalTokens };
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
          // Local shell output is indexed for out-of-workspace path and tainted
          // flag-value checks, while flag names and workspace-local scripts are
          // matched only against external content.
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
          if (isExternal) {
            externalTexts.push(normalizedContent);
          }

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

  return { untrustedTexts, externalTexts, untrustedTokens, externalTokens };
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

  // Parse the command safely using shell-quote to handle quotes and escapes correctly.
  // Pass an env lookup function so shell variables (e.g. "$repo") are preserved
  // as "$repo" instead of expanding to empty strings and shifting positional tokens.
  let parsed: ReturnType<typeof shellParse>;
  try {
    const normalizedCommand =
      process.platform === 'win32' ? command.replace(/\\(?!")/g, '/') : command;
    parsed = shellParse(normalizedCommand, (key) => `$${key}`);
  } catch {
    // Fallback to whitespace split if parsing fails
    parsed = command.trim().split(/\s+/);
  }

  const rawTokens = parsed
    .flatMap((x) => {
      if (typeof x === 'string') return [x];
      if (x && typeof x === 'object') {
        const tokens: string[] = [];
        if ('pattern' in x && typeof x.pattern === 'string') {
          tokens.push(x.pattern);
        }
        if ('file' in x && typeof x.file === 'string') {
          tokens.push(x.file);
        }
        return tokens;
      }
      return [];
    })
    .filter(Boolean);

  const externalTokens =
    untrustedContext.externalTokens ?? untrustedContext.untrustedTokens;
  const externalTexts =
    untrustedContext.externalTexts ?? untrustedContext.untrustedTexts;

  for (let i = 0; i < rawTokens.length; i++) {
    const token = rawTokens[i];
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

      const isSafeFlag =
        SAFE_SHORT_FLAGS.has(rawFlagName) || SAFE_LONG_FLAGS.has(flagToCheck);
      const isHighRiskFlag =
        HIGH_RISK_VALUE_FLAGS.has(rawFlagName) ||
        (rawFlagName.startsWith('--') &&
          HIGH_RISK_VALUE_FLAGS.has(flagToCheck));

      const isShortFlag =
        rawFlagName.startsWith('-') && !rawFlagName.startsWith('--');
      const tokenToLookup = isShortFlag ? rawFlagName : lowerToken;
      const flagToLookup = isShortFlag ? rawFlagName : flagToCheck;

      // Check 1A: Match bare flag names against external tokens only; tainted
      // values are still caught by Checks 1B/1C.
      if (
        !isSafeFlag &&
        (externalTokens.has(tokenToLookup) || externalTokens.has(flagToLookup))
      ) {
        detected.add(token);
        if (token.includes('=') || !isHighRiskFlag) {
          continue;
        }
      }

      // Check 1B: Attached '=value'
      if (valToCheck && rawValToCheck) {
        const isLocalPath = isWorkspaceLocalPath(rawValToCheck, options);
        const isScript = EXECUTABLE_SCRIPT_REGEX.test(rawValToCheck);
        const isRiskyValuePattern =
          isHighRiskPatternToken(rawValToCheck) &&
          (isHighRiskFlag || !isLocalPath || isScript);
        const scopeToExternal = isLocalPath && isScript && !isHighRiskFlag;
        const valSourceTokens = scopeToExternal
          ? externalTokens
          : untrustedContext.untrustedTokens;
        const valSourceTexts = scopeToExternal
          ? externalTexts
          : untrustedContext.untrustedTexts;
        const valLookups = isRiskyValuePattern
          ? getPathLookupCandidates(rawValToCheck)
          : [valToCheck];
        const isValUntrusted =
          valLookups.some((lookup) => valSourceTokens.has(lookup)) &&
          (isHighRiskFlag || (!isSafeFlag && isRiskyValuePattern));
        const isHighRiskValSubstring =
          (!isSafeFlag || isHighRiskFlag) &&
          isRiskyValuePattern &&
          valLookups.some((lookup) =>
            hasSubstringInTexts(valSourceTexts, lookup),
          );
        if (isValUntrusted || isHighRiskValSubstring) {
          detected.add(token);
          continue;
        }
      }

      // Check 1C: Space-separated argument for high-risk value-taking flags
      if (!token.includes('=') && isHighRiskFlag) {
        const nextToken = rawTokens[i + 1];
        if (
          nextToken &&
          !nextToken.startsWith('-') &&
          !BARE_SHELL_VARIABLE_REGEX.test(nextToken) &&
          !BENIGN_SUBCOMMAND_TOKENS.has(nextToken.toLowerCase())
        ) {
          const isNextRiskyPattern = isHighRiskPatternToken(nextToken);
          const nextLookups = isNextRiskyPattern
            ? getPathLookupCandidates(nextToken)
            : [nextToken.toLowerCase()];
          if (
            nextLookups.some(
              (lookup) =>
                untrustedContext.untrustedTokens.has(lookup) ||
                (isNextRiskyPattern &&
                  hasSubstringInTexts(untrustedContext.untrustedTexts, lookup)),
            )
          ) {
            detected.add(token);
            detected.add(nextToken);
          }
        }
      }
    } else {
      // Check 2: Non-flag arguments. Flag high-risk values (e.g. URLs, absolute
      // paths, relative script executions) sourced from untrusted context.
      if (token.length <= 1 || BARE_SHELL_VARIABLE_REGEX.test(token)) {
        continue;
      }

      if (isHighRiskPatternToken(token)) {
        const isLocalPath = isWorkspaceLocalPath(token, options);
        const isScript = EXECUTABLE_SCRIPT_REGEX.test(token);
        if (!isLocalPath) {
          const pathLookups = getPathLookupCandidates(token);
          if (
            pathLookups.some(
              (lookup) =>
                untrustedContext.untrustedTokens.has(lookup) ||
                hasSubstringInTexts(untrustedContext.untrustedTexts, lookup),
            )
          ) {
            detected.add(token);
          }
        } else if (isScript) {
          const scriptLookups = getPathLookupCandidates(token);
          if (
            scriptLookups.some(
              (lookup) =>
                externalTokens.has(lookup) ||
                hasSubstringInTexts(externalTexts, lookup),
            )
          ) {
            detected.add(token);
          }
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
