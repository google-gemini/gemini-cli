/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { quote, parse, type ParseEntry } from 'shell-quote';
import {
  spawn,
  spawnSync,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import {
  CommandParseCache,
  getActiveCommandParseCache,
  runWithCommandParseCache,
  type CommandParseResult,
  type ParsedCommandDetail,
} from './shell-parse-cache.js';

export {
  CommandParseCache,
  getActiveCommandParseCache,
  runWithCommandParseCache,
  type CommandParseResult,
  type ParsedCommandDetail,
};

/**
 * Extracts the primary command name from a potentially wrapped shell command.
 * Strips shell wrappers and handles shopt/set/etc.
 *
 * @param command - The full command string.
 * @param args - The arguments for the command.
 * @returns The primary command name.
 */
export async function getCommandName(
  command: string,
  args: string[],
): Promise<string> {
  await initializeShellParsers();
  const fullCmd = [command, ...args].join(' ');
  const stripped = stripShellWrapper(fullCmd);
  const roots = (await getCommandRootsAsync(stripped)).filter(
    (r) => r !== 'shopt' && r !== 'set',
  );
  if (roots.length > 0) {
    return roots[0];
  }
  return path.basename(command);
}

/**
 * Extracts a string representation from a shell-quote ParseEntry.
 */
export function extractStringFromParseEntry(entry: ParseEntry): string {
  if (typeof entry === 'string') return entry;
  if ('pattern' in entry) return entry.pattern;
  if ('op' in entry) return entry.op;
  if ('comment' in entry) return ''; // We can typically ignore comments for safety checks
  return '';
}
import * as readline from 'node:readline';
import { Language, Parser, Query, type Node, type Tree } from 'web-tree-sitter';
import { loadWasmBinary } from './fileUtils.js';
import { debugLogger } from './debugLogger.js';
import type { SandboxManager } from '../services/sandboxManager.js';
import { NoopSandboxManager } from '../services/sandboxManager.js';

export const SHELL_TOOL_NAMES = ['run_shell_command', 'ShellTool'];

export const GEMINI_CLI_IN_SHELL_ENV_VAR = 'GEMINI_CLI_IN_SHELL';
export const GEMINI_CLI_IN_SHELL_ENV_VAR_VALUE = '1';
export const GEMINI_CLI_NESTED_SESSION_ENV_VAR = 'GEMINI_CLI_NESTED_SESSION';

export const NESTED_INTERACTIVE_SESSION_ERROR =
  'Error: Starting a nested interactive Gemini CLI session inside Gemini CLI Shell Mode is not supported. To switch models or update settings, exit Shell Mode (!) and use /model or /settings.';

export const INTERACTIVE_GEMINI_SHELL_ERROR =
  "Tool Error: Do not invoke interactive 'gemini' or 'gemini config' via the Shell tool. Use built-in slash commands (/model, /settings) or inform the user how to change their setting.";

/**
 * An identifier for the shell type.
 */
export type ShellType = 'cmd' | 'powershell' | 'bash';

/**
 * Defines the configuration required to execute a command string within a specific shell.
 */
export interface ShellConfiguration {
  /** The path or name of the shell executable (e.g., 'bash', 'powershell.exe'). */
  executable: string;
  /**
   * The arguments required by the shell to execute a subsequent string argument.
   */
  argsPrefix: string[];
  /** An identifier for the shell type. */
  shell: ShellType;
}

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveExecutable(exe: string): string | undefined {
  if (path.isAbsolute(exe)) {
    return isExecutable(exe) ? exe : undefined;
  }
  const pathEnv = process.env['PATH'];
  if (!pathEnv) {
    return undefined;
  }
  const extensions =
    os.platform() === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    for (const ext of extensions) {
      const fullPath = path.join(dir, exe + ext);
      if (isExecutable(fullPath)) {
        return fullPath;
      }
    }
  }
  return undefined;
}

let bashLanguage: Language | null = null;
let treeSitterInitialization: Promise<void> | null = null;
let treeSitterInitializationError: Error | null = null;

class ShellParserInitializationError extends Error {
  constructor(cause: Error) {
    super(`Failed to initialize bash parser: ${cause.message}`, { cause });
    this.name = 'ShellParserInitializationError';
  }
}

function toError(value: unknown): Error {
  if (value instanceof Error) {
    return value;
  }
  if (typeof value === 'string') {
    return new Error(value);
  }
  return new Error('Unknown tree-sitter initialization error', {
    cause: value,
  });
}

async function loadBashLanguage(): Promise<void> {
  try {
    treeSitterInitializationError = null;
    const [treeSitterBinary, bashBinary] = await Promise.all([
      loadWasmBinary(
        () =>
          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-ignore resolved by esbuild-plugin-wasm during bundling
          import('web-tree-sitter/tree-sitter.wasm?binary'),
        'web-tree-sitter/tree-sitter.wasm',
      ),
      loadWasmBinary(
        () =>
          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-ignore resolved by esbuild-plugin-wasm during bundling
          import('tree-sitter-bash/tree-sitter-bash.wasm?binary'),
        'tree-sitter-bash/tree-sitter-bash.wasm',
      ),
    ]);

    await Parser.init({ wasmBinary: treeSitterBinary });
    bashLanguage = await Language.load(bashBinary);
  } catch (error) {
    bashLanguage = null;
    const normalized = toError(error);
    const initializationError =
      normalized instanceof ShellParserInitializationError
        ? normalized
        : new ShellParserInitializationError(normalized);
    treeSitterInitializationError = initializationError;
    throw initializationError;
  }
}

export async function initializeShellParsers(): Promise<void> {
  if (!treeSitterInitialization) {
    treeSitterInitialization = loadBashLanguage().catch((error) => {
      treeSitterInitialization = null;
      // Log the error but don't throw, allowing the application to fall back to safe defaults (ASK_USER)
      // or regex checks where appropriate.
      debugLogger.debug('Failed to initialize shell parsers:', error);
    });
  }

  await treeSitterInitialization;
}

const POWERSHELL_COMMAND_ENV = '__GCLI_POWERSHELL_COMMAND__';
const PARSE_TIMEOUT_MICROS = 1000 * 1000; // 1 second

// Encode the parser script as UTF-16LE base64 so we can pass it via PowerShell's -EncodedCommand flag;
// this avoids brittle quoting/escaping when spawning PowerShell and ensures the script is received byte-for-byte.
const POWERSHELL_PARSER_SCRIPT = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
$commandText = $env:${POWERSHELL_COMMAND_ENV}
if ([string]::IsNullOrEmpty($commandText)) {
  Write-Output '{"success":false}'
  exit 0
}
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($commandText, [ref]$tokens, [ref]$errors)
if ($errors -and $errors.Count -gt 0) {
  Write-Output '{"success":false}'
  exit 0
}
$commandAsts = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true)
$commandObjects = @()
$hasRedirection = $false
foreach ($commandAst in $commandAsts) {
  if ($commandAst.Redirections.Count -gt 0) {
    $hasRedirection = $true
  }
  $name = $commandAst.GetCommandName()
  if ([string]::IsNullOrWhiteSpace($name)) {
    continue
  }
  $cmdArgs = @()
  if ($commandAst.CommandElements.Count -gt 1) {
    for ($i = 1; $i -lt $commandAst.CommandElements.Count; $i++) {
      $cmdArgs += $commandAst.CommandElements[$i].Extent.Text.Trim()
    }
  }
  $prefixEndIndex = $null
  if ($commandAst.CommandElements.Count -gt 0) {
    $prefixEndIndex = $commandAst.CommandElements[0].Extent.EndOffset
  }
  $commandObjects += [PSCustomObject]@{
    name = $name
    text = $commandAst.Extent.Text.Trim()
    startIndex = $commandAst.Extent.StartOffset
    prefixEndIndex = $prefixEndIndex
    args = @($cmdArgs)
  }
}
$staticInvocations = $ast.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.InvokeMemberExpressionAst] -and (
    $node.Expression -is [System.Management.Automation.Language.TypeExpressionAst] -or
    $node.Expression -is [System.Management.Automation.Language.ScriptBlockExpressionAst] -or
    $node.Expression -is [System.Management.Automation.Language.ConvertExpressionAst] -or (
      $node.Expression -is [System.Management.Automation.Language.ParenExpressionAst] -and
      $node.Expression.Pipeline.FindAll({
        param($inner)
        $inner -is [System.Management.Automation.Language.ConvertExpressionAst] -or
        $inner -is [System.Management.Automation.Language.ScriptBlockExpressionAst]
      }, $true).Count -gt 0
    )
  )
}, $true)
foreach ($invokeAst in $staticInvocations) {
  $invokeText = $invokeAst.Extent.Text.Trim()
  $commandObjects += [PSCustomObject]@{
    name = $invokeText
    text = $invokeText
    startIndex = $invokeAst.Extent.StartOffset
    args = @()
  }
}
$hasSubExpr = $ast.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.SubExpressionAst] -or
  $node -is [System.Management.Automation.Language.ArrayExpressionAst] -or
  ($node -is [System.Management.Automation.Language.ParenExpressionAst] -and
   $node.Pipeline.FindAll({ param($p) $p -is [System.Management.Automation.Language.CommandAst] }, $false).Count -gt 0)
}, $true).Count -gt 0
[PSCustomObject]@{
  success = $true
  commands = @($commandObjects)
  hasRedirection = $hasRedirection
  hasCommandSubstitution = $hasSubExpr
} | ConvertTo-Json -Compress -Depth 4
`,
  'utf16le',
).toString('base64');

export const REDIRECTION_NAMES = new Set([
  'redirection (<)',
  'redirection (>)',
  'heredoc (<<)',
  'herestring (<<<)',
  'command substitution',
  'backtick substitution',
  'process substitution',
  'subshell',
]);

function createParser(): Parser | null {
  if (!bashLanguage) {
    if (treeSitterInitializationError) {
      throw treeSitterInitializationError;
    }
    return null;
  }

  try {
    const parser = new Parser();
    parser.setLanguage(bashLanguage);
    return parser;
  } catch {
    return null;
  }
}

function parseCommandTree(
  command: string,
  timeoutMicros: number = PARSE_TIMEOUT_MICROS,
): Tree | null {
  const parser = createParser();
  if (!parser || !command.trim()) {
    return null;
  }

  const deadline = performance.now() + timeoutMicros / 1000;
  let timedOut = false;

  try {
    const tree = parser.parse(command, null, {
      progressCallback: () => {
        if (performance.now() > deadline) {
          timedOut = true;
          // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
          return true as unknown as void; // Returning true cancels parsing, but type says void
        }
      },
    });

    if (timedOut) {
      debugLogger.error('Bash command parsing timed out for command:', command);
      // Returning a partial tree could be risky so we return null to be safe.
      return null;
    }

    return tree;
  } catch {
    return null;
  }
}

function normalizeCommandName(raw: string, shell: ShellType = 'bash'): string {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return raw.slice(1, -1);
    }
  }
  return trimShellCommand(raw, shell);
}

/**
 * Normalizes a command name for sandbox policy lookups.
 * Converts to lowercase and removes the .exe extension for cross-platform consistency.
 *
 * @param commandName - The command name to normalize.
 * @returns The normalized command name.
 */
export function normalizeCommand(commandName: string): string {
  // Split by both separators and get the last non-empty part
  const parts = commandName.split(/[\\/]/).filter(Boolean);
  const base = parts.length > 0 ? parts[parts.length - 1] : '';
  return base.toLowerCase().replace(/\.exe$/, '');
}

function extractNameFromNode(node: Node): string | null {
  switch (node.type) {
    case 'command': {
      const nameNode = node.childForFieldName('name');
      if (!nameNode) {
        return null;
      }
      return normalizeCommandName(nameNode.text);
    }
    case 'declaration_command':
    case 'unset_command':
    case 'test_command': {
      const firstChild = node.child(0);
      if (!firstChild) {
        return null;
      }
      return normalizeCommandName(firstChild.text);
    }
    case 'file_redirect': {
      // The first child might be a file descriptor (e.g., '2>').
      // We iterate to find the actual operator token.
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child && child.text.includes('<')) {
          return 'redirection (<)';
        }
        if (child && child.text.includes('>')) {
          return 'redirection (>)';
        }
      }
      return 'redirection (>)';
    }
    case 'heredoc_redirect':
      return 'heredoc (<<)';
    case 'herestring_redirect':
      return 'herestring (<<<)';
    case 'command_substitution':
      return 'command substitution';
    case 'backtick_substitution':
      return 'backtick substitution';
    case 'process_substitution':
      return 'process substitution';
    case 'subshell':
      return 'subshell';
    default:
      return null;
  }
}

function collectCommandDetails(
  root: Node,
  source: string,
): { details: ParsedCommandDetail[]; hasRedirectedTrailingArgs: boolean } {
  const stack: Node[] = [root];
  const details: ParsedCommandDetail[] = [];
  let hasRedirectedTrailingArgs = false;

  while (stack.length > 0) {
    const current = stack.pop()!;

    if (current.type === 'file_redirect') {
      let destinationCount = 0;
      for (let i = 0; i < current.childCount; i += 1) {
        if (current.fieldNameForChild(i) === 'destination') {
          destinationCount += 1;
        }
      }
      if (destinationCount > 1) {
        hasRedirectedTrailingArgs = true;
      }
    } else if (current.type === 'heredoc_redirect') {
      for (let i = 0; i < current.childCount; i += 1) {
        if (current.fieldNameForChild(i) === 'argument') {
          hasRedirectedTrailingArgs = true;
          break;
        }
      }
    }

    const name = extractNameFromNode(current);
    if (name) {
      const detail: ParsedCommandDetail = {
        name,
        text: trimBashBlanks(
          source.slice(current.startIndex, current.endIndex),
        ),
        startIndex: current.startIndex,
      };

      if (current.type === 'command') {
        const args: string[] = [];
        const nameNode = current.childForFieldName('name');
        if (nameNode) {
          // Slice directly through nameNode.endIndex without trimming so quotes,
          // leading variable assignments, and trailing escaped blanks stay intact.
          const prefix = source.slice(current.startIndex, nameNode.endIndex);
          if (prefix && prefix !== name) {
            detail.prefix = prefix;
          }
        }
        let hasEnvAssignment = false;
        for (let i = 0; i < current.childCount; i += 1) {
          const child = current.child(i);
          if (!child) {
            continue;
          }
          if (
            child.type === 'variable_assignment' &&
            nameNode &&
            child.startIndex < nameNode.startIndex
          ) {
            hasEnvAssignment = true;
          }
          if (
            child.type === 'word' &&
            child.startIndex !== nameNode?.startIndex
          ) {
            args.push(child.text);
          }
        }
        if (hasEnvAssignment) {
          detail.hasEnvAssignment = true;
        }
        if (args.length > 0) {
          detail.args = args;
        }
      }

      details.push(detail);
    }

    // Traverse all children to find all sub-components (commands, redirections, etc.)
    for (let i = current.childCount - 1; i >= 0; i -= 1) {
      const child = current.child(i);
      if (child) {
        stack.push(child);
      }
    }
  }

  return { details, hasRedirectedTrailingArgs };
}

function hasPromptCommandTransform(root: Node): boolean {
  const stack: Node[] = [root];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }

    if (current.type === 'expansion') {
      for (let i = 0; i < current.childCount - 1; i += 1) {
        const operatorNode = current.child(i);
        const transformNode = current.child(i + 1);

        if (
          operatorNode?.text === '@' &&
          transformNode?.text?.toLowerCase() === 'p'
        ) {
          return true;
        }
      }
    }

    for (let i = current.namedChildCount - 1; i >= 0; i -= 1) {
      const child = current.namedChild(i);
      if (child) {
        stack.push(child);
      }
    }
  }

  return false;
}

export function parseBashCommandDetails(
  command: string,
): CommandParseResult | null {
  if (treeSitterInitializationError) {
    debugLogger.debug(
      'Bash parser not initialized:',
      treeSitterInitializationError,
    );
    return null;
  }

  if (!bashLanguage) {
    initializeShellParsers().catch(() => {
      // The failure path is surfaced via treeSitterInitializationError.
    });
    return null;
  }

  const tree = parseCommandTree(command);
  if (!tree) {
    return null;
  }

  try {
    const { details, hasRedirectedTrailingArgs } = collectCommandDetails(
      tree.rootNode,
      command,
    );

    const hasError =
      tree.rootNode.hasError ||
      details.length === 0 ||
      hasPromptCommandTransform(tree.rootNode) ||
      hasBashBoundaryMismatch(tree.rootNode, command);

    if (hasError) {
      let query = null;
      try {
        query = new Query(bashLanguage, '(ERROR) @error (MISSING) @missing');
        const captures = query.captures(tree.rootNode);
        const syntaxErrors = captures.map((capture) => {
          const { node, name } = capture;
          const type = name === 'missing' ? 'Missing' : 'Error';
          return `${type} node: "${node.text}" at ${node.startPosition.row}:${node.startPosition.column}`;
        });

        debugLogger.log(
          'Bash command parsing error detected for command:',
          command,
          'Syntax Errors:',
          syntaxErrors,
        );
      } catch {
        // Ignore query errors
      } finally {
        query?.delete();
      }
    }
    return {
      details: details.sort((a, b) => a.startIndex - b.startIndex),
      hasError,
      ...(hasRedirectedTrailingArgs ? { hasRedirectedTrailingArgs: true } : {}),
    };
  } finally {
    tree.delete();
  }
}

interface RawPowerShellCommand {
  name?: unknown;
  text?: unknown;
  startIndex?: unknown;
  prefixEndIndex?: unknown;
  args?: unknown;
}

interface RawPowerShellParsePayload {
  success?: unknown;
  commands?: unknown;
  hasRedirection?: unknown;
  hasCommandSubstitution?: unknown;
}

function isRawPowerShellCommand(value: unknown): value is RawPowerShellCommand {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRawPowerShellParsePayload(
  value: unknown,
): value is RawPowerShellParsePayload {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks whether a PowerShell command contains U+FEFF outside plain quoted
 * strings. PowerShell treats U+FEFF as a regular token character rather than
 * whitespace, whereas JavaScript `String.prototype.trim()` and `\s` treat it as
 * whitespace.
 */
function hasUnquotedPowerShellBom(command: string): boolean {
  if (!command.includes('\uFEFF')) {
    return false;
  }
  if (command.includes('--%')) {
    return true;
  }
  let inSingleQuote = false;
  let inDoubleQuote = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (inSingleQuote) {
      if (isPowerShellSingleQuote(ch)) {
        if (isPowerShellSingleQuote(command[i + 1])) {
          i += 1;
        } else {
          inSingleQuote = false;
        }
      }
      continue;
    }
    if (inDoubleQuote) {
      if (ch === '`' && i + 1 < command.length) {
        i += 1;
        continue;
      }
      if (ch === '$' && command[i + 1] === '(') {
        return true;
      }
      if (isPowerShellDoubleQuote(ch)) {
        if (isPowerShellDoubleQuote(command[i + 1])) {
          i += 1;
        } else {
          inDoubleQuote = false;
        }
      }
      continue;
    }
    if (ch === '\uFEFF') {
      return true;
    }
    if (ch === '`' && i + 1 < command.length) {
      if (command[i + 1] === '\uFEFF') {
        return true;
      }
      i += 1;
      continue;
    }
    if (ch === '<' && command[i + 1] === '#') {
      return true;
    }
    if (
      ch === '@' &&
      (isPowerShellSingleQuote(command[i + 1]) ||
        isPowerShellDoubleQuote(command[i + 1]))
    ) {
      return true;
    }
    const atTokenStart = i === 0 || ' \t\r\n;|&(){},'.includes(command[i - 1]);
    if (atTokenStart && ch === '#') {
      while (i + 1 < command.length && !isPowerShellNewline(command[i + 1])) {
        i += 1;
      }
      continue;
    }
    if (atTokenStart && isPowerShellSingleQuote(ch)) {
      inSingleQuote = true;
    } else if (atTokenStart && isPowerShellDoubleQuote(ch)) {
      inDoubleQuote = true;
    }
  }
  return inSingleQuote || inDoubleQuote;
}

function parsePowerShellParserOutput(
  rawStdout: string,
  originalCommand: string,
): CommandParseResult {
  const output = rawStdout.trim();
  if (!output) {
    return { details: [], hasError: true };
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(output);
  } catch {
    return { details: [], hasError: true };
  }

  if (
    !isRawPowerShellParsePayload(parsedUnknown) ||
    parsedUnknown.success !== true
  ) {
    return { details: [], hasError: true };
  }

  const rawCommandsField = parsedUnknown.commands;
  const rawCommands: unknown[] = Array.isArray(rawCommandsField)
    ? rawCommandsField
    : isRawPowerShellCommand(rawCommandsField)
      ? [rawCommandsField]
      : [];

  const details = rawCommands
    .map((commandDetail): ParsedCommandDetail | null => {
      if (
        !isRawPowerShellCommand(commandDetail) ||
        typeof commandDetail.name !== 'string'
      ) {
        return null;
      }

      const name = normalizeCommandName(commandDetail.name, 'powershell');
      const text =
        typeof commandDetail.text === 'string'
          ? commandDetail.text.trim()
          : originalCommand;
      const rawArgs = commandDetail.args;

      const startIndex =
        typeof commandDetail.startIndex === 'number'
          ? commandDetail.startIndex
          : 0;
      const prefixEndIndex = commandDetail.prefixEndIndex;
      let prefix: string | undefined;
      if (
        typeof commandDetail.startIndex === 'number' &&
        Number.isInteger(commandDetail.startIndex) &&
        typeof prefixEndIndex === 'number' &&
        Number.isInteger(prefixEndIndex) &&
        commandDetail.startIndex >= 0 &&
        prefixEndIndex > commandDetail.startIndex &&
        prefixEndIndex <= originalCommand.length
      ) {
        // Slice originalCommand using UTF-16 AST offsets to preserve invocation
        // operators, quotes, non-ASCII text, and trailing backtick-escaped spaces.
        const rawPrefix = originalCommand
          .slice(commandDetail.startIndex, prefixEndIndex)
          .replace(/^[ \t\r\n]+/, '');
        if (rawPrefix && rawPrefix !== name) {
          prefix = rawPrefix;
        }
      }

      return {
        name,
        text,
        startIndex,
        args: Array.isArray(rawArgs)
          ? rawArgs.filter((arg): arg is string => typeof arg === 'string')
          : undefined,
        ...(prefix !== undefined ? { prefix } : {}),
      };
    })
    .filter((detail): detail is ParsedCommandDetail => detail !== null)
    .sort((a, b) => a.startIndex - b.startIndex);

  return {
    details,
    hasError: details.length === 0 || hasUnquotedPowerShellBom(originalCommand),
    hasRedirection:
      typeof parsedUnknown.hasRedirection === 'boolean'
        ? parsedUnknown.hasRedirection
        : undefined,
    hasCommandSubstitution:
      typeof parsedUnknown.hasCommandSubstitution === 'boolean'
        ? parsedUnknown.hasCommandSubstitution
        : false,
  };
}

// Coalesces strictly concurrent in-flight async PowerShell AST parses across
// callers (e.g. Scheduler validation and UI turn-activity hooks) and removes
// entries immediately on completion so no process-wide parse state is retained.
const globalInFlightPowerShellParses = new Map<
  string,
  Promise<CommandParseResult | null>
>();

function parsePowerShellCommandDetails(
  command: string,
  executable: string,
  cache?: CommandParseCache,
): CommandParseResult | null {
  const trimmed = command.trim();
  if (!trimmed) {
    return {
      details: [],
      hasError: true,
    };
  }

  const activeCache = cache ?? getActiveCommandParseCache();
  if (activeCache?.hasCompleted(executable, command)) {
    return activeCache.getCompleted(executable, command) ?? null;
  }

  try {
    const result = spawnSync(
      executable,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        POWERSHELL_PARSER_SCRIPT,
      ],
      {
        env: {
          ...process.env,
          [POWERSHELL_COMMAND_ENV]: command,
        },
        encoding: 'utf-8',
      },
    );

    if (result.error || result.status !== 0) {
      activeCache?.setCompleted(executable, command, null);
      return null;
    }

    const parsed = parsePowerShellParserOutput(
      (result.stdout ?? '').toString(),
      command,
    );
    activeCache?.setCompleted(executable, command, parsed);
    return parsed;
  } catch {
    activeCache?.setCompleted(executable, command, null);
    return null;
  }
}

async function parsePowerShellCommandDetailsAsync(
  command: string,
  executable: string,
  cache?: CommandParseCache,
  signal?: AbortSignal,
): Promise<CommandParseResult | null> {
  const trimmed = command.trim();
  if (!trimmed) {
    return {
      details: [],
      hasError: true,
    };
  }

  if (signal?.aborted) {
    return null;
  }

  const activeCache = cache ?? getActiveCommandParseCache();
  if (activeCache?.hasCompleted(executable, command)) {
    return activeCache.getCompleted(executable, command) ?? null;
  }

  const existingInFlight = activeCache?.getInFlight(executable, command);
  if (existingInFlight) {
    return existingInFlight;
  }

  const globalKey = `${executable}\0${command}`;
  if (!signal) {
    const existingGlobalInFlight =
      globalInFlightPowerShellParses.get(globalKey);
    if (existingGlobalInFlight) {
      const joinedPromise = existingGlobalInFlight.then((result) => {
        activeCache?.setCompleted(executable, command, result);
        return result;
      });
      if (activeCache) {
        return activeCache.trackInFlight(executable, command, joinedPromise);
      }
      return joinedPromise;
    }
  }

  const parsePromise = new Promise<CommandParseResult | null>((resolve) => {
    let settled = false;
    const finish = (value: CommandParseResult | null, cacheResult = true) => {
      if (!settled) {
        settled = true;
        if (cacheResult && !signal?.aborted) {
          activeCache?.setCompleted(executable, command, value);
        }
        resolve(value);
      }
    };

    let child;
    try {
      child = spawn(
        executable,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          POWERSHELL_PARSER_SCRIPT,
        ],
        {
          env: {
            ...process.env,
            [POWERSHELL_COMMAND_ENV]: command,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          ...(signal ? { signal } : {}),
        },
      );
    } catch {
      finish(null, !signal?.aborted);
      return;
    }

    let stdout = '';
    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string | Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', () => {
      // Drain stderr to avoid blocking child exit if diagnostics are written.
    });
    child.on('error', (err) => {
      if (err.name === 'AbortError' || signal?.aborted) {
        finish(null, false);
        return;
      }
      finish(null);
    });
    child.on('close', (code) => {
      if (signal?.aborted) {
        finish(null, false);
        return;
      }
      if (code !== 0) {
        finish(null);
        return;
      }
      const parsed = parsePowerShellParserOutput(stdout, command);
      finish(parsed);
    });
  });

  if (!signal) {
    globalInFlightPowerShellParses.set(globalKey, parsePromise);
    void parsePromise.finally(() => {
      if (globalInFlightPowerShellParses.get(globalKey) === parsePromise) {
        globalInFlightPowerShellParses.delete(globalKey);
      }
    });
  }

  if (activeCache) {
    return activeCache.trackInFlight(executable, command, parsePromise);
  }
  return parsePromise;
}

export function parseCommandDetails(
  command: string,
  cache?: CommandParseCache,
): CommandParseResult | null {
  const configuration = getShellConfiguration();

  if (configuration.shell === 'powershell') {
    const result = parsePowerShellCommandDetails(
      command,
      configuration.executable,
      cache,
    );
    if (!result || result.hasError) {
      // Never fall back to the Bash parser when PowerShell command substitution
      // is detected, because Bash and PowerShell have incompatible quoting,
      // escaping, and subexpression grammars (e.g. @(...), bare (...)
      // subexpressions, backtick escapes, and Unicode quotes).
      if (
        detectPowerShellSubstitution(command) ||
        hasUnquotedPowerShellBom(command)
      ) {
        return result ?? { details: [], hasError: true };
      }
      // Fallback to bash parser which is usually good enough for simple commands
      // and doesn't rely on the host PowerShell environment restrictions (e.g., ConstrainedLanguage)
      const bashResult = parseBashCommandDetails(command);
      if (bashResult && !bashResult.hasError) {
        return bashResult;
      }
    }
    return result;
  }

  if (configuration.shell === 'bash') {
    return parseBashCommandDetails(command);
  }

  return null;
}

export async function parseCommandDetailsAsync(
  command: string,
  cache?: CommandParseCache,
  signal?: AbortSignal,
): Promise<CommandParseResult | null> {
  if (signal?.aborted) {
    return null;
  }

  const configuration = getShellConfiguration();

  if (configuration.shell === 'powershell') {
    const result = await parsePowerShellCommandDetailsAsync(
      command,
      configuration.executable,
      cache,
      signal,
    );
    if (signal?.aborted) {
      return null;
    }
    if (!result || result.hasError) {
      if (
        detectPowerShellSubstitution(command) ||
        hasUnquotedPowerShellBom(command)
      ) {
        return result ?? { details: [], hasError: true };
      }
      await initializeShellParsers();
      const bashResult = parseBashCommandDetails(command);
      if (bashResult && !bashResult.hasError) {
        return bashResult;
      }
    }
    return result;
  }

  if (configuration.shell === 'bash') {
    await initializeShellParsers();
    return parseBashCommandDetails(command);
  }

  return null;
}

const defaultParseCommandDetailsRef = parseCommandDetails;

export function isDefaultParseCommandDetails(fn: unknown): boolean {
  return fn === defaultParseCommandDetailsRef;
}

/**
 * Determines the appropriate shell configuration for the current platform.
 *
 * This ensures we can execute command strings predictably and securely across platforms
 * using the `spawn(executable, [...argsPrefix, commandString], { shell: false })` pattern.
 *
 * On Windows, PowerShell 7 (pwsh.exe) is preferred over Windows PowerShell 5.1
 * (powershell.exe) when available on PATH. Windows PowerShell 5.1 silently
 * strips embedded double quotes from arguments to native executables — see
 * issue #25859. PowerShell 7 uses standards-compliant argument passing and
 * does not exhibit this regression. When pwsh.exe is not installed, we fall
 * back to powershell.exe to preserve the existing behavior and the full
 * cmdlet surface users depend on.
 *
 * @returns The ShellConfiguration for the current environment.
 */
export function getShellConfiguration(): ShellConfiguration {
  if (isWindows()) {
    // -NonInteractive prevents PSReadLine from intercepting console input
    // events inside the ConPTY session, which otherwise causes interactive
    // TUI tools (e.g. pnpm create vite, vim) to receive malformed key events
    // and exit when arrow keys are pressed.
    const powershellArgsPrefix = ['-NoProfile', '-NonInteractive', '-Command'];
    const comSpec = process.env['ComSpec'];
    if (comSpec) {
      const executable = comSpec.toLowerCase();
      if (
        executable.endsWith('powershell.exe') ||
        executable.endsWith('pwsh.exe')
      ) {
        return {
          executable: comSpec,
          argsPrefix: powershellArgsPrefix,
          shell: 'powershell',
        };
      }
    }

    const pwshPath = resolveExecutable('pwsh.exe');
    if (pwshPath) {
      return {
        executable: pwshPath,
        argsPrefix: powershellArgsPrefix,
        shell: 'powershell',
      };
    }

    // Fall back to Windows PowerShell 5.1 when pwsh.exe is not installed.
    return {
      executable: 'powershell.exe',
      argsPrefix: powershellArgsPrefix,
      shell: 'powershell',
    };
  }

  // Unix-like systems (Linux, macOS)
  return { executable: 'bash', argsPrefix: ['-c'], shell: 'bash' };
}

/**
 * Export the platform detection constant for use in process management (e.g., killing processes).
 */
export const isWindows = () => os.platform() === 'win32';

/**
 * Escapes a string so that it can be safely used as a single argument
 * in a shell command, preventing command injection.
 *
 * @param arg The argument string to escape.
 * @param shell The type of shell the argument is for.
 * @returns The shell-escaped string.
 */
export function escapeShellArg(arg: string, shell: ShellType): string {
  if (!arg) {
    return '';
  }

  switch (shell) {
    case 'powershell':
      // For PowerShell, avoid quoting simple alphanumeric strings (like UUIDs).
      if (/^[a-zA-Z0-9\-_.]+$/.test(arg)) {
        return arg;
      }
      // Otherwise, wrap in single quotes and escape internal single quotes by doubling them.
      return `'${arg.replace(/'/g, "''")}'`;
    case 'cmd':
      // Avoid quoting simple strings for cmd.exe as well.
      if (/^[a-zA-Z0-9\-_.]+$/.test(arg)) {
        return arg;
      }
      // Simple Windows escaping for cmd.exe: wrap in double quotes and escape inner double quotes.
      return `"${arg.replace(/"/g, '""')}"`;
    case 'bash':
    default:
      // POSIX shell escaping using shell-quote.
      return quote([arg]);
  }
}

/**
 * Splits a shell command into a list of individual commands, respecting quotes.
 * This is used to separate chained commands (e.g., using &&, ||, ;).
 * @param command The shell command string to parse
 * @returns An array of individual command strings
 */
/**
 * Checks if a command contains redirection operators.
 * Uses shell-specific parsers where possible, falling back to a broad regex check.
 */
function hasBashTreeRedirection(
  command: string,
  fallbackCheck: () => boolean,
): boolean {
  const tree = parseCommandTree(command);
  if (!tree) return fallbackCheck();

  try {
    if (
      tree.rootNode.hasError ||
      hasBashBoundaryMismatch(tree.rootNode, command)
    ) {
      return fallbackCheck();
    }

    const stack: Node[] = [tree.rootNode];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current) {
        continue;
      }
      if (
        current.type === 'redirected_statement' ||
        current.type === 'file_redirect' ||
        current.type === 'heredoc_redirect' ||
        current.type === 'herestring_redirect'
      ) {
        return true;
      }
      for (let i = current.childCount - 1; i >= 0; i -= 1) {
        const child = current.child(i);
        if (child) stack.push(child);
      }
    }
    return false;
  } finally {
    tree.delete();
  }
}

export function hasRedirection(
  command: string,
  cache?: CommandParseCache,
): boolean {
  const fallbackCheck = () => /[><]/.test(command);

  // If there are no redirection characters at all, we can skip parsing.
  if (!fallbackCheck()) {
    return false;
  }

  const configuration = getShellConfiguration();

  if (configuration.shell === 'powershell') {
    const parsed = parsePowerShellCommandDetails(
      command,
      configuration.executable,
      cache,
    );
    return parsed && !parsed.hasError
      ? !!parsed.hasRedirection
      : fallbackCheck();
  }

  if (configuration.shell === 'bash' && bashLanguage) {
    return hasBashTreeRedirection(command, fallbackCheck);
  }

  return fallbackCheck();
}

export async function hasRedirectionAsync(
  command: string,
  cache?: CommandParseCache,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) {
    return false;
  }

  const fallbackCheck = () => /[><]/.test(command);

  if (!fallbackCheck()) {
    return false;
  }

  const configuration = getShellConfiguration();

  if (configuration.shell === 'powershell') {
    const parsed = await parsePowerShellCommandDetailsAsync(
      command,
      configuration.executable,
      cache,
      signal,
    );
    if (signal?.aborted) {
      return false;
    }
    return parsed && !parsed.hasError
      ? !!parsed.hasRedirection
      : fallbackCheck();
  }

  if (configuration.shell === 'bash') {
    await initializeShellParsers();
    if (bashLanguage) {
      return hasBashTreeRedirection(command, fallbackCheck);
    }
  }

  return fallbackCheck();
}

/**
 * Syntax tree node types whose value bash computes when the command runs:
 * parameter and variable expansion, ANSI-C quoting, arithmetic expansion,
 * command and process substitution, and brace sequence expressions.
 */
const SHELL_EXPANSION_NODE_TYPES = new Set([
  'simple_expansion',
  'expansion',
  'ansi_c_string',
  'arithmetic_expansion',
  'command_substitution',
  'process_substitution',
  'brace_expression',
]);

/**
 * Returns the text of a `word` or `concatenation` node with every quoted part
 * replaced by a placeholder, because quoted text is never globbed or brace
 * expanded.
 */
function getUnquotedWordText(node: Node): string {
  if (node.type !== 'concatenation') {
    return node.text;
  }
  let text = '';
  for (let i = 0; i < node.childCount; i += 1) {
    const child = node.child(i);
    if (!child) {
      continue;
    }
    const isQuoted =
      child.type === 'raw_string' ||
      child.type === 'string' ||
      child.type === 'ansi_c_string';
    text += isQuoted ? '_' : child.text;
  }
  return text;
}

/**
 * Checks unquoted word text for syntax that bash and the `shell-quote`
 * tokenizer read differently: glob patterns (`*`, `?`, `[...]`), brace groups
 * that contain a `,` or `..` at their own nesting level (such as `{a,b}` or
 * `{a..c}`), and a `#` inside a word. Bash keeps a `#` that doesn't start a
 * word as a literal character, but `shell-quote` starts a comment there and
 * drops the rest of the command. Backslash-escaped characters are literal.
 */
function hasUnquotedWordSyntax(text: string): boolean {
  let hasOpenBracket = false;
  // One entry per open brace group: whether it contains a separator.
  const braceGroups: boolean[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') {
      i += 1;
    } else if (char === '*' || char === '?' || (char === '#' && i > 0)) {
      return true;
    } else if (char === '[') {
      hasOpenBracket = true;
    } else if (char === ']' && hasOpenBracket) {
      return true;
    } else if (char === '{') {
      braceGroups.push(false);
    } else if (char === '}' && braceGroups.length > 0) {
      if (braceGroups.pop()) {
        return true;
      }
    } else if (
      braceGroups.length > 0 &&
      (char === ',' || (char === '.' && text[i + 1] === '.'))
    ) {
      braceGroups[braceGroups.length - 1] = true;
    }
  }
  return false;
}

// Bash splits words only at spaces, tabs, and newlines.
const WHITESPACE = /[ \t\n]/;

/** Characters after which bash starts a comment at `#`. */
const COMMENT_PREFIXES: ReadonlySet<string> = new Set([
  ' ',
  '\t',
  '\n',
  ';',
  '&',
  '|',
  '(',
  ')',
]);

/**
 * Syntax tree node types whose `)` ends a construct, so bash can start a
 * comment right after it. Elsewhere, such as after an array assignment, bash
 * keeps `)#` inside the word.
 */
const COMMENT_PARENTHESIS_PARENT_TYPES: ReadonlySet<string> = new Set([
  'subshell',
  'function_definition',
  'case_item',
  'c_style_for_statement',
]);

/**
 * Syntax tree node types whose text bash keeps as literal text, including any
 * form feed, vertical tab, or carriage return.
 */
const LITERAL_TEXT_NODE_TYPES: ReadonlySet<string> = new Set([
  'raw_string',
  'string',
  'ansi_c_string',
  'translated_string',
  'heredoc_body',
  'comment',
]);

/**
 * Syntax tree node types whose text bash parses again as commands, also inside
 * double quotes or a heredoc body.
 */
const NESTED_COMMAND_NODE_TYPES: ReadonlySet<string> = new Set([
  'command_substitution',
  'process_substitution',
  'subshell',
]);

/**
 * Syntax tree node types that keep an escaped space or tab in their text, as
 * bash does: words, and the patterns of a `[[ ]]` test.
 */
const ESCAPED_BLANK_NODE_TYPES: ReadonlySet<string> = new Set([
  'word',
  'regex',
  'extglob_pattern',
]);

/** Checks whether an odd run of backslashes right before `index` escapes it. */
function isEscapedAt(command: string, index: number): boolean {
  let backslashes = 0;
  while (command[index - 1 - backslashes] === '\\') {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/**
 * Checks whether bash starts a comment at a `#` right after the character at
 * `index`: an unescaped space, tab, newline, `;`, `&`, or `|`. After `(` or
 * `)`, `#` can be text, for example in arithmetic, `[[ ]]` patterns, or
 * parameter expansion patterns, and only the syntax tree can tell, so the text
 * scanners don't treat it as a comment.
 */
function isUnescapedBashCommentPrefix(command: string, index: number): boolean {
  const char = command[index];
  return (
    char !== undefined &&
    char !== '(' &&
    char !== ')' &&
    COMMENT_PREFIXES.has(char) &&
    !isEscapedAt(command, index)
  );
}

/** Checks whether a character is whitespace that bash keeps inside a word. */
function isNonBlankWhitespace(char: string): boolean {
  return /\s/.test(char) && !WHITESPACE.test(char);
}

/**
 * Removes leading and trailing spaces, tabs, and newlines. Unlike
 * `String.prototype.trim()`, it keeps a form feed, a vertical tab, or a
 * carriage return, which bash keeps inside a word.
 */
function trimBashBlanks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && WHITESPACE.test(text[start])) {
    start += 1;
  }
  while (
    end > start &&
    WHITESPACE.test(text[end - 1]) &&
    !(
      (text[end - 1] === ' ' || text[end - 1] === '\t') &&
      isEscapedAt(text, end - 1)
    )
  ) {
    end -= 1;
  }
  return text.slice(start, end);
}

/**
 * Trims a command with the whitespace rules of its shell. Bash keeps a form
 * feed, a vertical tab, or a carriage return inside a word, so only bash
 * blanks are removed from bash commands.
 */
export function trimShellCommand(
  command: string,
  shell: ShellType = isWindows() ? 'powershell' : 'bash',
): string {
  return shell === 'bash' ? trimBashBlanks(command) : command.trim();
}

/** Returns the pattern for the characters that separate wrapper words. */
function getWrapperWordSeparator(): RegExp {
  return isWindows() ? /\s/ : WHITESPACE;
}

/** Checks whether bash starts a comment at a `#` right after `previous`. */
function isBashCommentPrefix(
  root: Node,
  command: string,
  previous: number,
): boolean {
  const char = command[previous];
  if (!COMMENT_PREFIXES.has(char)) {
    return false;
  }
  // A backslash at the end of a comment is literal, so it doesn't escape the
  // newline that follows it.
  const followsComment =
    char === '\n' &&
    previous > 0 &&
    root.descendantForIndex(previous - 1, previous)?.type === 'comment';
  if (!followsComment && isEscapedAt(command, previous)) {
    return false;
  }
  if (char !== ')') {
    return true;
  }
  const parent = root.descendantForIndex(previous, previous + 1)?.parent;
  if (!parent || !COMMENT_PARENTHESIS_PARENT_TYPES.has(parent.type)) {
    return false;
  }
  // Bash doesn't accept a subshell as a command argument, so this parse
  // doesn't describe what bash runs.
  return !(parent.type === 'subshell' && parent.parent?.type === 'command');
}

/** Checks whether the text has a backtick that isn't escaped. */
function hasUnescapedBacktick(text: string): boolean {
  return hasUnescapedSequence(text, '`');
}

/** Checks whether the text has an occurrence of `sequence` that isn't escaped. */
function hasUnescapedSequence(text: string, sequence: string): boolean {
  for (
    let index = text.indexOf(sequence);
    index !== -1;
    index = text.indexOf(sequence, index + 1)
  ) {
    if (!isEscapedAt(text, index)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a heredoc body runs backtick substitutions that
 * tree-sitter-bash keeps as heredoc text: the delimiter is unquoted, and the
 * body has an unescaped backtick.
 */
function hasHeredocBacktickSubstitution(body: Node): boolean {
  const redirect = body.parent;
  if (!redirect) {
    return false;
  }
  for (let i = 0; i < redirect.childCount; i += 1) {
    const child = redirect.child(i);
    if (child?.type === 'heredoc_start' && /['"\\]/.test(child.text)) {
      return false;
    }
  }
  return hasUnescapedBacktick(body.text);
}

/**
 * Returns the closest ancestor of `node` with one of the given types, without
 * crossing a command that bash parses again.
 */
function findEnclosingNode(
  node: Node,
  types: ReadonlySet<string>,
): Node | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (types.has(parent.type)) {
      return parent;
    }
    if (NESTED_COMMAND_NODE_TYPES.has(parent.type)) {
      return null;
    }
  }
  return null;
}

const EXPANSION_NODE_TYPES: ReadonlySet<string> = new Set(['expansion']);

/**
 * Syntax tree node types in which bash reads single quotes as plain
 * characters: double-quoted strings and heredoc bodies.
 */
const DOUBLE_QUOTE_CONTEXT_NODE_TYPES: ReadonlySet<string> = new Set([
  'string',
  'heredoc_body',
]);

/**
 * Checks whether a node keeps, as plain text, a command substitution that
 * bash runs:
 *
 * - A heredoc body with an unquoted delimiter and an unescaped backtick.
 * - A word inside a parameter expansion with an unescaped backtick.
 * - A `[[ ]]` or parameter expansion pattern with an unescaped backtick, or a
 *   parameter expansion pattern with an unescaped `$(`.
 * - Single-quoted text inside a parameter expansion in double quotes or a
 *   heredoc, where bash reads the quotes as plain characters.
 */
function hasUnparsedCommandSubstitution(node: Node): boolean {
  switch (node.type) {
    case 'heredoc_body':
      return hasHeredocBacktickSubstitution(node);
    case 'word':
      return (
        hasUnescapedBacktick(node.text) &&
        findEnclosingNode(node, EXPANSION_NODE_TYPES) !== null
      );
    case 'regex':
    case 'extglob_pattern':
      return (
        hasUnescapedBacktick(node.text) ||
        (hasUnescapedSequence(node.text, '$(') &&
          findEnclosingNode(node, EXPANSION_NODE_TYPES) !== null)
      );
    case 'raw_string': {
      if (
        !hasUnescapedBacktick(node.text) &&
        !hasUnescapedSequence(node.text, '$(')
      ) {
        return false;
      }
      const expansion = findEnclosingNode(node, EXPANSION_NODE_TYPES);
      return (
        expansion !== null &&
        findEnclosingNode(expansion, DOUBLE_QUOTE_CONTEXT_NODE_TYPES) !== null
      );
    }
    default:
      return false;
  }
}

/**
 * Checks whether a heredoc delimiter has quotes that don't wrap all of it,
 * such as `E'OF'` or `EOF''`. Bash removes them and ends the heredoc at the
 * unquoted delimiter, while tree-sitter-bash keeps them in the delimiter.
 */
function isPartiallyQuotedHeredocDelimiter(text: string): boolean {
  return /['"]/.test(text) && !/^'[^'\\]*'$|^"[^"\\]*"$/.test(text);
}

/**
 * Checks whether `index` is inside literal text (quoted text, a heredoc body,
 * or a comment) and not inside a command that bash parses again.
 * `hasBashBoundaryMismatch()` reports heredoc bodies with backtick
 * substitutions before it calls this function.
 */
function isInLiteralText(root: Node, index: number): boolean {
  for (
    let node = root.descendantForIndex(index, index + 1);
    node;
    node = node.parent
  ) {
    if (NESTED_COMMAND_NODE_TYPES.has(node.type)) {
      return false;
    }
    if (LITERAL_TEXT_NODE_TYPES.has(node.type)) {
      return true;
    }
  }
  return false;
}

const BASH_WORD_DELIMITERS: ReadonlySet<string> = new Set([
  ' ',
  '\t',
  '\n',
  ';',
  '&',
  '|',
  '(',
  ')',
  '<',
  '>',
  '`',
]);

/**
 * Checks whether a parsed `command_name` node ends or starts mid-word compared
 * to bash tokenization (for example across `\<char>` after quotes or `\<newline>`
 * continuations), or represents an unquoted `IO_NUMBER` immediately before `<`
 * or `>` (such as `0` in `0</dev/null cmd`).
 */
function hasCommandNameBoundaryMismatch(
  root: Node,
  nameNode: Node,
  command: string,
): boolean {
  const isCommentNewline = (index: number): boolean =>
    command[index] === '\n' &&
    index > 0 &&
    root.descendantForIndex(index - 1, index)?.type === 'comment';

  let before = nameNode.startIndex - 1;
  while (
    before >= 1 &&
    command[before] === '\n' &&
    !isCommentNewline(before) &&
    command[before - 1] === '\\' &&
    !isEscapedAt(command, before - 1)
  ) {
    before -= 2;
  }
  if (
    before >= 0 &&
    (!BASH_WORD_DELIMITERS.has(command[before]) ||
      (!isCommentNewline(before) && isEscapedAt(command, before)))
  ) {
    return true;
  }

  let after = nameNode.endIndex;
  while (
    after + 1 < command.length &&
    command[after] === '\\' &&
    command[after + 1] === '\n' &&
    !isEscapedAt(command, after)
  ) {
    after += 2;
  }
  if (
    after < command.length &&
    (!BASH_WORD_DELIMITERS.has(command[after]) || isEscapedAt(command, after))
  ) {
    return true;
  }

  if (
    after < command.length &&
    (command[after] === '<' || command[after] === '>') &&
    nameNode.childCount === 1 &&
    nameNode.firstChild?.type === 'number' &&
    /^\d+$/.test(nameNode.text)
  ) {
    return true;
  }

  return false;
}

/**
 * Checks whether tree-sitter-bash and bash disagree on where a word or a
 * comment starts, or where a command ends, so the parsed commands don't match
 * what bash runs.
 *
 * - Bash starts a comment only when `#` begins a word: after a space, a tab, a
 *   newline, `;`, `&`, `|`, or `(` that isn't escaped, or after the `)` of a
 *   subshell, a function definition, a case pattern, or an arithmetic `for`
 *   loop. tree-sitter-bash also starts one after a form feed, a vertical tab,
 *   a carriage return, an escaped tab or newline, or the `)` of an array.
 * - Bash keeps a form feed, a vertical tab, or a carriage return inside the
 *   word, and a backslash before `\r\n` quotes the carriage return, so the
 *   newline ends the command. tree-sitter-bash treats these characters as
 *   whitespace and reads a backslash before `\r\n` as a line continuation.
 *   Inside a command substitution, this applies even when the substitution is
 *   quoted or in a heredoc body.
 * - Bash also keeps other whitespace, such as a no-break space, inside the
 *   word. Other parsers and `String.prototype.trim()` treat it as a separator.
 * - Bash keeps an escaped tab, and an escaped space at the start of a word,
 *   inside the word. tree-sitter-bash skips them as whitespace.
 * - Bash runs command substitutions that tree-sitter-bash keeps as text: see
 *   `hasUnparsedCommandSubstitution()`.
 * - Bash ends a heredoc at its delimiter without quotes, while tree-sitter-bash
 *   keeps quotes that don't wrap the whole delimiter.
 * - Bash joins adjacent command-name fragments and treats unquoted digits before
 *   `<` or `>` as an `IO_NUMBER`: see `hasCommandNameBoundaryMismatch()`.
 */
function hasBashBoundaryMismatch(root: Node, command: string): boolean {
  const hasHash = command.includes('#');
  const hasSubstitution = command.includes('`') || command.includes('$(');
  const hasHeredoc = command.includes('<<');
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
    if (current.type === 'command') {
      const nameNode = current.childForFieldName('name');
      if (nameNode && hasCommandNameBoundaryMismatch(root, nameNode, command)) {
        return true;
      }
    }
    if (
      hasHash &&
      current.type === 'comment' &&
      current.startIndex > 0 &&
      !isBashCommentPrefix(root, command, current.startIndex - 1)
    ) {
      return true;
    }
    if (hasSubstitution && hasUnparsedCommandSubstitution(current)) {
      return true;
    }
    if (
      hasHeredoc &&
      current.type === 'heredoc_start' &&
      isPartiallyQuotedHeredocDelimiter(current.text)
    ) {
      return true;
    }
    for (let i = current.childCount - 1; i >= 0; i -= 1) {
      const child = current.child(i);
      if (child) {
        stack.push(child);
      }
    }
  }

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    // Whitespace other than a space, a tab, or a newline, such as a form feed
    // or a no-break space.
    if (isNonBlankWhitespace(char) && !isInLiteralText(root, i)) {
      return true;
    }
    // An escaped space inside a word or a pattern stays in that node, so only
    // escaped blanks that the parser skipped are reported.
    if (
      (char === ' ' || char === '\t') &&
      isEscapedAt(command, i) &&
      !ESCAPED_BLANK_NODE_TYPES.has(
        root.descendantForIndex(i - 1, i)?.type ?? '',
      ) &&
      !isInLiteralText(root, i)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks for a backslash-newline line continuation that changes an argument.
 * Bash removes the pair before it splits words, so `-ex\<newline>ec` runs as
 * `-exec`, and the pair is also removed inside double quotes. A continuation
 * between two separate words (whitespace on either side) doesn't change any
 * argument. Continuations inside single quotes or comments are literal. A
 * backslash before `\r\n` isn't a continuation in bash: it quotes the carriage
 * return, and the newline ends the command.
 */
function hasArgumentLineContinuation(root: Node, command: string): boolean {
  for (
    let newline = command.indexOf('\n');
    newline !== -1;
    newline = command.indexOf('\n', newline + 1)
  ) {
    const end = command[newline - 1] === '\r' ? newline - 1 : newline;
    if (!isEscapedAt(command, end)) {
      continue;
    }

    const backslash = end - 1;
    let isQuoted = false;
    let isLiteral = false;
    for (
      let node = root.descendantForIndex(backslash, backslash + 1);
      node;
      node = node.parent
    ) {
      if (node.type === 'raw_string' || node.type === 'comment') {
        isLiteral = true;
        break;
      }
      if (node.type === 'string') {
        isQuoted = true;
        break;
      }
    }
    if (isLiteral) {
      continue;
    }
    if (end !== newline) {
      return true;
    }

    const before = command[backslash - 1];
    const after = command[newline + 1];
    const joinsWords =
      before !== undefined &&
      !WHITESPACE.test(before) &&
      after !== undefined &&
      !WHITESPACE.test(after);
    if (isQuoted || joinsWords) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether bash would rewrite the arguments of a command before running
 * it, so the unexpanded text doesn't describe what runs. This covers brace
 * expansion, parameter and variable expansion, ANSI-C (`$'...'`) and locale
 * (`$"..."`) quoting, arithmetic expansion, command and process substitution,
 * unquoted glob patterns, line continuations inside an argument, and a `#`
 * inside an unquoted word. Tilde expansion isn't reported.
 *
 * Returns `true` when the command can't be parsed (parser unavailable, parse
 * timeout, or syntax errors) or when the parser and bash disagree on the
 * command: where a word or a comment starts, where a command or a heredoc
 * ends, or whether text is a command substitution. Returns `false` when the
 * configured shell isn't bash.
 */
export function hasUnresolvedShellExpansion(command: string): boolean {
  if (getShellConfiguration().shell !== 'bash') {
    return false;
  }
  if (!bashLanguage) {
    return true;
  }

  const tree = parseCommandTree(command);
  if (!tree) {
    return true;
  }

  try {
    if (
      tree.rootNode.hasError ||
      hasBashBoundaryMismatch(tree.rootNode, command)
    ) {
      return true;
    }

    if (hasArgumentLineContinuation(tree.rootNode, command)) {
      return true;
    }

    const stack: Node[] = [tree.rootNode];
    while (stack.length > 0) {
      const current = stack.pop()!;

      // Single-quoted text never expands.
      if (current.type === 'raw_string') {
        continue;
      }

      if (SHELL_EXPANSION_NODE_TYPES.has(current.type)) {
        return true;
      }

      if (current.type === 'string') {
        // tree-sitter-bash parses locale quoting (`$"..."`) as a `$` token
        // directly followed by a `string` node. Inside double quotes, only
        // the `$` forms above expand, and they're checked as child nodes.
        const previous = current.previousSibling;
        if (
          previous?.type === '$' &&
          previous.endIndex === current.startIndex
        ) {
          return true;
        }
      } else if (
        current.type === 'concatenation' ||
        (current.type === 'word' && current.parent?.type !== 'concatenation')
      ) {
        if (hasUnquotedWordSyntax(getUnquotedWordText(current))) {
          return true;
        }
      }

      for (let i = current.childCount - 1; i >= 0; i -= 1) {
        const child = current.child(i);
        if (child) {
          stack.push(child);
        }
      }
    }
    return false;
  } finally {
    tree.delete();
  }
}

export function splitCommands(
  command: string,
  cache?: CommandParseCache,
): string[] {
  const parsed = parseCommandDetails(command, cache);
  if (!parsed || parsed.hasError) {
    return [];
  }

  return parsed.details
    .filter((detail) => !REDIRECTION_NAMES.has(detail.name))
    .map((detail) => detail.text)
    .filter(Boolean);
}

export async function splitCommandsAsync(
  command: string,
  cache?: CommandParseCache,
  signal?: AbortSignal,
): Promise<string[]> {
  const parsed = await parseCommandDetailsAsync(command, cache, signal);
  if (!parsed || parsed.hasError) {
    return [];
  }

  return parsed.details
    .filter((detail) => !REDIRECTION_NAMES.has(detail.name))
    .map((detail) => detail.text)
    .filter(Boolean);
}

/**
 * Extracts the root command from a given shell command string.
 * This is used to identify the base command for permission checks.
 * @param command The shell command string to parse
 * @returns The root command name, or undefined if it cannot be determined
 * @example getCommandRoot("ls -la /tmp") returns "ls"
 * @example getCommandRoot("git status && npm test") returns "git"
 */
export function getCommandRoot(
  command: string,
  cache?: CommandParseCache,
): string | undefined {
  const parsed = parseCommandDetails(command, cache);
  if (!parsed || parsed.hasError || parsed.details.length === 0) {
    return undefined;
  }

  return parsed.details[0]?.name;
}

export async function getCommandRootAsync(
  command: string,
  cache?: CommandParseCache,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const parsed = await parseCommandDetailsAsync(command, cache, signal);
  if (!parsed || parsed.hasError || parsed.details.length === 0) {
    return undefined;
  }

  return parsed.details[0]?.name;
}

export function getCommandRoots(
  command: string,
  cache?: CommandParseCache,
): string[] {
  if (!command) {
    return [];
  }

  const parsed = parseCommandDetails(command, cache);
  if (!parsed || parsed.hasError) {
    return [];
  }

  return parsed.details
    .map((detail) => detail.name)
    .filter((name) => !REDIRECTION_NAMES.has(name))
    .filter(Boolean);
}

export async function getCommandRootsAsync(
  command: string,
  cache?: CommandParseCache,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!command) {
    return [];
  }

  const parsed = await parseCommandDetailsAsync(command, cache, signal);
  if (!parsed || parsed.hasError) {
    return [];
  }

  return parsed.details
    .map((detail) => detail.name)
    .filter((name) => !REDIRECTION_NAMES.has(name))
    .filter(Boolean);
}

/**
 * Extracts the exact leading invocation prefix (through the command name token)
 * for each command in `command`, preserving quotes, inline variable assignments,
 * leading redirections, and PowerShell invocation operators so generated
 * `commandPrefix` policy rules match the raw command string.
 */
export function getCommandPrefixes(
  command: string,
  cache?: CommandParseCache,
): string[] {
  if (!command) {
    return [];
  }

  const parsed = parseCommandDetails(command, cache);
  if (!parsed || parsed.hasError) {
    return [];
  }

  return parsed.details
    .filter((detail) => !REDIRECTION_NAMES.has(detail.name))
    .map((detail) => detail.prefix ?? detail.name)
    .filter(Boolean);
}

/**
 * Returns true if any parsed command in `command` has an inline variable
 * assignment preceding its command name (for example, `FOO=1 cmd`).
 */
export function hasLeadingEnvAssignment(
  command: string,
  cache?: CommandParseCache,
): boolean {
  if (!command) {
    return false;
  }

  const parsed = parseCommandDetails(command, cache);
  if (!parsed || parsed.hasError) {
    return false;
  }

  return parsed.details.some((detail) => detail.hasEnvAssignment === true);
}

const defaultHasRedirectionRef = hasRedirection;
const defaultSplitCommandsRef = splitCommands;
const defaultGetCommandRootsRef = getCommandRoots;

export function isDefaultHasRedirection(fn: unknown): boolean {
  return fn === defaultHasRedirectionRef;
}

export function isDefaultSplitCommands(fn: unknown): boolean {
  return fn === defaultSplitCommandsRef;
}

export function isDefaultGetCommandRoots(fn: unknown): boolean {
  return fn === defaultGetCommandRootsRef;
}

const PS_WRAPPER_FLAGS = new Set([
  '-nologo',
  '-noprofile',
  '-noninteractive',
  '-nol',
  '-nop',
  '-noni',
]);

function unescapePowerShellBacktickChar(ch: string): string {
  switch (ch) {
    case '0':
      return '\0';
    case 'a':
      return '\x07';
    case 'b':
      return '\b';
    case 'f':
      return '\f';
    case 'n':
      return '\n';
    case 'r':
      return '\r';
    case 't':
      return '\t';
    case 'v':
      return '\v';
    default:
      return ch;
  }
}

function readWrapperToken(
  command: string,
  startIndex: number,
): { value: string; quoted: boolean; nextIndex: number } | null {
  const wordSeparator = getWrapperWordSeparator();
  let i = startIndex;
  while (i < command.length && wordSeparator.test(command[i])) {
    i++;
  }
  if (i >= command.length) {
    return null;
  }
  const quote = command[i];
  if (quote === '"' || quote === "'") {
    const closeIdx = command.indexOf(quote, i + 1);
    if (closeIdx === -1) {
      return null;
    }
    const afterQuote = closeIdx + 1;
    if (
      afterQuote < command.length &&
      !wordSeparator.test(command[afterQuote])
    ) {
      return null;
    }
    return {
      value: command.slice(i + 1, closeIdx),
      quoted: true,
      nextIndex: afterQuote,
    };
  }
  let end = i;
  while (end < command.length && !wordSeparator.test(command[end])) {
    end++;
  }
  return {
    value: command.slice(i, end),
    quoted: false,
    nextIndex: end,
  };
}

function unwrapCmdCommandArg(rawArg: string): string | null {
  if (rawArg.startsWith('"') && rawArg.endsWith('"')) {
    let out = '';
    let j = 1;
    const end = rawArg.length - 1;
    while (j < end) {
      const ch = rawArg[j];
      if (ch === '\\') {
        let bsEnd = j;
        while (bsEnd < end && rawArg[bsEnd] === '\\') {
          bsEnd++;
        }
        const bsCount = bsEnd - j;
        if (bsEnd === end) {
          if (bsCount % 2 === 1) {
            return null;
          }
          out += '\\'.repeat(bsCount / 2);
          j = bsEnd;
          break;
        }
        if (rawArg[bsEnd] === '"') {
          if (bsCount % 2 === 1) {
            out += '\\'.repeat((bsCount - 1) / 2) + '"';
            j = bsEnd + 1;
            continue;
          }
          if (bsEnd + 1 < end && rawArg[bsEnd + 1] === '"') {
            out += '\\'.repeat(bsCount / 2) + '"';
            j = bsEnd + 2;
            continue;
          }
          return null;
        }
        out += '\\'.repeat(bsCount);
        j = bsEnd;
        continue;
      }
      if (ch === '"') {
        if (j + 1 < end && rawArg[j + 1] === '"') {
          out += '"';
          j += 2;
          continue;
        }
        return null;
      }
      out += ch;
      j++;
    }
    return out;
  }

  if (rawArg.startsWith("'")) {
    if (!rawArg.endsWith("'")) {
      return null;
    }
    const inner = rawArg.slice(1, -1);
    return inner.includes("'") ? null : inner;
  }

  return rawArg;
}

function unwrapPowerShellCommandArg(rawArg: string): string | null {
  if (rawArg.length >= 2 && isPowerShellSingleQuote(rawArg[0])) {
    if (!isPowerShellSingleQuote(rawArg[rawArg.length - 1])) {
      return null;
    }
    let out = '';
    let j = 1;
    const end = rawArg.length - 1;
    while (j < end) {
      if (isPowerShellSingleQuote(rawArg[j])) {
        if (j + 1 < end && isPowerShellSingleQuote(rawArg[j + 1])) {
          out += rawArg[j];
          j += 2;
          continue;
        }
        return null;
      }
      out += rawArg[j];
      j++;
    }
    return out;
  }

  if (
    rawArg.length >= 2 &&
    isPowerShellDoubleQuote(rawArg[0]) &&
    isPowerShellDoubleQuote(rawArg[rawArg.length - 1])
  ) {
    let outerHasSubExpression = false;
    let out = '';
    let j = 1;
    const end = rawArg.length - 1;
    while (j < end) {
      const ch = rawArg[j];
      if (ch === '\\') {
        let bsEnd = j;
        while (bsEnd < end && rawArg[bsEnd] === '\\') {
          bsEnd++;
        }
        const bsCount = bsEnd - j;
        if (bsEnd === end) {
          if (bsCount % 2 === 1) {
            return null;
          }
          out += '\\'.repeat(bsCount / 2);
          j = bsEnd;
          break;
        }
        if (isPowerShellDoubleQuote(rawArg[bsEnd])) {
          if (bsCount % 2 === 1) {
            out += '\\'.repeat((bsCount - 1) / 2) + '"';
            j = bsEnd + 1;
            continue;
          }
          if (bsEnd + 1 < end && isPowerShellDoubleQuote(rawArg[bsEnd + 1])) {
            out += '\\'.repeat(bsCount / 2) + '"';
            j = bsEnd + 2;
            continue;
          }
          return null;
        }
        out += '\\'.repeat(bsCount);
        j = bsEnd;
        continue;
      }
      if (ch === '`') {
        if (j + 1 >= end) {
          return null;
        }
        out += unescapePowerShellBacktickChar(rawArg[j + 1]);
        j += 2;
        continue;
      }
      if (isPowerShellDoubleQuote(ch)) {
        if (j + 1 < end && isPowerShellDoubleQuote(rawArg[j + 1])) {
          out += '"';
          j += 2;
          continue;
        }
        return null;
      }
      if (ch === '$' && j + 1 < end && rawArg[j + 1] === '{') {
        const afterBrace = Math.min(
          skipPowerShellBracedVariable(rawArg, j),
          end,
        );
        out += rawArg.slice(j, afterBrace);
        j = afterBrace;
        continue;
      }
      if (ch === '$' && j + 1 < end && rawArg[j + 1] === '(') {
        outerHasSubExpression = true;
      }
      out += ch;
      j++;
    }
    if (outerHasSubExpression && !detectPowerShellSubstitution(out)) {
      return null;
    }
    return out;
  }

  return rawArg;
}

function stripSingleShellWrapper(command: string): string {
  const exeToken = readWrapperToken(command, 0);
  if (!exeToken) {
    return trimShellCommand(command);
  }

  if (!exeToken.quoted && !exeToken.value.includes('\\')) {
    const posixBase = exeToken.value
      .slice(exeToken.value.lastIndexOf('/') + 1)
      .toLowerCase();
    if (posixBase === 'sh' || posixBase === 'bash' || posixBase === 'zsh') {
      let cursor = exeToken.nextIndex;
      let flagToken = readWrapperToken(command, cursor);
      while (
        flagToken &&
        !flagToken.quoted &&
        (flagToken.value === '-l' || flagToken.value === '--login')
      ) {
        cursor = flagToken.nextIndex;
        flagToken = readWrapperToken(command, cursor);
      }
      if (
        flagToken &&
        !flagToken.quoted &&
        (flagToken.value === '-c' ||
          flagToken.value === '-lc' ||
          flagToken.value === '-cl') &&
        flagToken.nextIndex < command.length &&
        WHITESPACE.test(command[flagToken.nextIndex])
      ) {
        const newCommand = trimBashBlanks(
          command.substring(flagToken.nextIndex),
        );
        if (newCommand.length >= 2) {
          if (newCommand.startsWith('"')) {
            if (!newCommand.endsWith('"')) {
              return trimBashBlanks(command);
            }
            const outerHasSubstitution = detectBashSubstitution(newCommand);
            let unwrapped: string | null = null;
            try {
              const parsed = parse(newCommand, (key) => '$' + key);
              const firstEntry = parsed[0];
              if (parsed.length === 1 && typeof firstEntry === 'string') {
                unwrapped = firstEntry;
              } else if (parsed.length > 1) {
                return trimBashBlanks(command);
              }
            } catch {
              // Fall through to simple outer quote removal below.
            }
            const candidate = unwrapped ?? newCommand.slice(1, -1);
            if (outerHasSubstitution && !detectBashSubstitution(candidate)) {
              return trimBashBlanks(command);
            }
            return candidate;
          }
          if (newCommand.startsWith("'")) {
            if (!newCommand.endsWith("'")) {
              return trimBashBlanks(command);
            }
            const inner = newCommand.slice(1, -1);
            if (!inner.includes("'")) {
              return inner;
            }
            return trimBashBlanks(command);
          }
        }
        if (
          newCommand.startsWith('-') ||
          newCommand.startsWith('+') ||
          newCommand.startsWith("$'") ||
          newCommand.startsWith('$"') ||
          /^\d*[<>]/.test(newCommand)
        ) {
          return trimBashBlanks(command);
        }
        if (
          /['"\\]/.test(newCommand) &&
          !detectBashSubstitution(newCommand) &&
          extractWrappedShellCommands(trimBashBlanks(command)).some(
            (payload) =>
              payload.uninspectable ||
              detectCommandSubstitutionInternal(
                payload.command,
                payload.shell,
                1,
                new Set<string>(),
              ),
          )
        ) {
          return trimBashBlanks(command);
        }
        return newCommand;
      }
    }
  }

  const winBase = exeToken.value
    .slice(
      Math.max(
        exeToken.value.lastIndexOf('/'),
        exeToken.value.lastIndexOf('\\'),
      ) + 1,
    )
    .toLowerCase();

  if (winBase === 'cmd' || winBase === 'cmd.exe') {
    let cursor = exeToken.nextIndex;
    while (cursor < command.length) {
      const flagToken = readWrapperToken(command, cursor);
      if (!flagToken || flagToken.quoted) {
        break;
      }
      const lowerFlag = flagToken.value.toLowerCase();
      if (lowerFlag === '/d' || lowerFlag === '/s') {
        cursor = flagToken.nextIndex;
        continue;
      }
      if (
        lowerFlag === '/c' &&
        flagToken.nextIndex < command.length &&
        getWrapperWordSeparator().test(command[flagToken.nextIndex])
      ) {
        const newCommand = trimShellCommand(
          command.substring(flagToken.nextIndex),
        );
        if (newCommand.length >= 2) {
          const unwrapped = unwrapCmdCommandArg(newCommand);
          return unwrapped === null ? trimShellCommand(command) : unwrapped;
        }
        return newCommand;
      }
      break;
    }
  }

  if (
    winBase === 'powershell' ||
    winBase === 'powershell.exe' ||
    winBase === 'pwsh' ||
    winBase === 'pwsh.exe'
  ) {
    let cursor = exeToken.nextIndex;
    while (cursor < command.length) {
      const flagToken = readWrapperToken(command, cursor);
      if (!flagToken || flagToken.quoted) {
        break;
      }
      const lowerFlag = flagToken.value.toLowerCase();
      if (PS_WRAPPER_FLAGS.has(lowerFlag)) {
        cursor = flagToken.nextIndex;
        continue;
      }
      if (
        (lowerFlag === '-command' || lowerFlag === '-c') &&
        flagToken.nextIndex < command.length &&
        getWrapperWordSeparator().test(command[flagToken.nextIndex])
      ) {
        const newCommand = trimShellCommand(
          command.substring(flagToken.nextIndex),
        );
        if (newCommand.length >= 2) {
          const unwrapped = unwrapPowerShellCommandArg(newCommand);
          return unwrapped === null ? trimShellCommand(command) : unwrapped;
        }
        return newCommand;
      }
      break;
    }
  }

  return trimShellCommand(command);
}

const MAX_SHELL_WRAPPER_DEPTH = 5;
const MAX_WRAPPER_DETECTION_STATES = 64;

export interface ExtractedShellWrapperPayload {
  command: string;
  shell: ShellType;
  uninspectable?: boolean;
}

interface WrapperWordToken {
  raw: string;
  value: string;
  quoted: boolean;
  startIndex: number;
  endIndex: number;
}

interface PrefixUtilitySpec {
  flagsWithValue?: ReadonlySet<string>;
  positionalSkipCount?: number;
  skipPositionalUnlessFlags?: ReadonlySet<string>;
  abortFlags?: ReadonlySet<string>;
  abortShortChars?: ReadonlySet<string>;
  acceptsEnvAssignments?: boolean;
}

const POSIX_WRAPPER_SHELLS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'mksh',
  'csh',
  'tcsh',
  'fish',
]);

const LEADING_SHELL_KEYWORDS = new Set([
  '!',
  'if',
  'then',
  'elif',
  'else',
  'do',
  'coproc',
  '(',
  '{',
]);

const ENV_FLAGS_WITH_VALUE = new Set([
  '-u',
  '--unset',
  '-C',
  '--chdir',
  '-P',
  '-a',
  '--argv0',
]);

const ENV_SHORT_VALUE_CHARS = new Set(['u', 'C', 'P', 'a']);
const WATCH_SHORT_VALUE_CHARS = new Set(['n']);

const PREFIX_UTILITY_SPECS: Record<string, PrefixUtilitySpec> = {
  nice: {
    flagsWithValue: new Set(['-n', '--adjustment']),
  },
  timeout: {
    flagsWithValue: new Set(['-k', '--kill-after', '-s', '--signal']),
    positionalSkipCount: 1,
  },
  nohup: {},
  builtin: {},
  busybox: {},
  setsid: {},
  time: {
    flagsWithValue: new Set(['-f', '--format', '-o', '--output']),
  },
  command: {
    abortFlags: new Set(['-v', '-V']),
    abortShortChars: new Set(['v', 'V']),
  },
  exec: {
    flagsWithValue: new Set(['-a']),
  },
  sudo: {
    acceptsEnvAssignments: true,
    flagsWithValue: new Set([
      '-u',
      '--user',
      '-g',
      '--group',
      '-h',
      '--host',
      '-p',
      '--prompt',
      '-r',
      '--role',
      '-t',
      '--type',
      '-U',
      '--other-user',
      '-C',
      '--close-from',
      '-D',
      '--chdir',
      '-R',
      '--chroot',
      '-T',
      '--command-timeout',
    ]),
  },
  doas: {
    acceptsEnvAssignments: true,
    flagsWithValue: new Set(['-u', '-C']),
  },
  stdbuf: {
    flagsWithValue: new Set([
      '-i',
      '--input',
      '-o',
      '--output',
      '-e',
      '--error',
    ]),
  },
  ionice: {
    flagsWithValue: new Set(['-c', '--class', '-n', '--classdata']),
    abortFlags: new Set(['-p', '--pid', '-P', '--pgid', '-u', '--uid']),
  },
  caffeinate: {
    flagsWithValue: new Set(['-t', '-w']),
  },
  taskset: {
    flagsWithValue: new Set(['-c', '--cpu-list']),
    positionalSkipCount: 1,
    skipPositionalUnlessFlags: new Set(['-c', '--cpu-list']),
    abortFlags: new Set(['-p', '--pid']),
  },
  chrt: {
    positionalSkipCount: 1,
    abortFlags: new Set(['-p', '--pid', '-m', '--max']),
  },
  xargs: {
    flagsWithValue: new Set([
      '-a',
      '--arg-file',
      '-d',
      '--delimiter',
      '-E',
      '-I',
      '-J',
      '-L',
      '--max-lines',
      '-n',
      '--max-args',
      '-P',
      '--max-procs',
      '-R',
      '-s',
      '--max-chars',
      '--process-slot-var',
    ]),
  },
};

const PS_VALUE_FLAGS = new Set([
  '-ep',
  '-w',
  '-if',
  '-of',
  '-wd',
  '-v',
  '-version',
  '-config',
]);

const PS_VALUE_FLAG_PREFIXES = [
  '-executionpolicy',
  '-windowstyle',
  '-inputformat',
  '-outputformat',
  '-workingdirectory',
  '-configurationname',
  '-settingsfile',
  '-custompipename',
];

const PS_BOOL_FLAGS = new Set([
  '-noprofile',
  '-nop',
  '-nologo',
  '-nol',
  '-noninteractive',
  '-noni',
  '-noexit',
  '-noe',
  '-sta',
  '-mta',
  '-login',
  '-l',
  '-interactive',
  '-i',
  '-noprofileloadtime',
]);

function normalizeWrapperExecutable(tokenValue: string): string {
  const slashIdx = Math.max(
    tokenValue.lastIndexOf('/'),
    tokenValue.lastIndexOf('\\'),
  );
  const base = tokenValue.slice(slashIdx + 1).toLowerCase();
  if (
    (base.endsWith('.exe') || base.endsWith('.cmd') || base.endsWith('.bat')) &&
    base !== 'cmd.exe' &&
    base !== 'powershell.exe' &&
    base !== 'pwsh.exe'
  ) {
    return base.slice(0, -4);
  }
  return base;
}

function isLeadingShellAssignment(rawToken: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(rawToken);
}

function getShortFlagChars(flags?: ReadonlySet<string>): Set<string> {
  const chars = new Set<string>();
  if (!flags) {
    return chars;
  }
  for (const flag of flags) {
    if (flag.length === 2 && flag[0] === '-') {
      chars.add(flag[1]);
    }
  }
  return chars;
}

function classifyShortFlagCluster(
  arg: string,
  shortValueChars: ReadonlySet<string>,
): { consumesNext: boolean; matchedChars: Set<string> } {
  const matchedChars = new Set<string>();
  for (let k = 1; k < arg.length; k++) {
    const ch = arg[k];
    matchedChars.add(ch);
    if (shortValueChars.has(ch)) {
      return { consumesNext: k === arg.length - 1, matchedChars };
    }
  }
  return { consumesNext: false, matchedChars };
}

function decodeEnvSplitString(splitArg: string): string {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < splitArg.length; i++) {
    const ch = splitArg[i];
    if (ch === '\\' && i + 1 < splitArg.length) {
      const next = splitArg[i + 1];
      if (inSingle) {
        if (next === "'" || next === '\\') {
          out += next;
          i++;
          continue;
        }
        out += ch;
        continue;
      }
      switch (next) {
        case '_':
          out += ' ';
          i++;
          continue;
        case 't':
          out += '\t';
          i++;
          continue;
        case 'n':
          out += '\n';
          i++;
          continue;
        case 'r':
          out += '\r';
          i++;
          continue;
        case 'f':
          out += '\f';
          i++;
          continue;
        case 'v':
          out += '\v';
          i++;
          continue;
        case 'c':
          return out;
        case '#':
        case '$':
        case "'":
        case '"':
        case '\\':
          out += next;
          i++;
          continue;
        default:
          out += ch;
          continue;
      }
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    if (
      !inSingle &&
      !inDouble &&
      ch === '#' &&
      (out.length === 0 || /\s/.test(out[out.length - 1]))
    ) {
      break;
    }
    out += ch;
  }
  return out;
}

function normalizePowerShellFlag(rawFlag: string): string {
  if (
    rawFlag.length > 0 &&
    (isPowerShellDash(rawFlag[0]) ||
      (rawFlag[0] === '/' && !rawFlag.slice(1).includes('/')))
  ) {
    return '-' + rawFlag.slice(1).toLowerCase();
  }
  return rawFlag.toLowerCase();
}

function isPowerShellCommandFlag(lowerFlag: string): boolean {
  return (
    lowerFlag.length >= 2 &&
    lowerFlag.startsWith('-c') &&
    '-command'.startsWith(lowerFlag)
  );
}

function isPowerShellFileFlag(lowerFlag: string): boolean {
  return (
    lowerFlag.length >= 2 &&
    lowerFlag.startsWith('-f') &&
    '-file'.startsWith(lowerFlag)
  );
}

function isPowerShellEncodedCommandFlag(lowerFlag: string): boolean {
  if (lowerFlag === '-ec') {
    return true;
  }
  return (
    lowerFlag.length >= 2 &&
    lowerFlag.startsWith('-e') &&
    '-encodedcommand'.startsWith(lowerFlag)
  );
}

function isPowerShellValueFlag(lowerFlag: string): boolean {
  if (PS_VALUE_FLAGS.has(lowerFlag)) {
    return true;
  }
  return (
    lowerFlag.length >= 3 &&
    PS_VALUE_FLAG_PREFIXES.some((full) => full.startsWith(lowerFlag))
  );
}

function isPowerShellBoolFlag(lowerFlag: string): boolean {
  if (PS_BOOL_FLAGS.has(lowerFlag)) {
    return true;
  }
  return (
    lowerFlag.length >= 4 &&
    ('-noprofile'.startsWith(lowerFlag) ||
      '-nologo'.startsWith(lowerFlag) ||
      '-noninteractive'.startsWith(lowerFlag) ||
      '-noexit'.startsWith(lowerFlag) ||
      '-login'.startsWith(lowerFlag) ||
      '-interactive'.startsWith(lowerFlag))
  );
}

function decodePowerShellEncodedCommand(encoded: string): {
  decoded: string | null;
  uninspectable: boolean;
} {
  const cleaned = encoded.replace(/\s+/g, '');
  if (!cleaned) {
    return { decoded: null, uninspectable: false };
  }
  if (cleaned.length > 65_536) {
    return { decoded: null, uninspectable: true };
  }
  if (!/^[A-Za-z0-9+/]+=*$/.test(cleaned)) {
    return { decoded: null, uninspectable: false };
  }
  try {
    const buf = Buffer.from(cleaned, 'base64');
    if (buf.length < 2) {
      return { decoded: null, uninspectable: false };
    }
    const decoded = buf.toString('utf16le').replace(/\0+$/, '').trim();
    return { decoded: decoded || null, uninspectable: false };
  } catch {
    return { decoded: null, uninspectable: false };
  }
}

function decodeAnsiCEscape(
  text: string,
  index: number,
): { char: string; nextIndex: number } {
  const esc = text[index];
  switch (esc) {
    case 'a':
      return { char: '\x07', nextIndex: index + 1 };
    case 'b':
      return { char: '\b', nextIndex: index + 1 };
    case 'e':
    case 'E':
      return { char: '\x1b', nextIndex: index + 1 };
    case 'f':
      return { char: '\f', nextIndex: index + 1 };
    case 'n':
      return { char: '\n', nextIndex: index + 1 };
    case 'r':
      return { char: '\r', nextIndex: index + 1 };
    case 't':
      return { char: '\t', nextIndex: index + 1 };
    case 'v':
      return { char: '\v', nextIndex: index + 1 };
    case '\\':
    case "'":
    case '"':
    case '?':
      return { char: esc, nextIndex: index + 1 };
    case 'x': {
      let hexEnd = index + 1;
      while (
        hexEnd < text.length &&
        hexEnd < index + 3 &&
        /[0-9a-fA-F]/.test(text[hexEnd])
      ) {
        hexEnd++;
      }
      if (hexEnd > index + 1) {
        return {
          char: String.fromCharCode(
            parseInt(text.slice(index + 1, hexEnd), 16),
          ),
          nextIndex: hexEnd,
        };
      }
      return { char: '\\x', nextIndex: index + 1 };
    }
    case 'u':
    case 'U': {
      const maxDigits = esc === 'u' ? 4 : 8;
      let hexEnd = index + 1;
      while (
        hexEnd < text.length &&
        hexEnd < index + 1 + maxDigits &&
        /[0-9a-fA-F]/.test(text[hexEnd])
      ) {
        hexEnd++;
      }
      if (hexEnd > index + 1) {
        const code = parseInt(text.slice(index + 1, hexEnd), 16);
        if (code <= 0x10ffff) {
          return { char: String.fromCodePoint(code), nextIndex: hexEnd };
        }
      }
      return { char: '\\' + esc, nextIndex: index + 1 };
    }
    default: {
      if (esc >= '0' && esc <= '7') {
        let octEnd = index;
        while (
          octEnd < text.length &&
          octEnd < index + 3 &&
          text[octEnd] >= '0' &&
          text[octEnd] <= '7'
        ) {
          octEnd++;
        }
        return {
          char: String.fromCharCode(
            parseInt(text.slice(index, octEnd), 8) & 0xff,
          ),
          nextIndex: octEnd,
        };
      }
      return { char: '\\' + esc, nextIndex: index + 1 };
    }
  }
}

function splitShellSegmentsForWrapperInspection(
  command: string,
  shell: ShellType,
): string[] {
  const segments: string[] = [];
  let start = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  const pushSegment = (end: number) => {
    let seg = trimShellCommand(command.slice(start, end), shell);
    while (
      seg.length >= 2 &&
      ((seg.startsWith('(') && seg.endsWith(')')) ||
        (seg.startsWith('{') && seg.endsWith('}')))
    ) {
      seg = trimShellCommand(seg.slice(1, -1), shell);
    }
    if (seg) {
      segments.push(seg);
    }
  };

  const hasLaterQuote = (
    fromIndex: number,
    predicate: (c: string | undefined) => boolean,
  ): boolean => {
    for (let k = fromIndex; k < command.length; k++) {
      if (predicate(command[k])) {
        return true;
      }
    }
    return false;
  };

  let inSmartSingleQuote = false;
  let inSmartDoubleQuote = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (inSmartSingleQuote) {
      if (isPowerShellSingleQuote(ch)) {
        inSmartSingleQuote = false;
      }
      continue;
    }
    if (inSmartDoubleQuote) {
      if (isPowerShellDoubleQuote(ch)) {
        inSmartDoubleQuote = false;
      }
      continue;
    }
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (inSingleQuote) {
      continue;
    }
    if (
      shell === 'powershell' &&
      !inDoubleQuote &&
      isPowerShellSingleQuote(ch) &&
      hasLaterQuote(i + 1, isPowerShellSingleQuote)
    ) {
      inSmartSingleQuote = true;
      continue;
    }
    if (
      shell === 'powershell' &&
      !inDoubleQuote &&
      isPowerShellDoubleQuote(ch) &&
      hasLaterQuote(i + 1, isPowerShellDoubleQuote)
    ) {
      inSmartDoubleQuote = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      if (inDoubleQuote) {
        const next = command[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          i++;
        }
      } else {
        i++;
      }
      continue;
    }
    if (!inDoubleQuote) {
      if (shell === 'powershell' && ch === '<' && command[i + 1] === '#') {
        const closeIdx = command.indexOf('#>', i + 2);
        if (closeIdx === -1) {
          break;
        }
        i = closeIdx + 1;
        continue;
      }
      if (
        ch === '#' &&
        (i === start ||
          (shell === 'bash'
            ? isUnescapedBashCommentPrefix(command, i - 1)
            : /\s/.test(command[i - 1])))
      ) {
        pushSegment(i);
        const nlIdx = command.indexOf('\n', i + 1);
        if (nlIdx === -1) {
          start = command.length;
          break;
        }
        i = nlIdx;
        start = nlIdx + 1;
        continue;
      }
      if (
        ch === ';' ||
        (ch === '|' && (i === 0 || command[i - 1] !== '>')) ||
        ch === '&' ||
        ch === '\n' ||
        // Bash doesn't end a command at a carriage return.
        (shell !== 'bash' && ch === '\r')
      ) {
        pushSegment(i);
        start = i + 1;
      }
    }
  }

  if (start < command.length) {
    pushSegment(command.length);
  }
  return segments;
}

function collectAstCommandSegments(command: string): string[] | null {
  if (!bashLanguage) {
    return null;
  }
  const tree = parseCommandTree(command);
  if (!tree) {
    return null;
  }
  try {
    if (
      tree.rootNode.hasError ||
      hasBashBoundaryMismatch(tree.rootNode, command)
    ) {
      return null;
    }
    const extractNodeTextWithoutHeredocs = (node: Node): string => {
      let out = '';
      let cursor = node.startIndex;
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (
          !child ||
          (child.type !== 'heredoc_redirect' &&
            child.type !== 'herestring_redirect' &&
            child.type !== 'comment')
        ) {
          continue;
        }
        if (child.startIndex > cursor) {
          out += command.slice(cursor, child.startIndex);
        }
        cursor = Math.max(cursor, child.endIndex);
      }
      if (cursor < node.endIndex) {
        out += command.slice(cursor, node.endIndex);
      }
      return trimBashBlanks(out);
    };

    const segments: string[] = [];
    const stack: Node[] = [tree.rootNode];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current.type === 'redirected_statement') {
        const body = current.childForFieldName('body');
        if (body?.type === 'command') {
          const text = extractNodeTextWithoutHeredocs(current);
          if (text) {
            segments.push(text);
          }
        }
      } else if (
        current.type === 'command' &&
        current.parent?.type !== 'redirected_statement'
      ) {
        const text = extractNodeTextWithoutHeredocs(current);
        if (text) {
          segments.push(text);
        }
      }
      for (let i = current.childCount - 1; i >= 0; i--) {
        const child = current.child(i);
        if (child) {
          stack.push(child);
        }
      }
    }
    return segments.length > 0 ? segments : null;
  } finally {
    tree.delete();
  }
}

function isStandaloneRedirectionOp(raw: string): boolean {
  return /^(?:\d+|&)?(?:>>?|>\||<<?<?|<>|>&|<&)$/.test(raw);
}

function isAttachedRedirectionToken(raw: string): boolean {
  if (raw.startsWith('<(') || raw.startsWith('>(')) {
    return false;
  }
  if (isStandaloneRedirectionOp(raw)) {
    return false;
  }
  return /^(?:\d+|&)?(?:>>?|>\||<<?<?|<>|>&|<&)[^\t\n ]+/.test(raw);
}

function tokenizeForWrapperInspection(
  segment: string,
  shell?: ShellType,
): WrapperWordToken[] {
  const rawTokens: WrapperWordToken[] = [];
  let i = 0;
  const len = segment.length;
  const shellType = shell ?? getShellConfiguration().shell;
  const isPosixShell = shellType === 'bash';
  // Bash splits words only at spaces, tabs, and newlines.
  const wordSeparator = isPosixShell ? WHITESPACE : /\s/;

  const hasLaterQuote = (
    fromIndex: number,
    predicate: (c: string | undefined) => boolean,
  ): boolean => {
    for (let k = fromIndex; k < len; k++) {
      if (predicate(segment[k])) {
        return true;
      }
    }
    return false;
  };

  while (i < len) {
    while (
      i < len &&
      (wordSeparator.test(segment[i]) ||
        (isPosixShell && segment[i] === '\\' && segment[i + 1] === '\n'))
    ) {
      // Bash removes an unquoted backslash-newline pair, so it doesn't start
      // a word.
      i += segment[i] === '\\' ? 2 : 1;
    }
    if (i >= len || segment[i] === '#') {
      break;
    }
    if (
      shellType === 'powershell' &&
      segment[i] === '<' &&
      segment[i + 1] === '#'
    ) {
      const closeIdx = segment.indexOf('#>', i + 2);
      if (closeIdx === -1) {
        break;
      }
      i = closeIdx + 2;
      continue;
    }

    const startIndex = i;
    let value = '';
    let quoted = false;
    let inSingleQuote = false;
    let inSmartSingleQuote = false;
    let inDoubleQuote = false;
    let inSmartDoubleQuote = false;

    while (i < len) {
      const ch = segment[i];
      if (
        !inSingleQuote &&
        !inSmartSingleQuote &&
        !inDoubleQuote &&
        !inSmartDoubleQuote &&
        wordSeparator.test(ch)
      ) {
        break;
      }
      if (inSmartSingleQuote) {
        if (isPowerShellSingleQuote(ch)) {
          if (i + 1 < len && isPowerShellSingleQuote(segment[i + 1])) {
            value += ch;
            i += 2;
            continue;
          }
          inSmartSingleQuote = false;
          i++;
          continue;
        }
        value += ch;
        i++;
        continue;
      }
      if (inSmartDoubleQuote) {
        if (isPowerShellDoubleQuote(ch)) {
          if (i + 1 < len && isPowerShellDoubleQuote(segment[i + 1])) {
            value += '"';
            i += 2;
            continue;
          }
          inSmartDoubleQuote = false;
          i++;
          continue;
        }
        value += ch;
        i++;
        continue;
      }
      if (
        !inSingleQuote &&
        !inDoubleQuote &&
        ch === '$' &&
        segment[i + 1] === "'"
      ) {
        quoted = true;
        i += 2;
        while (i < len && segment[i] !== "'") {
          if (segment[i] === '\\' && i + 1 < len) {
            const decoded = decodeAnsiCEscape(segment, i + 1);
            value += decoded.char;
            i = decoded.nextIndex;
          } else {
            value += segment[i];
            i++;
          }
        }
        if (i < len && segment[i] === "'") {
          i++;
        }
        continue;
      }
      if (
        !inSingleQuote &&
        !inDoubleQuote &&
        ch === '$' &&
        segment[i + 1] === '"'
      ) {
        quoted = true;
        inDoubleQuote = true;
        i += 2;
        continue;
      }
      if (ch === "'" && !inDoubleQuote) {
        inSingleQuote = !inSingleQuote;
        quoted = true;
        i++;
        continue;
      }
      if (ch === '"' && !inSingleQuote) {
        inDoubleQuote = !inDoubleQuote;
        quoted = true;
        i++;
        continue;
      }
      if (inSingleQuote) {
        value += ch;
        i++;
        continue;
      }
      if (
        shellType === 'powershell' &&
        !inDoubleQuote &&
        isPowerShellSingleQuote(ch) &&
        hasLaterQuote(i + 1, isPowerShellSingleQuote)
      ) {
        inSmartSingleQuote = true;
        quoted = true;
        i++;
        continue;
      }
      if (
        shellType === 'powershell' &&
        !inDoubleQuote &&
        isPowerShellDoubleQuote(ch) &&
        hasLaterQuote(i + 1, isPowerShellDoubleQuote)
      ) {
        inSmartDoubleQuote = true;
        quoted = true;
        i++;
        continue;
      }
      if (ch === '\\' && i + 1 < len) {
        const next = segment[i + 1];
        if (inDoubleQuote) {
          if (
            next === '"' ||
            next === '\\' ||
            next === '$' ||
            next === '`' ||
            next === '\n'
          ) {
            if (next !== '\n') {
              value += next;
            }
            i += 2;
            continue;
          }
          value += ch;
          i++;
          continue;
        }
        // Bash removes an unquoted backslash-newline pair before it splits
        // words.
        if (isPosixShell && next === '\n') {
          i += 2;
          continue;
        }
        const isWindowsDrivePath = /^[A-Za-z]:/.test(value);
        const isWindowsPathContext = !isPosixShell;
        const isPathSafeChar = /[A-Za-z0-9._\-/\\]/.test(next);
        value +=
          (isWindowsDrivePath || isWindowsPathContext) && isPathSafeChar
            ? ch + next
            : next;
        i += 2;
        continue;
      }
      value += ch;
      i++;
    }

    const raw = segment.slice(startIndex, i);
    // A backslash-newline pair before a blank leaves no word.
    if (quoted || value.length > 0) {
      rawTokens.push({ raw, value, quoted, startIndex, endIndex: i });
    }
  }

  // Strip unquoted POSIX redirections so leading or mid-command redirections
  // cannot blind wrapper unwrapping.
  const tokens: WrapperWordToken[] = [];
  for (let idx = 0; idx < rawTokens.length; idx++) {
    const tok = rawTokens[idx];
    if (!tok.quoted && isStandaloneRedirectionOp(tok.raw)) {
      idx++;
      continue;
    }
    if (isAttachedRedirectionToken(tok.raw)) {
      continue;
    }
    tokens.push(tok);
  }
  return tokens;
}

function inspectSegmentWrappersAndExecutable(
  segment: string,
  shell?: ShellType,
): {
  executable: string | null;
  wrappers: ExtractedShellWrapperPayload[];
} {
  const tokens = tokenizeForWrapperInspection(segment, shell);
  if (tokens.length === 0) {
    return { executable: null, wrappers: [] };
  }

  const results: ExtractedShellWrapperPayload[] = [];
  let idx = 0;

  while (
    idx < tokens.length &&
    !tokens[idx].quoted &&
    LEADING_SHELL_KEYWORDS.has(tokens[idx].value)
  ) {
    idx++;
  }

  // Iteratively peel environment assignments and transparent prefix utilities.
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (isLeadingShellAssignment(tok.raw)) {
      idx++;
      continue;
    }

    const baseName = normalizeWrapperExecutable(tok.value);

    if (baseName === 'env') {
      idx++;
      let splitStringHandled = false;
      while (idx < tokens.length) {
        const arg = tokens[idx];
        if (isEnvAssignmentToken(arg.value)) {
          idx++;
          continue;
        }
        if (arg.value === '--') {
          idx++;
          break;
        }
        if (arg.value === '-') {
          idx++;
          continue;
        }
        const pushEnvSplitPayload = (
          splitArg: string,
          nextTokenIdx: number,
        ) => {
          const decodedSplit = trimBashBlanks(decodeEnvSplitString(splitArg));
          const tail = tokens
            .slice(nextTokenIdx)
            .map((t) => t.raw)
            .join(' ');
          const combined = [decodedSplit, tail].filter(Boolean).join(' ');
          if (combined) {
            results.push({ command: combined, shell: 'bash' });
          }
        };
        if (arg.value === '-S' || arg.value === '--split-string') {
          if (idx + 1 < tokens.length) {
            pushEnvSplitPayload(tokens[idx + 1].value, idx + 2);
          }
          splitStringHandled = true;
          break;
        }
        if (arg.value.startsWith('--split-string=')) {
          pushEnvSplitPayload(
            arg.value.slice('--split-string='.length),
            idx + 1,
          );
          splitStringHandled = true;
          break;
        }
        if (arg.value.startsWith('-S') && arg.value.length > 2) {
          pushEnvSplitPayload(arg.value.slice(2), idx + 1);
          splitStringHandled = true;
          break;
        }
        if (ENV_FLAGS_WITH_VALUE.has(arg.value)) {
          idx += 2;
          continue;
        }
        if (arg.value.startsWith('-')) {
          if (!arg.value.startsWith('--') && arg.value.length > 2) {
            const sPos = arg.value.indexOf('S', 1);
            if (sPos !== -1) {
              const beforeS = arg.value.slice(1, sPos);
              const hasEarlierValueOpt = Array.from(beforeS).some((c) =>
                ENV_SHORT_VALUE_CHARS.has(c),
              );
              if (!hasEarlierValueOpt) {
                const remainder = arg.value.slice(sPos + 1).trim();
                if (remainder) {
                  pushEnvSplitPayload(remainder, idx + 1);
                } else if (idx + 1 < tokens.length) {
                  pushEnvSplitPayload(tokens[idx + 1].value, idx + 2);
                }
                splitStringHandled = true;
                break;
              }
            }
            const { consumesNext } = classifyShortFlagCluster(
              arg.value,
              ENV_SHORT_VALUE_CHARS,
            );
            idx += consumesNext ? 2 : 1;
            continue;
          }
          idx++;
          continue;
        }
        break;
      }
      if (splitStringHandled) {
        return { executable: null, wrappers: results };
      }
      continue;
    }

    if (baseName === 'watch') {
      idx++;
      let execMode = false;
      while (idx < tokens.length) {
        const arg = tokens[idx].value;
        if (arg === '--') {
          idx++;
          break;
        }
        if (arg === '-x' || arg === '--exec') {
          execMode = true;
          idx++;
          continue;
        }
        if (arg === '-n' || arg === '--interval') {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          if (!arg.startsWith('--') && arg.length > 2) {
            const { consumesNext, matchedChars } = classifyShortFlagCluster(
              arg,
              WATCH_SHORT_VALUE_CHARS,
            );
            if (matchedChars.has('x')) {
              execMode = true;
            }
            idx += consumesNext ? 2 : 1;
            continue;
          }
          idx++;
          continue;
        }
        break;
      }
      if (execMode) {
        continue;
      }
      if (idx < tokens.length) {
        const joined = trimBashBlanks(
          tokens
            .slice(idx)
            .map((t) => t.value)
            .join(' '),
        );
        if (joined) {
          results.push({ command: joined, shell: 'bash' });
        }
      }
      return { executable: null, wrappers: results };
    }

    const spec = Object.prototype.hasOwnProperty.call(
      PREFIX_UTILITY_SPECS,
      baseName,
    )
      ? PREFIX_UTILITY_SPECS[baseName]
      : undefined;
    if (spec) {
      idx++;
      let skipPositionalSuppressed = false;
      const shortValueChars = getShortFlagChars(spec.flagsWithValue);
      const shortSkipUnlessChars = getShortFlagChars(
        spec.skipPositionalUnlessFlags,
      );
      while (idx < tokens.length) {
        const argTok = tokens[idx];
        const arg = argTok.value;
        if (spec.acceptsEnvAssignments && isEnvAssignmentToken(arg)) {
          idx++;
          continue;
        }
        if (arg === '--') {
          idx++;
          break;
        }
        if (spec.abortFlags?.has(arg)) {
          return { executable: null, wrappers: results };
        }
        if (
          spec.skipPositionalUnlessFlags &&
          (spec.skipPositionalUnlessFlags.has(arg) ||
            Array.from(spec.skipPositionalUnlessFlags).some((f) =>
              arg.startsWith(`${f}=`),
            ))
        ) {
          skipPositionalSuppressed = true;
        }
        if (spec.flagsWithValue?.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          if (!arg.startsWith('--') && arg.length > 2) {
            const { consumesNext, matchedChars } = classifyShortFlagCluster(
              arg,
              shortValueChars,
            );
            if (
              spec.abortShortChars &&
              Array.from(matchedChars).some((c) => spec.abortShortChars!.has(c))
            ) {
              return { executable: null, wrappers: results };
            }
            if (
              Array.from(matchedChars).some((c) => shortSkipUnlessChars.has(c))
            ) {
              skipPositionalSuppressed = true;
            }
            idx += consumesNext ? 2 : 1;
            continue;
          }
          if (
            spec.abortShortChars &&
            !arg.startsWith('--') &&
            arg.length === 2 &&
            spec.abortShortChars.has(arg[1])
          ) {
            return { executable: null, wrappers: results };
          }
          idx++;
          continue;
        }
        break;
      }
      if (spec.positionalSkipCount && !skipPositionalSuppressed) {
        idx = Math.min(idx + spec.positionalSkipCount, tokens.length);
      }
      continue;
    }

    break;
  }

  if (idx >= tokens.length) {
    return { executable: null, wrappers: results };
  }

  const exeBase = normalizeWrapperExecutable(tokens[idx].value);

  // 1. POSIX / Unix shell wrappers: sh, bash, zsh, dash, ksh, fish, etc.
  if (POSIX_WRAPPER_SHELLS.has(exeBase)) {
    let sawCommandFlag = false;
    let j = idx + 1;
    while (j < tokens.length) {
      const arg = tokens[j];
      if (arg.value === '--' || arg.value === '-') {
        j++;
        break;
      }
      if (exeBase === 'fish') {
        if (
          arg.value.startsWith('--command=') ||
          arg.value.startsWith('--init-command=')
        ) {
          const eqIdx = arg.value.indexOf('=');
          const script = trimBashBlanks(arg.value.slice(eqIdx + 1));
          if (script) {
            results.push({ command: script, shell: 'bash' });
          }
          j++;
          continue;
        }
        if (
          arg.value === '-c' ||
          arg.value === '--command' ||
          arg.value === '-C' ||
          arg.value === '--init-command'
        ) {
          if (j + 1 < tokens.length) {
            const script = trimBashBlanks(tokens[j + 1].value);
            if (script) {
              results.push({ command: script, shell: 'bash' });
            }
          }
          j += 2;
          continue;
        }
      }
      if (arg.value.startsWith('--')) {
        j += arg.value === '--rcfile' || arg.value === '--init-file' ? 2 : 1;
        continue;
      }
      if (
        (arg.value.startsWith('-') || arg.value.startsWith('+')) &&
        arg.value.length > 1 &&
        /^[+-][a-zA-Z]+$/.test(arg.value)
      ) {
        const flagChars = arg.value.slice(1);
        if (flagChars.includes('c')) {
          sawCommandFlag = true;
        }
        const optArgsCount = Array.from(flagChars).filter(
          (c) => c === 'o' || c === 'O',
        ).length;
        j += 1 + optArgsCount;
        continue;
      }
      break;
    }

    if (sawCommandFlag && j < tokens.length) {
      const script = trimBashBlanks(tokens[j].value);
      if (script) {
        results.push({ command: script, shell: 'bash' });
      }
    }
    return { executable: exeBase, wrappers: results };
  }

  // 2. Shell eval builtin.
  if (exeBase === 'eval') {
    let j = idx + 1;
    if (j < tokens.length && tokens[j].value === '--') {
      j++;
    }
    if (j < tokens.length) {
      const script = trimBashBlanks(
        tokens
          .slice(j)
          .map((t) => t.value)
          .join(' '),
      );
      if (script) {
        results.push({ command: script, shell: 'bash' });
      }
    }
    return { executable: exeBase, wrappers: results };
  }

  // 3. Windows cmd / cmd.exe wrappers (/c, /k, /r and pre-switches).
  if (exeBase === 'cmd' || exeBase === 'cmd.exe') {
    let j = idx + 1;
    while (j < tokens.length) {
      const arg = tokens[j];
      const lower = arg.value.toLowerCase();
      if (lower === '/c' || lower === '/k' || lower === '/r') {
        const rawRemainder = segment.slice(arg.endIndex).trim();
        if (rawRemainder) {
          const unwrapped = unwrapCmdCommandArg(rawRemainder);
          const candidate = (
            unwrapped !== null
              ? unwrapped
              : j + 1 < tokens.length
                ? tokens
                    .slice(j + 1)
                    .map((t) => t.value)
                    .join(' ')
                : rawRemainder
          ).trim();
          if (candidate) {
            results.push({ command: candidate, shell: 'cmd' });
          }
        }
        return { executable: exeBase, wrappers: results };
      }
      if (
        (lower.startsWith('/c') ||
          lower.startsWith('/k') ||
          lower.startsWith('/r')) &&
        arg.raw.length > 2 &&
        !/^[a-z]/i.test(arg.raw[2])
      ) {
        const rawRemainder = segment.slice(arg.startIndex + 2).trim();
        if (rawRemainder) {
          const unwrapped = unwrapCmdCommandArg(rawRemainder);
          const joinedTail = [
            arg.value.slice(2),
            ...tokens.slice(j + 1).map((t) => t.value),
          ]
            .filter(Boolean)
            .join(' ');
          const candidate = (unwrapped ?? joinedTail).trim();
          if (candidate) {
            results.push({ command: candidate, shell: 'cmd' });
          }
        }
        return { executable: exeBase, wrappers: results };
      }
      if (/^\/[a-z](?::\S+)?$/i.test(arg.value)) {
        j++;
        continue;
      }
      break;
    }
    return { executable: exeBase, wrappers: results };
  }

  // 4. PowerShell / pwsh wrappers (-Command/-c/-com..., /c, default -Command,
  // and -EncodedCommand).
  if (
    exeBase === 'powershell' ||
    exeBase === 'powershell.exe' ||
    exeBase === 'pwsh' ||
    exeBase === 'pwsh.exe'
  ) {
    const extractPowerShellRemainder = (
      rawRemainder: string,
      tailTokens: WrapperWordToken[],
    ) => {
      if (!rawRemainder) {
        return;
      }
      let candidate = unwrapPowerShellCommandArg(rawRemainder);
      if (candidate === null && tailTokens.length > 0) {
        candidate = tailTokens
          .map((t) => unwrapPowerShellCommandArg(t.raw) ?? t.value)
          .join(' ');
      }
      const trimmedCandidate = candidate?.trim();
      if (trimmedCandidate) {
        results.push({ command: trimmedCandidate, shell: 'powershell' });
      }
    };

    let j = idx + 1;
    while (j < tokens.length) {
      const arg = tokens[j];
      const lowerFlag = normalizePowerShellFlag(arg.value);
      const colonIdx = lowerFlag.indexOf(':');
      const flagName =
        colonIdx !== -1 ? lowerFlag.slice(0, colonIdx) : lowerFlag;
      const attachedValue =
        colonIdx !== -1 ? arg.value.slice(colonIdx + 1) : undefined;

      if (isPowerShellFileFlag(flagName)) {
        return { executable: exeBase, wrappers: results };
      }
      if (isPowerShellCommandFlag(flagName)) {
        const rawRemainder =
          attachedValue !== undefined
            ? [attachedValue, segment.slice(arg.endIndex).trim()]
                .filter(Boolean)
                .join(' ')
            : segment.slice(arg.endIndex).trim();
        const tailTokens =
          attachedValue !== undefined
            ? [
                {
                  raw: attachedValue,
                  value: attachedValue,
                  quoted: false,
                  startIndex: arg.startIndex + colonIdx + 1,
                  endIndex: arg.endIndex,
                },
                ...tokens.slice(j + 1),
              ]
            : tokens.slice(j + 1);
        extractPowerShellRemainder(rawRemainder, tailTokens);
        return { executable: exeBase, wrappers: results };
      }
      if (isPowerShellEncodedCommandFlag(flagName)) {
        const encodedArg =
          attachedValue !== undefined
            ? attachedValue
            : j + 1 < tokens.length
              ? tokens[j + 1].value
              : undefined;
        if (encodedArg !== undefined) {
          const { decoded, uninspectable } =
            decodePowerShellEncodedCommand(encodedArg);
          if (uninspectable) {
            results.push({
              command: '',
              shell: 'powershell',
              uninspectable: true,
            });
          } else if (decoded) {
            results.push({ command: decoded, shell: 'powershell' });
          }
        }
        return { executable: exeBase, wrappers: results };
      }
      if (isPowerShellValueFlag(flagName)) {
        j += attachedValue !== undefined ? 1 : 2;
        continue;
      }
      if (isPowerShellBoolFlag(flagName)) {
        j++;
        continue;
      }
      break;
    }

    // Windows PowerShell (`powershell` / `powershell.exe`) defaults to -Command
    // when positional arguments are passed without -File or -Command.
    if (
      (exeBase === 'powershell' || exeBase === 'powershell.exe') &&
      j < tokens.length &&
      tokens[j].value !== '-'
    ) {
      const remainingTokens = tokens.slice(j);
      const isSingleScriptPath =
        remainingTokens.length === 1 &&
        /^[^\s;&|$()`'"]+\.ps1$/i.test(remainingTokens[0].value);
      if (!isSingleScriptPath) {
        const rawRemainder = segment.slice(tokens[j].startIndex).trim();
        extractPowerShellRemainder(rawRemainder, remainingTokens);
      }
    }
  }

  return { executable: exeBase, wrappers: results };
}

function extractWrappersFromSegment(
  segment: string,
  shell?: ShellType,
): ExtractedShellWrapperPayload[] {
  return inspectSegmentWrappersAndExecutable(segment, shell).wrappers;
}

function hasLaterQuoteChar(
  text: string,
  fromIndex: number,
  predicate: (c: string | undefined) => boolean,
): boolean {
  for (let k = fromIndex; k < text.length; k++) {
    if (predicate(text[k])) {
      return true;
    }
  }
  return false;
}

function findMatchingDelimiter(
  text: string,
  openIdx: number,
  openChar: string,
  closeChar: string,
  shell: ShellType,
): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inSmartSingle = false;
  let inSmartDouble = false;

  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (inSmartSingle) {
      if (isPowerShellSingleQuote(ch)) {
        inSmartSingle = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (shell === 'powershell' && ch === '`' && i + 1 < text.length) {
      i++;
      continue;
    }
    if (inSmartDouble) {
      if (isPowerShellDoubleQuote(ch)) {
        inSmartDouble = false;
      }
      continue;
    }
    if (shell === 'bash' && ch === '\\' && i + 1 < text.length) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (
      shell === 'powershell' &&
      !inDouble &&
      isPowerShellSingleQuote(ch) &&
      hasLaterQuoteChar(text, i + 1, isPowerShellSingleQuote)
    ) {
      inSmartSingle = true;
      continue;
    }
    if (
      shell === 'powershell' &&
      !inDouble &&
      isPowerShellDoubleQuote(ch) &&
      hasLaterQuoteChar(text, i + 1, isPowerShellDoubleQuote)
    ) {
      inSmartDouble = true;
      continue;
    }
    if (!inDouble) {
      if (ch === openChar) {
        depth++;
      } else if (ch === closeChar) {
        depth--;
        if (depth === 0) {
          return i;
        }
      }
    }
  }
  return -1;
}

/**
 * Extracts embedded command blocks (`$(...)`, `@(...)`, `<(...)`, `>(...)`,
 * backticks, and unquoted `{ ... }` / `( ... )`) when tree-sitter-bash AST
 * decomposition is unavailable (e.g. PowerShell/cmd payloads or parse fallback).
 */
function extractEmbeddedCommandBlocks(
  command: string,
  shell: ShellType,
): string[] {
  const blocks: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let inSmartSingle = false;
  let inSmartDouble = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (inSmartSingle) {
      if (isPowerShellSingleQuote(ch)) {
        inSmartSingle = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (shell === 'powershell' && ch === '`' && i + 1 < command.length) {
      i++;
      continue;
    }
    if (shell === 'bash' && ch === '\\' && i + 1 < command.length) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble && !inSmartDouble) {
      inSingle = true;
      continue;
    }
    if (ch === '"' && !inSingle && !inSmartDouble) {
      inDouble = !inDouble;
      continue;
    }
    if (
      shell === 'powershell' &&
      !inDouble &&
      !inSmartDouble &&
      isPowerShellSingleQuote(ch) &&
      hasLaterQuoteChar(command, i + 1, isPowerShellSingleQuote)
    ) {
      inSmartSingle = true;
      continue;
    }
    if (shell === 'powershell' && !inDouble && isPowerShellDoubleQuote(ch)) {
      if (inSmartDouble) {
        inSmartDouble = false;
        continue;
      }
      if (hasLaterQuoteChar(command, i + 1, isPowerShellDoubleQuote)) {
        inSmartDouble = true;
        continue;
      }
    }
    const inAnyDouble = inDouble || inSmartDouble;
    if (
      shell === 'powershell' &&
      !inAnyDouble &&
      ch === '<' &&
      command[i + 1] === '#'
    ) {
      const closeIdx = command.indexOf('#>', i + 2);
      if (closeIdx === -1) {
        break;
      }
      i = closeIdx + 1;
      continue;
    }
    if (
      !inAnyDouble &&
      ch === '#' &&
      (i === 0 ||
        (shell === 'bash'
          ? isUnescapedBashCommentPrefix(command, i - 1)
          : /\s/.test(command[i - 1])))
    ) {
      const nlIdx = command.indexOf('\n', i + 1);
      if (nlIdx === -1) {
        break;
      }
      i = nlIdx;
      continue;
    }

    const next = command[i + 1];
    if (
      (ch === '$' && next === '(') ||
      (shell === 'powershell' && !inAnyDouble && ch === '@' && next === '(') ||
      (!inAnyDouble && (ch === '<' || ch === '>') && next === '(')
    ) {
      const closeIdx = findMatchingDelimiter(command, i + 1, '(', ')', shell);
      if (closeIdx !== -1) {
        const inner = trimShellCommand(command.slice(i + 2, closeIdx), shell);
        if (inner) {
          blocks.push(inner);
        }
        i = closeIdx;
        continue;
      }
    }

    if (shell !== 'powershell' && ch === '`') {
      let endIdx = i + 1;
      while (endIdx < command.length) {
        if (command[endIdx] === '\\' && endIdx + 1 < command.length) {
          endIdx += 2;
          continue;
        }
        if (command[endIdx] === '`') {
          break;
        }
        endIdx++;
      }
      if (endIdx < command.length && command[endIdx] === '`') {
        const inner = trimShellCommand(command.slice(i + 1, endIdx), shell);
        if (inner) {
          blocks.push(inner);
        }
        i = endIdx;
        continue;
      }
    }

    if (!inAnyDouble && (ch === '{' || ch === '(')) {
      // Skip variable expansion `${...}`
      if (ch === '{' && i > 0 && command[i - 1] === '$') {
        continue;
      }
      const closeChar = ch === '{' ? '}' : ')';
      const closeIdx = findMatchingDelimiter(command, i, ch, closeChar, shell);
      if (closeIdx !== -1) {
        const inner = trimShellCommand(command.slice(i + 1, closeIdx), shell);
        if (inner) {
          blocks.push(inner);
        }
        i = closeIdx;
      }
    }
  }

  return blocks;
}

function commandInvokesExecutableInternal(
  command: string,
  targetExecutables: ReadonlySet<string>,
  shell: ShellType,
  depth: number,
  visited: Set<string>,
): boolean {
  const trimmed = trimShellCommand(command, shell);
  if (!trimmed) {
    return false;
  }
  if (depth > MAX_SHELL_WRAPPER_DEPTH) {
    return true;
  }
  const stateKey = `${shell}:${trimmed}`;
  if (visited.has(stateKey)) {
    return false;
  }
  if (visited.size >= MAX_WRAPPER_DETECTION_STATES) {
    return true;
  }
  visited.add(stateKey);

  const astSegments =
    shell === 'bash' ? collectAstCommandSegments(trimmed) : null;
  const segments =
    astSegments ?? splitShellSegmentsForWrapperInspection(trimmed, shell);

  for (const segment of segments) {
    const { executable, wrappers } = inspectSegmentWrappersAndExecutable(
      segment,
      shell,
    );
    if (executable && targetExecutables.has(executable)) {
      return true;
    }
    for (const payload of wrappers) {
      if (payload.uninspectable) {
        return true;
      }
      if (
        commandInvokesExecutableInternal(
          payload.command,
          targetExecutables,
          payload.shell,
          depth + 1,
          visited,
        )
      ) {
        return true;
      }
    }
  }

  if (astSegments === null) {
    for (const block of extractEmbeddedCommandBlocks(trimmed, shell)) {
      if (
        commandInvokesExecutableInternal(
          block,
          targetExecutables,
          shell,
          depth + 1,
          visited,
        )
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Checks whether a shell command invokes any of the specified executables
 * (matched by normalized basename, e.g. `'git'`), inspecting compound segments,
 * leading shell keywords, env assignments, prefix utilities, and recursively
 * unwrapped shell payloads. Fails closed when nesting exceeds the depth limit
 * or contains an uninspectable payload.
 */
export function commandInvokesExecutable(
  command: string,
  targetExecutables: ReadonlySet<string>,
): boolean {
  const shell = getShellConfiguration().shell;
  return commandInvokesExecutableInternal(
    command,
    targetExecutables,
    shell,
    0,
    new Set<string>(),
  );
}

/**
 * Extracts inner shell command payloads wrapped by prefix utilities (such as
 * `env`, `nice`, `timeout`, `nohup`, `setsid`, `sudo`, `xargs`) and shell
 * invocations (`sh`/`bash`/`zsh`/`fish` with `-c` and arbitrary flags, `eval`,
 * `cmd.exe /c|/k|/r`, `powershell`/`pwsh` `-Command`/`-c`/`-com`/`/c`/`-EncodedCommand`)
 * across compound pipelines and lists.
 *
 * Uses tree-sitter-bash AST decomposition when available and falls back to a
 * linear-time segmenter when the WASM parser is unavailable or on Windows/PowerShell.
 */
export function extractWrappedShellCommands(
  command: string,
): ExtractedShellWrapperPayload[] {
  const shell = getShellConfiguration().shell;
  const trimmed = trimShellCommand(command, shell);
  if (!trimmed) {
    return [];
  }

  const segments =
    (shell === 'bash' ? collectAstCommandSegments(trimmed) : null) ??
    splitShellSegmentsForWrapperInspection(trimmed, shell);

  const payloads: ExtractedShellWrapperPayload[] = [];
  const seen = new Set<string>();
  for (const segment of segments) {
    for (const payload of extractWrappersFromSegment(segment, shell)) {
      if (payload.uninspectable) {
        const key = `${payload.shell}:__uninspectable__`;
        if (!seen.has(key)) {
          seen.add(key);
          payloads.push({
            command: '',
            shell: payload.shell,
            uninspectable: true,
          });
        }
        continue;
      }
      const normalized = trimShellCommand(payload.command, payload.shell);
      if (!normalized || normalized === trimmed) {
        continue;
      }
      const key = `${payload.shell}:${normalized}`;
      if (!seen.has(key)) {
        seen.add(key);
        payloads.push({ command: normalized, shell: payload.shell });
      }
    }
  }
  return payloads;
}

export function stripShellWrapper(command: string): string {
  let current = trimShellCommand(command);
  for (let depth = 0; depth < MAX_SHELL_WRAPPER_DEPTH; depth++) {
    const next = stripSingleShellWrapper(current);
    if (next === current) {
      break;
    }
    current = next;
  }
  return current;
}

/**
 * Detects command substitution patterns in a shell command, following bash quoting rules:
 * - Single quotes ('): Everything literal, no substitution possible
 * - Double quotes ("): Command substitution with $() and backticks unless escaped with \
 * - No quotes: Command substitution with $(), <(), and backticks
 * @param command The shell command string to check
 * @returns true if command substitution would be executed by bash
 */
/**
 * Determines whether a given shell command is allowed to execute based on
 * the tool's configuration including allowlists and blocklists.
 *
 * This function operates in "default allow" mode. It is a wrapper around
 * `checkCommandPermissions`.
 *
 * @param command The shell command string to validate.
 * @param config The application configuration.
 * @returns An object with 'allowed' boolean and optional 'reason' string if not allowed.
 */
export const spawnAsync = async (
  command: string,
  args: string[],
  options?: SpawnOptionsWithoutStdio & { sandboxManager?: SandboxManager },
): Promise<{ stdout: string; stderr: string }> => {
  const sandboxManager = options?.sandboxManager ?? new NoopSandboxManager();
  const prepared = await sandboxManager.prepareCommand({
    command,
    args,
    cwd: options?.cwd?.toString() ?? process.cwd(),
    env: options?.env ?? process.env,
  });

  const { program: finalCommand, args: finalArgs, env: finalEnv } = prepared;

  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(finalCommand, finalArgs, {
        ...options,
        env: finalEnv,
      });
      let stdout = '';
      let stderr = '';

      child.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      child.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      child.on('close', (code) => {
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          reject(
            new Error(`Command failed with exit code ${code}:\n${stderr}`),
          );
        }
      });

      child.on('error', (err) => {
        reject(err);
      });
    });
  } finally {
    prepared.cleanup?.();
  }
};

/**
 * Executes a command and yields lines of output as they appear.
 * Use for large outputs where buffering is not feasible.
 *
 * @param command The executable to run
 * @param args Arguments for the executable
 * @param options Spawn options (cwd, env, etc.)
 */
export async function* execStreaming(
  command: string,
  args: string[],
  options?: SpawnOptionsWithoutStdio & {
    signal?: AbortSignal;
    allowedExitCodes?: number[];
    sandboxManager?: SandboxManager;
  },
): AsyncGenerator<string, void, void> {
  const sandboxManager = options?.sandboxManager ?? new NoopSandboxManager();
  const prepared = await sandboxManager.prepareCommand({
    command,
    args,
    cwd: options?.cwd?.toString() ?? process.cwd(),
    env: options?.env ?? process.env,
  });

  try {
    const { program: finalCommand, args: finalArgs, env: finalEnv } = prepared;

    const child = spawn(finalCommand, finalArgs, {
      ...options,
      env: finalEnv,
      // ensure we don't open a window on windows if possible/relevant
      windowsHide: true,
    });

    const rl = readline.createInterface({
      input: child.stdout,
      terminal: false,
    });

    const errorChunks: Buffer[] = [];
    let stderrTotalBytes = 0;
    const MAX_STDERR_BYTES = 20 * 1024; // 20KB limit

    child.stderr.on('data', (chunk) => {
      if (stderrTotalBytes < MAX_STDERR_BYTES) {
        errorChunks.push(chunk);
        stderrTotalBytes += chunk.length;
      }
    });

    let error: Error | null = null;
    child.on('error', (err) => {
      error = err;
    });

    const onAbort = () => {
      // If manually aborted by signal, we kill immediately.
      if (!child.killed) child.kill();
    };

    if (options?.signal?.aborted) {
      onAbort();
    } else {
      options?.signal?.addEventListener('abort', onAbort);
    }

    let finished = false;
    try {
      for await (const line of rl) {
        if (options?.signal?.aborted) break;
        yield line;
      }
      finished = true;
    } finally {
      rl.close();
      options?.signal?.removeEventListener('abort', onAbort);

      // Ensure process is killed when the generator is closed (consumer breaks loop)
      let killedByGenerator = false;
      if (!finished && child.exitCode === null && !child.killed) {
        try {
          child.kill();
        } catch {
          // ignore error if process is already dead
        }
        killedByGenerator = true;
      }

      // Ensure we wait for the process to exit to check codes
      await new Promise<void>((resolve, reject) => {
        // If an error occurred before we got here (e.g. spawn failure), reject immediately.
        if (error) {
          reject(error);
          return;
        }

        function checkExit(code: number | null) {
          // If we aborted or killed it manually, we treat it as success (stop waiting)
          if (options?.signal?.aborted || killedByGenerator) {
            resolve();
            return;
          }

          const allowed = options?.allowedExitCodes ?? [0];
          if (code !== null && allowed.includes(code)) {
            resolve();
          } else {
            // If we have an accumulated error or explicit error event
            if (error) reject(error);
            else {
              const stderr = Buffer.concat(errorChunks).toString('utf8');
              const truncatedMsg =
                stderrTotalBytes >= MAX_STDERR_BYTES ? '...[truncated]' : '';
              reject(
                new Error(
                  `Process exited with code ${code}: ${stderr}${truncatedMsg}`,
                ),
              );
            }
          }
        }

        if (child.exitCode !== null) {
          checkExit(child.exitCode);
        } else {
          child.on('close', (code) => checkExit(code));
          child.on('error', (err) => {
            reject(err);
          });
        }
      });
    }
  } finally {
    prepared.cleanup?.();
  }
}

function detectCommandSubstitutionInternal(
  command: string,
  shell: ShellType,
  depth: number,
  visited: Set<string>,
): boolean {
  const trimmed = trimShellCommand(command, shell);
  if (!trimmed) {
    return false;
  }

  const stateKey = `${shell}:${trimmed}`;
  if (visited.has(stateKey)) {
    return false;
  }
  if (visited.size >= MAX_WRAPPER_DETECTION_STATES) {
    return true;
  }
  visited.add(stateKey);

  if (shell === 'powershell') {
    if (detectPowerShellSubstitution(trimmed)) {
      return true;
    }
  } else {
    if (detectBashSubstitution(trimmed)) {
      return true;
    }
  }

  const wrappedPayloads = extractWrappedShellCommands(trimmed);
  if (wrappedPayloads.length === 0) {
    return false;
  }
  if (depth >= MAX_SHELL_WRAPPER_DEPTH) {
    // Fail closed when nested shell wrappers exceed the inspection depth cap.
    return true;
  }

  for (const payload of wrappedPayloads) {
    if (
      payload.uninspectable ||
      detectCommandSubstitutionInternal(
        payload.command,
        payload.shell,
        depth + 1,
        visited,
      )
    ) {
      return true;
    }
  }

  return false;
}

export function detectCommandSubstitution(command: string): boolean {
  const shell = getShellConfiguration().shell;
  const isPowerShell =
    typeof shell === 'string' &&
    (shell.toLowerCase().includes('powershell') ||
      shell.toLowerCase().includes('pwsh'));
  return detectCommandSubstitutionInternal(
    command,
    isPowerShell ? 'powershell' : 'bash',
    0,
    new Set<string>(),
  );
}

function detectBashSubstitution(command: string): boolean {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let i = 0;
  while (i < command.length) {
    const char = command[i];
    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      i++;
      continue;
    }
    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      i++;
      continue;
    }
    if (inSingleQuote) {
      i++;
      continue;
    }
    if (char === '\\' && i + 1 < command.length) {
      if (inDoubleQuote) {
        const next = command[i + 1];
        if (['$', '`', '"', '\\', '\n'].includes(next)) {
          i += 2;
          continue;
        }
      } else {
        i += 2;
        continue;
      }
    }
    if (char === '$' && command[i + 1] === '(') {
      return true;
    }
    if (
      !inDoubleQuote &&
      (char === '<' || char === '>') &&
      command[i + 1] === '('
    ) {
      return true;
    }
    if (char === '`') {
      return true;
    }
    i++;
  }
  return false;
}

function isAsciiIdentStart(ch: string | undefined): boolean {
  return (
    ch !== undefined &&
    ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_')
  );
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return isAsciiIdentStart(ch) || (ch !== undefined && ch >= '0' && ch <= '9');
}

function isPowerShellDash(ch: string | undefined): boolean {
  return ch === '-' || ch === '\u2013' || ch === '\u2014' || ch === '\u2015';
}

function isPowerShellSingleQuote(ch: string | undefined): boolean {
  return (
    ch === "'" ||
    ch === '\u2018' ||
    ch === '\u2019' ||
    ch === '\u201a' ||
    ch === '\u201b'
  );
}

function isPowerShellDoubleQuote(ch: string | undefined): boolean {
  return ch === '"' || ch === '\u201c' || ch === '\u201d' || ch === '\u201e';
}

function isPowerShellNewline(ch: string | undefined): boolean {
  return ch === '\n' || ch === '\r';
}

function findPowerShellSingleHereStringEnd(
  command: string,
  startAfterNewline: number,
): number {
  let idx = startAfterNewline;
  // Handle immediate empty here-string where startAfterNewline is already at line start
  while (idx < command.length) {
    const atLineStart =
      idx === startAfterNewline || isPowerShellNewline(command[idx - 1]);
    if (
      atLineStart &&
      isPowerShellSingleQuote(command[idx]) &&
      command[idx + 1] === '@'
    ) {
      return idx + 2;
    }
    idx++;
  }
  return -1;
}

function skipPowerShellBracedVariable(
  command: string,
  dollarIndex: number,
): number {
  let k = dollarIndex + 2;
  while (k < command.length) {
    if (command[k] === '`' && k + 1 < command.length) {
      k += 2;
      continue;
    }
    if (command[k] === '}') {
      return k + 1;
    }
    k++;
  }
  return command.length;
}

function isPowerShellMemberOrTypeCallBeforeParen(
  command: string,
  openIndex: number,
): boolean {
  let p = openIndex - 1;
  while (p >= 0 && isAsciiWordChar(command[p])) {
    p--;
  }
  const methodStart = p + 1;
  if (methodStart >= openIndex || !isAsciiIdentStart(command[methodStart])) {
    return false;
  }

  if (p >= 2 && command[p] === ':' && command[p - 1] === ':') {
    const recv = command[p - 2];
    return (
      recv === ']' ||
      recv === ')' ||
      isAsciiWordChar(recv) ||
      isPowerShellSingleQuote(recv) ||
      isPowerShellDoubleQuote(recv)
    );
  }

  if (p <= 0 || command[p] !== '.') {
    return false;
  }

  let dotIdx = p;
  while (dotIdx > 0 && command[dotIdx] === '.') {
    let q = dotIdx - 1;
    while (q >= 0 && isAsciiWordChar(command[q])) {
      q--;
    }
    const segStart = q + 1;
    if (
      segStart < dotIdx &&
      isAsciiIdentStart(command[segStart]) &&
      q >= 0 &&
      command[q] === '.'
    ) {
      dotIdx = q;
      continue;
    }
    break;
  }

  if (dotIdx <= 0) {
    return false;
  }

  const recvEnd = dotIdx - 1;
  const recvChar = command[recvEnd];
  if (
    recvChar === ')' ||
    recvChar === ']' ||
    isPowerShellSingleQuote(recvChar) ||
    isPowerShellDoubleQuote(recvChar)
  ) {
    return true;
  }

  let v = recvEnd;
  while (v >= 0 && (isAsciiWordChar(command[v]) || command[v] === ':')) {
    v--;
  }
  return v < recvEnd && v >= 0 && command[v] === '$';
}

function isAtPowerShellStatementBoundary(
  command: string,
  tokenStart: number,
): boolean {
  let b = tokenStart - 1;
  while (
    b >= 0 &&
    command[b] !== '\r' &&
    command[b] !== '\n' &&
    /\s/.test(command[b])
  ) {
    b--;
  }
  if (b < 0) {
    return true;
  }
  const prev = command[b];
  if (
    prev === ';' ||
    prev === '{' ||
    prev === '}' ||
    prev === '|' ||
    prev === '\r' ||
    prev === '\n' ||
    prev === '('
  ) {
    return true;
  }
  let w = b;
  while (w >= 0 && isAsciiIdentStart(command[w])) {
    w--;
  }
  const word = command.slice(w + 1, b + 1).toLowerCase();
  return (
    (word === 'else' || word === 'do') &&
    (w < 0 || !isAsciiWordChar(command[w]))
  );
}

const POWERSHELL_PAREN_KEYWORDS = new Set([
  'if',
  'elseif',
  'foreach',
  'for',
  'while',
  'switch',
  'catch',
  'until',
  'trap',
  'function',
  'filter',
  'param',
]);

function isPowerShellKeywordBeforeParen(
  command: string,
  openIndex: number,
): boolean {
  let p = openIndex - 1;
  while (
    p >= 0 &&
    command[p] !== '\r' &&
    command[p] !== '\n' &&
    /\s/.test(command[p])
  ) {
    p--;
  }
  if (p < 0) {
    return false;
  }

  let tStart = p;
  while (
    tStart >= 0 &&
    (isAsciiWordChar(command[tStart]) ||
      isPowerShellDash(command[tStart]) ||
      command[tStart] === ':')
  ) {
    tStart--;
  }
  tStart++;
  if (tStart > p) {
    return false;
  }

  const lastToken = command.slice(tStart, p + 1);
  const lowerLast = lastToken.toLowerCase();
  if (POWERSHELL_PAREN_KEYWORDS.has(lowerLast)) {
    return isAtPowerShellStatementBoundary(command, tStart);
  }

  // Case A: switch / foreach followed by one or more -Flag tokens (e.g. switch -Regex -CaseSensitive ($x))
  if (isPowerShellDash(lastToken[0]) && lastToken.length > 1) {
    let cursor = tStart - 1;
    while (cursor >= 0) {
      while (
        cursor >= 0 &&
        command[cursor] !== '\r' &&
        command[cursor] !== '\n' &&
        /\s/.test(command[cursor])
      ) {
        cursor--;
      }
      if (cursor < 0) {
        return false;
      }
      let prevStart = cursor;
      while (
        prevStart >= 0 &&
        (isAsciiWordChar(command[prevStart]) ||
          isPowerShellDash(command[prevStart]) ||
          command[prevStart] === ':')
      ) {
        prevStart--;
      }
      prevStart++;
      if (prevStart > cursor) {
        return false;
      }
      const prevTok = command.slice(prevStart, cursor + 1);
      const lowerPrev = prevTok.toLowerCase();
      if (lowerPrev === 'switch' || lowerPrev === 'foreach') {
        return isAtPowerShellStatementBoundary(command, prevStart);
      }
      if (!isPowerShellDash(prevTok[0]) || prevTok.length <= 1) {
        return false;
      }
      cursor = prevStart - 1;
    }
    return false;
  }

  // Case B: function <name> (...) or filter <name> (...)
  let q = tStart - 1;
  while (
    q >= 0 &&
    command[q] !== '\r' &&
    command[q] !== '\n' &&
    /\s/.test(command[q])
  ) {
    q--;
  }
  if (q < 0) {
    return false;
  }
  let kwStart = q;
  while (kwStart >= 0 && isAsciiIdentStart(command[kwStart])) {
    kwStart--;
  }
  kwStart++;
  if (kwStart > q) {
    return false;
  }
  const kw = command.slice(kwStart, q + 1).toLowerCase();
  return (
    (kw === 'function' || kw === 'filter') &&
    isAtPowerShellStatementBoundary(command, kwStart)
  );
}

function isPowerShellKeywordNestedParen(
  command: string,
  openIndex: number,
): boolean {
  let p = openIndex - 1;
  while (p >= 0 && /\s/.test(command[p])) {
    p--;
  }
  if (p < 0) {
    return false;
  }
  const prev = command[p];
  if (prev === '(' || prev === ';' || prev === '!') {
    return true;
  }
  let q = p;
  while (
    q >= 0 &&
    ((command[q] >= 'A' && command[q] <= 'Z') ||
      (command[q] >= 'a' && command[q] <= 'z'))
  ) {
    q--;
  }
  if (q < p && q >= 0 && isPowerShellDash(command[q])) {
    return (
      q === 0 ||
      /\s/.test(command[q - 1]) ||
      command[q - 1] === '(' ||
      command[q - 1] === ';'
    );
  }
  return false;
}

function findPowerShellExprValueStart(
  command: string,
  startIndex: number,
): number {
  let k = startIndex;
  while (k < command.length) {
    while (k < command.length && /\s/.test(command[k])) {
      k++;
    }
    if (command[k] === '(' || command[k] === '!') {
      k++;
      continue;
    }
    if (isPowerShellDash(command[k])) {
      const nextSlice = command.slice(k + 1, k + 6).toLowerCase();
      if (nextSlice.startsWith('not') && !isAsciiWordChar(command[k + 4])) {
        k += 4;
        continue;
      }
      if (nextSlice.startsWith('bnot') && !isAsciiWordChar(command[k + 5])) {
        k += 5;
        continue;
      }
    }
    break;
  }
  return k;
}

function startsWithPowerShellVarOrNumberAt(
  command: string,
  index: number,
): boolean {
  if (index >= command.length) {
    return false;
  }
  if (command[index] >= '0' && command[index] <= '9') {
    return true;
  }
  return (
    command[index] === '$' &&
    index + 1 < command.length &&
    (isAsciiIdentStart(command[index + 1]) || command[index + 1] === '{')
  );
}

function findPurePowerShellExpressionParenClose(
  command: string,
  openIndex: number,
): number {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  let j = openIndex + 1;
  while (j < command.length && depth > 0) {
    const ch = command[j];
    if (inSingle) {
      if (
        isPowerShellSingleQuote(ch) &&
        isPowerShellSingleQuote(command[j + 1])
      ) {
        j += 2;
        continue;
      }
      if (isPowerShellSingleQuote(ch)) {
        inSingle = false;
      }
      j++;
      continue;
    }
    if (inDouble) {
      if (ch === '`' && j + 1 < command.length) {
        j += 2;
        continue;
      }
      if (
        isPowerShellDoubleQuote(ch) &&
        isPowerShellDoubleQuote(command[j + 1])
      ) {
        j += 2;
        continue;
      }
      if (isPowerShellDoubleQuote(ch)) {
        inDouble = false;
      }
      j++;
      continue;
    }
    if (ch === '`' && j + 1 < command.length) {
      j += 2;
      continue;
    }
    if (isPowerShellSingleQuote(ch)) {
      inSingle = true;
      j++;
      continue;
    }
    if (isPowerShellDoubleQuote(ch)) {
      inDouble = true;
      j++;
      continue;
    }
    // Reject pipelines, statement separators, assignments, redirections,
    // comments, and here-strings (prevents comment-spoofed closing parens like ($a <# ) #> ; whoami)).
    if (
      ch === '|' ||
      ch === ';' ||
      ch === '=' ||
      ch === '<' ||
      ch === '>' ||
      ch === '#' ||
      (ch === '@' &&
        (isPowerShellSingleQuote(command[j + 1]) ||
          isPowerShellDoubleQuote(command[j + 1])))
    ) {
      return -1;
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
    }
    j++;
  }

  return depth === 0 ? j - 1 : -1;
}

function detectPowerShellSubstitution(command: string): boolean {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inDoubleHereString = false;
  const parenStack: Array<'keyword' | 'method' | 'expr'> = [];
  let pureExprPrefixTarget = -1;
  let pureExprSafeCloseUntil = -1;
  let i = 0;

  while (i < command.length) {
    const char = command[i];

    if (inDoubleHereString) {
      if (
        isPowerShellNewline(command[i - 1]) &&
        isPowerShellDoubleQuote(char) &&
        command[i + 1] === '@'
      ) {
        inDoubleHereString = false;
        i += 2;
        continue;
      }
      if (char === '`' && i + 1 < command.length) {
        i += 2;
        continue;
      }
      if (char === '$' && command[i + 1] === '{') {
        i = skipPowerShellBracedVariable(command, i);
        continue;
      }
      if (char === '$' && command[i + 1] === '(') {
        return true;
      }
      i++;
      continue;
    }

    if (inSingleQuote) {
      if (
        isPowerShellSingleQuote(char) &&
        isPowerShellSingleQuote(command[i + 1])
      ) {
        i += 2;
        continue;
      }
      if (isPowerShellSingleQuote(char)) {
        inSingleQuote = false;
      }
      i++;
      continue;
    }

    if (inDoubleQuote) {
      if (char === '`' && i + 1 < command.length) {
        i += 2;
        continue;
      }
      if (
        isPowerShellDoubleQuote(char) &&
        isPowerShellDoubleQuote(command[i + 1])
      ) {
        i += 2;
        continue;
      }
      if (isPowerShellDoubleQuote(char)) {
        inDoubleQuote = false;
        i++;
        continue;
      }
      if (char === '$' && command[i + 1] === '{') {
        i = skipPowerShellBracedVariable(command, i);
        continue;
      }
      if (char === '$' && command[i + 1] === '(') {
        return true;
      }
      i++;
      continue;
    }

    // Unquoted state: handle PowerShell here-strings (@' ... '@ and @" ... "@)
    // Only valid at a token boundary (never mid-argument like foo@'\n$(whoami)\n'@).
    if (
      char === '@' &&
      (i === 0 || /[\s=;,({|&!+\-*/%]/.test(command[i - 1])) &&
      (isPowerShellSingleQuote(command[i + 1]) ||
        isPowerShellDoubleQuote(command[i + 1]))
    ) {
      const quoteChar = command[i + 1];
      const newlineLen =
        command[i + 2] === '\r' && command[i + 3] === '\n'
          ? 2
          : isPowerShellNewline(command[i + 2])
            ? 1
            : 0;
      if (newlineLen > 0) {
        if (isPowerShellSingleQuote(quoteChar)) {
          const endIdx = findPowerShellSingleHereStringEnd(
            command,
            i + 2 + newlineLen,
          );
          if (endIdx !== -1) {
            i = endIdx;
            continue;
          }
        } else {
          inDoubleHereString = true;
          i += 2 + newlineLen;
          continue;
        }
      }
    }

    // Block comments <# ... #> (only valid at a token boundary)
    if (
      char === '<' &&
      command[i + 1] === '#' &&
      (i === 0 || /[\s;(){}|]/.test(command[i - 1]))
    ) {
      const closeComment = command.indexOf('#>', i + 2);
      if (closeComment !== -1) {
        i = closeComment + 2;
        continue;
      }
      return false;
    }

    // Single-line comments # ... (at start of command or after token boundary)
    if (char === '#' && (i === 0 || /[\s;(){}|]/.test(command[i - 1]))) {
      while (i < command.length && !isPowerShellNewline(command[i])) {
        i++;
      }
      continue;
    }

    if (isPowerShellSingleQuote(char)) {
      inSingleQuote = true;
      i++;
      continue;
    }
    if (isPowerShellDoubleQuote(char)) {
      inDoubleQuote = true;
      i++;
      continue;
    }
    if (char === '`' && i + 1 < command.length) {
      i += 2;
      continue;
    }
    if (char === '$' && command[i + 1] === '{') {
      i = skipPowerShellBracedVariable(command, i);
      continue;
    }
    if (char === '$' && command[i + 1] === '(') {
      return true;
    }
    if (char === '@' && command[i + 1] === '(') {
      return true;
    }
    if (char === ')') {
      parenStack.pop();
      i++;
      continue;
    }
    if (char === '(') {
      const enclosingParen = parenStack[parenStack.length - 1];

      if (isPowerShellMemberOrTypeCallBeforeParen(command, i)) {
        parenStack.push('method');
        i++;
        continue;
      }
      if (isPowerShellKeywordBeforeParen(command, i)) {
        parenStack.push('keyword');
        i++;
        continue;
      }
      if (
        enclosingParen === 'keyword' &&
        isPowerShellKeywordNestedParen(command, i)
      ) {
        parenStack.push('keyword');
        i++;
        continue;
      }

      let hasValidExprPrefix = i < pureExprPrefixTarget;
      if (!hasValidExprPrefix) {
        const valueStart = findPowerShellExprValueStart(command, i + 1);
        if (startsWithPowerShellVarOrNumberAt(command, valueStart)) {
          hasValidExprPrefix = true;
          pureExprPrefixTarget = valueStart;
        }
      }

      if (hasValidExprPrefix) {
        if (i < pureExprSafeCloseUntil) {
          parenStack.push('expr');
          i++;
          continue;
        }
        const closeIndex = findPurePowerShellExpressionParenClose(command, i);
        if (closeIndex !== -1) {
          pureExprSafeCloseUntil = Math.max(pureExprSafeCloseUntil, closeIndex);
          parenStack.push('expr');
          i++;
          continue;
        }
      }

      return true;
    }

    i++;
  }
  return false;
}

const VALID_NON_INTERACTIVE_GEMINI_SUBCOMMANDS = new Set([
  'mcp',
  'extensions',
  'extension',
  'skills',
  'skill',
  'hooks',
  'hook',
  'gemma',
  'models',
]);

const INVALID_GEMINI_MANAGEMENT_SUBCOMMANDS = new Set([
  'config',
  'set',
  'model',
  'settings',
]);

const GEMINI_FLAGS_WITH_VALUE = new Set([
  '-m',
  '--model',
  '-p',
  '--prompt',
  '-i',
  '--prompt-interactive',
  '-w',
  '--worktree',
  '--approval-mode',
  '--policy',
  '--admin-policy',
  '--allowed-mcp-server-names',
  '--allowed-tools',
  '-e',
  '--extensions',
  '-r',
  '--resume',
  '--session-file',
  '--session-id',
  '--delete-session',
  '--include-directories',
  '-o',
  '--output-format',
  '--fake-responses',
  '--fake-responses-non-strict',
  '--record-responses',
]);

const SHELL_COMMAND_PREFIXES = new Set([
  'env',
  'command',
  'exec',
  'nohup',
  'sudo',
]);

const PREFIX_FLAGS_WITH_VALUE: Record<string, ReadonlySet<string>> = {
  sudo: new Set([
    '-u',
    '-g',
    '-h',
    '-p',
    '-r',
    '-t',
    '-U',
    '-C',
    '-D',
    '-R',
    '-T',
  ]),
  env: new Set(['-u', '-C', '-S']),
  exec: new Set(['-a']),
};

function splitShellCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      current += ch;
      continue;
    }
    if (!inSingleQuote && ch === '\\' && i + 1 < command.length) {
      current += ch + command[i + 1];
      i++;
      continue;
    }
    if (
      !inSingleQuote &&
      !inDoubleQuote &&
      (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r')
    ) {
      const trimmed = current.trim();
      if (trimmed) {
        segments.push(trimmed);
      }
      current = '';
      continue;
    }
    current += ch;
  }

  const trimmed = current.trim();
  if (trimmed) {
    segments.push(trimmed);
  }
  return segments;
}

function tokenizeShellCommandWords(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let hasTokenChar = false;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      hasTokenChar = true;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      hasTokenChar = true;
      continue;
    }
    if (!inSingleQuote && ch === '\\' && i + 1 < segment.length) {
      const next = segment[i + 1];
      if (inDoubleQuote) {
        if (next === '"' || next === '\\' || next === '$') {
          current += next;
          hasTokenChar = true;
          i++;
          continue;
        }
      } else {
        const isWindowsPathToken =
          process.platform === 'win32' ||
          /^[A-Za-z]:$/.test(current) ||
          current === '.' ||
          current === '..' ||
          current.includes('\\') ||
          (current.length > 0 && next === '.');
        const isWhitespaceOrQuote =
          next === ' ' ||
          next === '\t' ||
          next === '\n' ||
          next === '\r' ||
          next === '"' ||
          next === "'";
        current +=
          isWindowsPathToken && !isWhitespaceOrQuote ? ch + next : next;
        hasTokenChar = true;
        i++;
        continue;
      }
    }
    if (
      !inSingleQuote &&
      !inDoubleQuote &&
      (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r')
    ) {
      if (hasTokenChar) {
        tokens.push(current);
        current = '';
        hasTokenChar = false;
      }
      continue;
    }
    current += ch;
    hasTokenChar = true;
  }

  if (hasTokenChar) {
    tokens.push(current);
  }
  return tokens;
}

function isEnvAssignmentToken(token: string): boolean {
  const eqIdx = token.indexOf('=');
  if (eqIdx <= 0) {
    return false;
  }
  const name = token.slice(0, eqIdx);
  const baseName = name.endsWith('+') ? name.slice(0, -1) : name;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(baseName);
}

function isInteractiveGeminiSegment(segment: string): boolean {
  let unwrapped = segment.trim();
  for (let depth = 0; depth < 3; depth++) {
    const next = stripShellWrapper(unwrapped);
    if (next === unwrapped) {
      break;
    }
    unwrapped = next;
  }

  const tokens = tokenizeShellCommandWords(unwrapped);
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx];
    if (isEnvAssignmentToken(token)) {
      idx++;
      continue;
    }
    const lowerToken = token.toLowerCase();
    if (SHELL_COMMAND_PREFIXES.has(lowerToken)) {
      idx++;
      const flagsWithValue = PREFIX_FLAGS_WITH_VALUE[lowerToken];
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        const flag = tokens[idx];
        idx++;
        if (flag === '--') {
          break;
        }
        if (lowerToken === 'command' && (flag === '-v' || flag === '-V')) {
          return false;
        }
        if (
          flagsWithValue?.has(flag) &&
          idx < tokens.length &&
          !tokens[idx].startsWith('-')
        ) {
          idx++;
        }
      }
      continue;
    }
    break;
  }

  if (idx >= tokens.length) {
    return false;
  }

  const normalizedExe = normalizeCommand(tokens[idx]).replace(
    /\.(cmd|bat|ps1)$/,
    '',
  );
  if (normalizedExe !== 'gemini') {
    return false;
  }

  const args = tokens.slice(idx + 1);
  if (args.length === 0) {
    return true;
  }

  for (const arg of args) {
    if (
      arg === '--help' ||
      arg === '-h' ||
      arg === '--version' ||
      arg === '-v'
    ) {
      return false;
    }
    if (
      arg === '-i' ||
      arg === '--prompt-interactive' ||
      arg.startsWith('--prompt-interactive=')
    ) {
      return true;
    }
  }

  let hasHeadlessPromptFlag = false;
  let hasUtilityFlag = false;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === '-p' || arg === '--prompt' || arg.startsWith('--prompt=')) {
      hasHeadlessPromptFlag = true;
      if ((arg === '-p' || arg === '--prompt') && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    if (
      arg === '--list-models' ||
      arg === '--list-extensions' ||
      arg === '-l' ||
      arg === '--list-sessions' ||
      arg === '--delete-session' ||
      arg.startsWith('--delete-session=')
    ) {
      hasUtilityFlag = true;
      if (arg === '--delete-session' && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    if (arg.startsWith('-')) {
      if (
        GEMINI_FLAGS_WITH_VALUE.has(arg) &&
        i + 1 < args.length &&
        !args[i + 1].startsWith('-')
      ) {
        i++;
      }
      continue;
    }
    positionals.push(arg);
  }

  const firstPositional = positionals[0]?.toLowerCase();
  if (
    firstPositional &&
    INVALID_GEMINI_MANAGEMENT_SUBCOMMANDS.has(firstPositional)
  ) {
    return true;
  }

  if (
    firstPositional &&
    VALID_NON_INTERACTIVE_GEMINI_SUBCOMMANDS.has(firstPositional)
  ) {
    return false;
  }

  if (hasHeadlessPromptFlag || hasUtilityFlag) {
    return false;
  }

  return true;
}

function unwrapCommandForGeminiCheck(command: string): string {
  let unwrapped = command.trim();
  for (let depth = 0; depth < 3; depth++) {
    const next = stripShellWrapper(unwrapped);
    if (next === unwrapped) {
      break;
    }
    unwrapped = next;
  }
  return unwrapped;
}

const GEMINI_SUBSEQUENCE = 'gemini';

/**
 * Checks in O(n) time whether `input` contains the characters `g`, `e`, `m`,
 * `i`, `n`, `i` in order (case-insensitively, including across newlines)
 * without regex backtracking.
 */
function containsGeminiSubsequence(input: string): boolean {
  const lower = input.toLowerCase();
  let pos = 0;
  for (const ch of GEMINI_SUBSEQUENCE) {
    const found = lower.indexOf(ch, pos);
    if (found === -1) {
      return false;
    }
    pos = found + 1;
  }
  return true;
}

/**
 * Performs purely in-process checks for interactive `gemini` commands without
 * spawning any external shell parser. Returns `false` when the command cannot
 * invoke `gemini`, `true` when synchronous segment tokenization already detects
 * an interactive `gemini` invocation, or `undefined` when AST command splitting
 * is still required to disambiguate.
 */
export function isKnownInteractiveGeminiCommandSync(
  command: string,
): boolean | undefined {
  if (!command || !command.trim()) {
    return false;
  }

  const unwrapped = unwrapCommandForGeminiCheck(command);
  if (!containsGeminiSubsequence(unwrapped)) {
    return false;
  }

  const fallbackSegments = splitShellCommandSegments(unwrapped);
  if (fallbackSegments.some((segment) => isInteractiveGeminiSegment(segment))) {
    return true;
  }

  return undefined;
}

/**
 * Checks whether a shell command string attempts to invoke an interactive
 * `gemini` CLI session or an invalid management subcommand such as
 * `gemini config ...`.
 */
export function isInteractiveGeminiCommand(
  command: string,
  cache?: CommandParseCache,
): boolean {
  const fastResult = isKnownInteractiveGeminiCommandSync(command);
  if (fastResult !== undefined) {
    return fastResult;
  }

  const unwrapped = unwrapCommandForGeminiCheck(command);
  const parsedSegments = splitCommands(unwrapped, cache);
  return parsedSegments.some((segment) => isInteractiveGeminiSegment(segment));
}

export async function isInteractiveGeminiCommandAsync(
  command: string,
  cache?: CommandParseCache,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) {
    return false;
  }

  const fastResult = isKnownInteractiveGeminiCommandSync(command);
  if (fastResult !== undefined) {
    return fastResult;
  }

  const unwrapped = unwrapCommandForGeminiCheck(command);
  const parsedSegments = await splitCommandsAsync(unwrapped, cache, signal);
  return parsedSegments.some((segment) => isInteractiveGeminiSegment(segment));
}

const defaultIsInteractiveGeminiCommandRef = isInteractiveGeminiCommand;

export function isDefaultIsInteractiveGeminiCommand(fn: unknown): boolean {
  return fn === defaultIsInteractiveGeminiCommandRef;
}
