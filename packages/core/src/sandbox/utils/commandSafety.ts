/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as shellParse } from 'shell-quote';
import {
  extractStringFromParseEntry,
  hasUnresolvedShellExpansion,
  initializeShellParsers,
  normalizeCommand,
  splitCommands,
  stripShellWrapper,
} from '../../utils/shell-utils.js';
import {
  isSubpath,
  isTrustedSystemPath,
  resolveToRealPath,
  stripExtendedLengthPrefix,
} from '../../utils/paths.js';

function getPlatformPath(): path.PlatformPath {
  return process.platform === 'win32' ? path.win32 : path;
}

function isRipgrepCommand(cmd: string): boolean {
  const cmdBasename = getPlatformPath().basename(cmd);
  return cmdBasename === 'rg' || cmdBasename === 'rg.exe';
}

const TRUSTED_RIPGREP_EXECUTABLES = new Set(['rg', 'rg.exe']);
const TRUSTED_BASE64_EXECUTABLES = new Set([
  'base64',
  'gbase64',
  'coreutils',
  'busybox',
  'bintrans',
  'toybox',
]);

function isTrustedCommandPath(
  cmd: string,
  allowedRealBasenames: ReadonlySet<string>,
): boolean {
  const pathModule = getPlatformPath();
  if (!pathModule.isAbsolute(cmd)) {
    return false;
  }
  const segments =
    process.platform === 'win32' ? cmd.split(/[/\\]/) : cmd.split('/');
  if (segments.includes('..')) {
    return false;
  }
  try {
    const resolved = pathModule.resolve(cmd);
    const realpathFn =
      process.platform === 'win32' && fs.realpathSync.native
        ? fs.realpathSync.native
        : fs.realpathSync;
    // Intentionally avoid `resolveToRealPath` so literal `%2f..%2f` segments
    // are never URI-decoded and missing paths never fall back to ancestors.
    const realPath = stripExtendedLengthPrefix(realpathFn(resolved));
    if (!isTrustedSystemPath(resolved) || !isTrustedSystemPath(realPath)) {
      return false;
    }
    const parentRealPath = stripExtendedLengthPrefix(
      realpathFn(pathModule.dirname(resolved)),
    );
    if (!isTrustedSystemPath(parentRealPath)) {
      return false;
    }
    return allowedRealBasenames.has(pathModule.basename(realPath));
  } catch {
    return false;
  }
}

/**
 * Determines if a command is strictly approved for execution on macOS.
 * A command is approved if it's composed entirely of tools explicitly listed in `approvedTools`
 * OR if it's composed of known safe, read-only POSIX commands.
 *
 * @param command - The full command string to execute.
 * @param args - The arguments for the command.
 * @param approvedTools - A list of explicitly approved tool names (e.g., ['npm', 'git']).
 * @returns true if the command is strictly approved, false otherwise.
 */
export async function isStrictlyApproved(
  command: string,
  args: string[],
  approvedTools?: string[],
  cwd?: string,
  workspaceRoot?: string,
): Promise<boolean> {
  const tools = approvedTools ?? [];

  await initializeShellParsers();

  const fullCmd = [command, ...args].join(' ');
  const stripped = stripShellWrapper(fullCmd);
  // The read-only classifier can't vouch for arguments that bash rewrites
  // before the command runs, so only explicitly approved tools qualify then.
  const hasExpansion = hasUnresolvedShellExpansion(stripped);

  const pipelineCommands = splitCommands(stripped);

  // Fallback for simple commands or parsing failures
  if (pipelineCommands.length === 0) {
    // For simple commands, we check the root command.
    // If it's explicitly approved OR it's a known safe POSIX command, we allow it.
    return (
      tools.includes(command) ||
      (!hasExpansion &&
        isKnownSafeCommand([command, ...args], cwd, workspaceRoot))
    );
  }

  // Check every segment of the pipeline
  return pipelineCommands.every((cmdString) => {
    const trimmed = cmdString.trim();
    if (!trimmed) return true;

    let parsedArgs: string[];
    try {
      parsedArgs = shellParse(trimmed, (key) => `$${key}`).map(
        extractStringFromParseEntry,
      );
    } catch {
      return false;
    }
    if (parsedArgs.length === 0) return true;

    const root = parsedArgs[0];
    // The segment is approved if the root tool is in the allowlist OR if the whole segment is safe.
    return (
      tools.includes(root) ||
      (!hasExpansion && isKnownSafeCommand(parsedArgs, cwd, workspaceRoot))
    );
  });
}

/**
 * Resolves a path component-by-component, following symlinks before collapsing
 * `..` segments so an in-workspace symlink (e.g. `a/b/link -> workspace`)
 * followed by `../outside` cannot escape the workspace via lexical resolution.
 * Returns `null` if a symlink cannot be resolved (fail closed).
 */
function resolvePathFollowingSymlinks(arg: string, cwd: string): string | null {
  const isWindowsPath = path.sep === '\\';
  if (isWindowsPath && /^[A-Za-z]:(?![/\\])/.test(arg)) {
    return null;
  }

  let base: string;
  let rest: string;
  if (
    arg === '~' ||
    arg.startsWith('~/') ||
    (isWindowsPath && arg.startsWith('~\\'))
  ) {
    base = os.homedir();
    rest = arg.slice(2);
  } else if (path.isAbsolute(arg)) {
    const parsed = path.parse(arg);
    base = parsed.root;
    rest = arg.slice(parsed.root.length);
  } else {
    base = cwd;
    rest = arg;
  }

  let curr = base;
  try {
    const baseStat = fs.lstatSync(curr, { throwIfNoEntry: false });
    if (baseStat?.isSymbolicLink()) {
      curr = fs.realpathSync(curr);
    }
  } catch {
    return null;
  }

  const segments = isWindowsPath ? rest.split(/[/\\]+/) : rest.split(/\/+/);
  for (const seg of segments) {
    if (!seg || seg === '.') {
      continue;
    }
    if (seg === '..') {
      curr = path.dirname(curr);
      continue;
    }
    curr = path.join(curr, seg);
    try {
      const stat = fs.lstatSync(curr, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        curr = fs.realpathSync(curr);
      }
    } catch {
      return null;
    }
  }

  return curr;
}

/**
 * Checks whether an argument provided to a file-reading command points outside the workspace
 * or resolves via symbolic link to a target outside the workspace.
 */
function isPathEscapingWorkspace(
  arg: string,
  workspaceRoot: string,
  cwd: string,
): boolean {
  if (!arg || typeof arg !== 'string') return false;

  // Unresolved shell variables or backticks cannot be statically verified
  if (arg.includes('$') || arg.includes('`')) {
    return true;
  }

  if (
    arg.startsWith('~') &&
    arg !== '~' &&
    !arg.startsWith('~/') &&
    !(path.sep === '\\' && arg.startsWith('~\\'))
  ) {
    return true;
  }

  const resolved = resolvePathFollowingSymlinks(arg, cwd);
  if (resolved === null) {
    return true;
  }

  if (isSubpath(workspaceRoot, resolved)) {
    return false;
  }

  // Handle cases where workspaceRoot itself has a symlink ancestor (e.g. /var -> /private/var on macOS)
  try {
    const realWorkspace = fs.realpathSync(workspaceRoot);
    if (realWorkspace !== workspaceRoot && isSubpath(realWorkspace, resolved)) {
      return false;
    }
  } catch {
    // workspaceRoot does not exist on disk; rely on lexical workspaceRoot check above.
  }

  return true;
}

/**
 * Checks if a command with its arguments is known to be safe to execute
 * without requiring user confirmation. This is primarily used to allow
 * harmless, read-only commands to run silently in the macOS sandbox.
 *
 * It handles raw command execution as well as wrapped commands like `bash -c "..."` or `bash -lc "..."`.
 * For wrapped commands, it parses the script and ensures all individual
 * sub-commands are in the known-safe list and no dangerous shell operators
 * (like subshells or redirection) are used.
 *
 * @param args - The command and its arguments (e.g., ['ls', '-la'])
 * @param cwd - Optional working directory for resolving relative paths
 * @param workspaceRoot - Optional workspace root directory
 * @returns true if the command is considered safe, false otherwise.
 */
export function isKnownSafeCommand(
  args: string[],
  cwd?: string,
  workspaceRoot?: string,
): boolean {
  if (!args || args.length === 0) {
    return false;
  }

  // Normalize zsh to bash
  const normalizedArgs = args.map((a) => (a === 'zsh' ? 'bash' : a));

  if (isSafeToCallWithExec(normalizedArgs, cwd, workspaceRoot)) {
    return true;
  }

  // Support `bash -lc "..."`
  if (
    normalizedArgs.length === 3 &&
    normalizedArgs[0] === 'bash' &&
    (normalizedArgs[1] === '-lc' || normalizedArgs[1] === '-c')
  ) {
    try {
      const script = normalizedArgs[2];

      // Basic check for dangerous operators that could spawn subshells or redirect output
      // We allow &&, ||, |, ; but explicitly block subshells () and redirection >, >>, <
      if (/[()<>]/g.test(script)) {
        return false;
      }

      // The script is parsed again by the inner shell, so arguments that it
      // rewrites before running can't be verified from the unexpanded text.
      if (hasUnresolvedShellExpansion(script)) {
        return false;
      }

      const commands = splitCommands(script);
      if (commands.length === 0) return false;

      return commands.every((cmd) => {
        const trimmed = cmd.trim();
        if (!trimmed) return true;

        const parsed = shellParse(trimmed, (key) => `$${key}`).map(
          extractStringFromParseEntry,
        );
        if (parsed.length === 0) return true;

        return isSafeToCallWithExec(parsed, cwd, workspaceRoot);
      });
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Core validation logic that checks a single command and its arguments
 * against an allowlist of known safe operations. It performs deep validation
 * for specific tools like `base64`, `uniq`, `find`, `rg`, `git`, and `sed` to ensure
 * unsafe flags (like `--output`, `-exec`, or mutating options) are not used,
 * and ensures all path arguments remain strictly within the workspace.
 *
 * @param args - The command and its arguments.
 * @param cwd - Optional working directory for relative path resolution.
 * @param workspaceRoot - Optional workspace boundary.
 * @returns true if the command is strictly read-only and safe.
 */
const GREP_VALUE_SHORT_FLAGS = new Set([
  'e',
  'f',
  'm',
  'A',
  'B',
  'C',
  'd',
  'D',
]);
const RG_VALUE_SHORT_FLAGS = new Set([
  'e',
  'f',
  'g',
  'G',
  't',
  'T',
  'A',
  'B',
  'C',
  'm',
  'j',
  'M',
  'd',
  'E',
  'r',
]);

/**
 * Extracts a pattern-file path from a short-option cluster containing `-f`
 * (e.g., `-f/etc/passwd`, `-if/etc/passwd`, `-Ff /etc/passwd`), stopping early
 * if an earlier short option consumes the rest of the token as a non-file value.
 */
function extractClusteredShortFileArg(
  arg: string,
  nextArg: string | undefined,
  valueShortFlags: ReadonlySet<string>,
):
  | { matched: true; fileArg: string | undefined; consumedNext: boolean }
  | { matched: false } {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) {
    return { matched: false };
  }
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j];
    if (ch === 'f') {
      if (j < arg.length - 1) {
        return {
          matched: true,
          fileArg: arg.slice(j + 1),
          consumedNext: false,
        };
      }
      return { matched: true, fileArg: nextArg, consumedNext: true };
    }
    if (valueShortFlags.has(ch)) {
      return { matched: false };
    }
  }
  return { matched: false };
}

/**
 * Checks whether a short-option cluster contains a target flag letter before
 * any value-taking short option consumes the remainder of the token.
 */
function hasClusteredShortFlag(
  arg: string,
  targetFlag: string,
  valueShortFlags: ReadonlySet<string>,
): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) {
    return false;
  }
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j];
    if (ch === targetFlag) {
      return true;
    }
    if (valueShortFlags.has(ch)) {
      return false;
    }
  }
  return false;
}

function isSafeToCallWithExec(
  args: string[],
  cwd?: string,
  workspaceRoot?: string,
): boolean {
  if (!args || args.length === 0) return false;
  const cmd = args[0];

  let effectiveWorkspace = workspaceRoot
    ? path.resolve(workspaceRoot)
    : cwd
      ? path.resolve(cwd)
      : process.cwd();
  try {
    effectiveWorkspace = resolveToRealPath(effectiveWorkspace);
  } catch {
    // Keep resolved path on failure
  }

  let effectiveCwd = cwd ? path.resolve(cwd) : effectiveWorkspace;
  try {
    effectiveCwd = resolveToRealPath(effectiveCwd);
  } catch {
    // Keep resolved path on failure
  }

  if (
    effectiveCwd !== effectiveWorkspace &&
    !isSubpath(effectiveWorkspace, effectiveCwd)
  ) {
    return false;
  }

  const safeCommands = new Set([
    '__read',
    '__write',
    'cat',
    'cd',
    'cut',
    'echo',
    'expr',
    'false',
    'grep',
    'head',
    'id',
    'ls',
    'nl',
    'paste',
    'pwd',
    'rev',
    'seq',
    'stat',
    'tail',
    'tr',
    'true',
    'uname',
    'wc',
    'which',
    'whoami',
    'numfmt',
    'tac',
  ]);

  if (safeCommands.has(cmd)) {
    if (cmd === 'cd') {
      let hasPath = false;
      for (let i = 1; i < args.length; i++) {
        const arg = args[i];
        if (arg.startsWith('-')) {
          continue;
        }
        hasPath = true;
        if (isPathEscapingWorkspace(arg, effectiveWorkspace, effectiveCwd)) {
          return false;
        }
      }
      if (!hasPath) {
        if (isPathEscapingWorkspace('~', effectiveWorkspace, effectiveCwd)) {
          return false;
        }
      }
      return true;
    }

    const fileReadingCommands = new Set([
      'cat',
      'head',
      'tail',
      'tac',
      'nl',
      'stat',
      'wc',
      'cut',
      'paste',
      'rev',
      'numfmt',
      'ls',
      '__read',
    ]);

    if (fileReadingCommands.has(cmd)) {
      let passedDoubleDash = false;
      for (let i = 1; i < args.length; i++) {
        const arg = args[i];
        if (!passedDoubleDash) {
          if (arg === '--') {
            passedDoubleDash = true;
            continue;
          }
          if (arg === '-') {
            continue;
          }
          // GNU wc --files0-from (and getopt_long abbreviations down to --f)
          // reads file paths indirectly from stdin or an in-workspace file.
          if (cmd === 'wc' && arg.startsWith('--f')) {
            return false;
          }
          if (arg.startsWith('-')) {
            if (arg.includes('=')) {
              const val = arg.slice(arg.indexOf('=') + 1);
              if (
                isPathEscapingWorkspace(val, effectiveWorkspace, effectiveCwd)
              ) {
                return false;
              }
              continue;
            }

            try {
              const stat = fs.lstatSync(path.resolve(effectiveCwd, arg), {
                throwIfNoEntry: false,
              });
              if (!stat) {
                continue;
              }
            } catch {
              continue;
            }
          }
        }
        if (isPathEscapingWorkspace(arg, effectiveWorkspace, effectiveCwd)) {
          return false;
        }
      }
      return true;
    }

    if (cmd === 'grep') {
      let passedDoubleDash = false;
      for (let i = 1; i < args.length; i++) {
        const arg = args[i];
        if (!passedDoubleDash) {
          if (arg === '--') {
            passedDoubleDash = true;
            continue;
          }
          if (arg === '-') {
            continue;
          }
          if (
            arg.startsWith('--der') ||
            hasClusteredShortFlag(arg, 'R', GREP_VALUE_SHORT_FLAGS) ||
            hasClusteredShortFlag(arg, 'S', GREP_VALUE_SHORT_FLAGS)
          ) {
            return false;
          }
          if (arg === '--file' || arg.startsWith('--file=')) {
            const fileArg = arg.startsWith('--file=')
              ? arg.slice(7)
              : args[++i];
            if (
              !fileArg ||
              isPathEscapingWorkspace(fileArg, effectiveWorkspace, effectiveCwd)
            ) {
              return false;
            }
            continue;
          }
          const shortFileMatch = extractClusteredShortFileArg(
            arg,
            args[i + 1],
            GREP_VALUE_SHORT_FLAGS,
          );
          if (shortFileMatch.matched) {
            if (shortFileMatch.consumedNext) {
              i++;
            }
            if (
              !shortFileMatch.fileArg ||
              isPathEscapingWorkspace(
                shortFileMatch.fileArg,
                effectiveWorkspace,
                effectiveCwd,
              )
            ) {
              return false;
            }
            continue;
          }
          if (arg.startsWith('-')) {
            if (arg.includes('=')) {
              const val = arg.slice(arg.indexOf('=') + 1);
              if (
                isPathEscapingWorkspace(val, effectiveWorkspace, effectiveCwd)
              ) {
                return false;
              }
              continue;
            }

            try {
              const stat = fs.lstatSync(path.resolve(effectiveCwd, arg), {
                throwIfNoEntry: false,
              });
              if (!stat) {
                continue;
              }
            } catch {
              continue;
            }
          }
        }
        if (isPathEscapingWorkspace(arg, effectiveWorkspace, effectiveCwd)) {
          return false;
        }
      }
      return true;
    }

    return true;
  }

  // Intentionally require exact lowercase `base64` (unlike `isDangerousCommand`,
  // which uses `normalizeCommand`) so mixed-case and `.exe` variants fail
  // closed even on case-insensitive macOS APFS via `isTrustedCommandPath`;
  // Windows routes separately via `windows/commandSafety.ts` without `base64`.
  if (
    cmd === 'base64' ||
    (getPlatformPath().basename(cmd) === 'base64' &&
      isTrustedCommandPath(cmd, TRUSTED_BASE64_EXECUTABLES))
  ) {
    return isBase64CommandSafe(args, {
      cwd: effectiveCwd,
      workspaceRoot: effectiveWorkspace,
    });
  }

  if (cmd === 'uniq') {
    return isUniqCommandSafe(args, {
      cwd: effectiveCwd,
      workspaceRoot: effectiveWorkspace,
    });
  }

  if (cmd === 'find') {
    const unsafeOptions = new Set([
      '-exec',
      '-execdir',
      '-ok',
      '-okdir',
      '-delete',
      '-fls',
      '-fprint',
      '-fprint0',
      '-fprintf',
      '-L',
      '-follow',
      '-files0-from',
    ]);
    if (
      args.some(
        (arg) => unsafeOptions.has(arg) || arg.startsWith('-files0-from='),
      )
    ) {
      return false;
    }
    let passedDoubleDash = false;
    let seenNonOption = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (!passedDoubleDash) {
        if (arg === '--') {
          passedDoubleDash = true;
          continue;
        }
        if (/^-[HLPEXdsx]*L/.test(arg)) {
          return false;
        }
        if (arg.startsWith('-')) {
          if (arg.includes('=')) {
            const val = arg.slice(arg.indexOf('=') + 1);
            if (
              isPathEscapingWorkspace(val, effectiveWorkspace, effectiveCwd)
            ) {
              return false;
            }
            continue;
          }
          // BSD/macOS find accepts leading `-f <path>`, `-f<path>`, and
          // clustered options like `-Hf<path>` / `-Lf<path>` before paths.
          if (!seenNonOption && /^-[HLPEXdsx]*f/.test(arg)) {
            const fIdx = arg.indexOf('f');
            const pathArg =
              fIdx < arg.length - 1 ? arg.slice(fIdx + 1) : args[++i];
            if (
              !pathArg ||
              isPathEscapingWorkspace(pathArg, effectiveWorkspace, effectiveCwd)
            ) {
              return false;
            }
            continue;
          }
          continue;
        }
      }
      seenNonOption = true;
      if (isPathEscapingWorkspace(arg, effectiveWorkspace, effectiveCwd)) {
        return false;
      }
    }
    return true;
  }

  if (isRipgrepCommand(cmd)) {
    if (!isTrustedCommandPath(cmd, TRUSTED_RIPGREP_EXECUTABLES)) return false;

    if (hasUnsafeRipgrepArgs(args, { blockFollow: true })) {
      return false;
    }

    let passedDoubleDash = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (!passedDoubleDash) {
        if (arg === '--') {
          passedDoubleDash = true;
          continue;
        }
        if (
          arg === '--in' ||
          arg.startsWith('--in=') ||
          arg === '--in0' ||
          arg.startsWith('--in0=')
        ) {
          // Target paths read from file contents or stdin cannot be verified
          // statically against the workspace boundary.
          return false;
        }
        if (arg === '--file' || arg.startsWith('--file=')) {
          const fileArg =
            arg === '--file' ? args[++i] : arg.slice('--file='.length);
          if (
            !fileArg ||
            (fileArg !== '-' &&
              isPathEscapingWorkspace(
                fileArg,
                effectiveWorkspace,
                effectiveCwd,
              ))
          ) {
            return false;
          }
          continue;
        }
        if (arg === '--ignore-file' || arg.startsWith('--ignore-file=')) {
          const fileArg =
            arg === '--ignore-file'
              ? args[++i]
              : arg.slice('--ignore-file='.length);
          if (
            !fileArg ||
            isPathEscapingWorkspace(fileArg, effectiveWorkspace, effectiveCwd)
          ) {
            return false;
          }
          continue;
        }
        if (arg.startsWith('--')) {
          if (arg.includes('=')) {
            const val = arg.slice(arg.indexOf('=') + 1);
            if (
              isPathEscapingWorkspace(val, effectiveWorkspace, effectiveCwd)
            ) {
              return false;
            }
            continue;
          }
          if (RG_VALUE_LONG_FLAGS.has(arg)) {
            if (i + 1 >= args.length) {
              return false;
            }
            i++;
          }
          continue;
        }
        if (arg.startsWith('-') && arg !== '-') {
          let handledFileOption = false;
          let consumesNextArg = false;
          for (let j = 1; j < arg.length; j++) {
            const ch = arg[j];
            if (ch === 'f') {
              const rest = arg.slice(j + 1);
              if (rest.length > 0) {
                if (rest.startsWith('=')) {
                  const stripped = rest.slice(1);
                  if (
                    !stripped ||
                    (stripped !== '-' &&
                      isPathEscapingWorkspace(
                        stripped,
                        effectiveWorkspace,
                        effectiveCwd,
                      )) ||
                    isPathEscapingWorkspace(
                      rest,
                      effectiveWorkspace,
                      effectiveCwd,
                    )
                  ) {
                    return false;
                  }
                } else if (
                  rest !== '-' &&
                  isPathEscapingWorkspace(
                    rest,
                    effectiveWorkspace,
                    effectiveCwd,
                  )
                ) {
                  return false;
                }
              } else {
                const fileArg = args[++i];
                if (
                  !fileArg ||
                  (fileArg !== '-' &&
                    isPathEscapingWorkspace(
                      fileArg,
                      effectiveWorkspace,
                      effectiveCwd,
                    ))
                ) {
                  return false;
                }
              }
              handledFileOption = true;
              break;
            }
            if (RG_VALUE_SHORT_FLAGS.has(ch)) {
              if (j + 1 === arg.length) {
                consumesNextArg = true;
              }
              break;
            }
          }
          if (handledFileOption) {
            continue;
          }
          if (consumesNextArg) {
            if (i + 1 >= args.length) {
              return false;
            }
            try {
              const stat = fs.lstatSync(path.resolve(effectiveCwd, arg), {
                throwIfNoEntry: false,
              });
              if (
                stat &&
                isPathEscapingWorkspace(arg, effectiveWorkspace, effectiveCwd)
              ) {
                return false;
              }
            } catch {
              // Ignore lstat errors for option tokens
            }
            i++;
            continue;
          }
          if (arg.includes('=')) {
            const val = arg.slice(arg.indexOf('=') + 1);
            if (
              isPathEscapingWorkspace(val, effectiveWorkspace, effectiveCwd)
            ) {
              return false;
            }
            continue;
          }

          try {
            const stat = fs.lstatSync(path.resolve(effectiveCwd, arg), {
              throwIfNoEntry: false,
            });
            if (!stat) {
              continue;
            }
          } catch {
            continue;
          }
        }
      }
      if (isPathEscapingWorkspace(arg, effectiveWorkspace, effectiveCwd)) {
        return false;
      }
    }

    return true;
  }

  if (cmd === 'git') {
    return isSafeGitCommand(args, {
      isPathEscaping: (arg, currentCwd) =>
        isPathEscapingWorkspace(
          arg,
          effectiveWorkspace,
          currentCwd ?? effectiveCwd,
        ),
      resolveNextCwd: (dirArg, currentCwd) => {
        const base = currentCwd ?? effectiveCwd;
        const next =
          resolvePathFollowingSymlinks(dirArg, base) ??
          path.resolve(base, dirArg);
        try {
          return resolveToRealPath(next);
        } catch {
          return next;
        }
      },
      initialCwd: effectiveCwd,
    });
  }

  if (cmd === 'sed') {
    // Special-case sed -n {N|M,N}p
    if (args.length <= 4 && args[1] === '-n' && isValidSedNArg(args[2])) {
      if (args[3]) {
        if (
          isPathEscapingWorkspace(args[3], effectiveWorkspace, effectiveCwd)
        ) {
          return false;
        }
      }
      return true;
    }
    return false;
  }

  return false;
}

type ReadOnlyGitSubcommand = 'status' | 'log' | 'diff' | 'show' | 'branch';

const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set<string>([
  'status',
  'log',
  'diff',
  'show',
  'branch',
]);

function isReadOnlyGitSubcommand(
  value: string,
): value is ReadOnlyGitSubcommand {
  return READ_ONLY_GIT_SUBCOMMANDS.has(value);
}

/**
 * Checks whether a command token refers to the `git` executable regardless of
 * directory prefix or Windows executable extension (`.exe`, `.cmd`, `.bat`).
 */
export function isGitCommand(cmd: string): boolean {
  const slashIdx = Math.max(cmd.lastIndexOf('/'), cmd.lastIndexOf('\\'));
  const base = cmd.slice(slashIdx + 1).toLowerCase();
  return (
    base === 'git' ||
    base === 'git.exe' ||
    base === 'git.cmd' ||
    base === 'git.bat'
  );
}

export interface SafeGitCommandOptions {
  isPathEscaping: (arg: string, currentCwd?: string) => boolean;
  resolveNextCwd?: (dirArg: string, currentCwd?: string) => string;
  initialCwd?: string;
}

interface ParsedGitInvocation {
  idx: number;
  subcommand: ReadOnlyGitSubcommand | null;
  hasUnsafeGlobalOption: boolean;
  hasPathEscape: boolean;
  finalCwd: string | undefined;
}

/**
 * Parses global git options preceding the subcommand, detecting unsafe global
 * options (such as `-c`, `--config-env`, `--exec-path`, `-p`/`--paginate`,
 * `--attr-source`) and optionally validating path-taking global options
 * (`-C`, `--git-dir`, `--work-tree`) against workspace boundaries.
 *
 * Mirrors real `git` semantics by applying all `-C` directory changes before
 * validating relative `--git-dir` and `--work-tree` values against the final
 * working directory.
 */
function parseGitInvocation(
  args: readonly string[],
  options?: SafeGitCommandOptions,
): ParsedGitInvocation {
  const isPathEscaping = options?.isPathEscaping;
  const resolveNextCwd = options?.resolveNextCwd;
  let hasUnsafeGlobalOption = false;
  let hasPathEscape = false;
  let runningCwd = options?.initialCwd;
  const deferredGlobalPaths: string[] = [];

  const finalize = (
    idx: number,
    subcommand: ReadOnlyGitSubcommand | null,
  ): ParsedGitInvocation => {
    if (isPathEscaping) {
      for (const pathArg of deferredGlobalPaths) {
        if (isPathEscaping(pathArg, runningCwd)) {
          hasPathEscape = true;
          break;
        }
      }
    }
    return {
      idx,
      subcommand,
      hasUnsafeGlobalOption,
      hasPathEscape,
      finalCwd: runningCwd,
    };
  };

  for (let idx = 1; idx < args.length; idx++) {
    const arg = args[idx];

    if (
      arg === '-c' ||
      arg === '--config-env' ||
      arg === '--exec-path' ||
      arg === '--attr-source'
    ) {
      hasUnsafeGlobalOption = true;
      idx++;
      continue;
    }

    if (
      (arg.startsWith('-c') && arg.length > 2) ||
      arg.startsWith('--config-env=') ||
      arg.startsWith('--exec-path=') ||
      arg.startsWith('--attr-source=') ||
      arg === '-p' ||
      arg === '--paginate'
    ) {
      hasUnsafeGlobalOption = true;
      continue;
    }

    if (arg === '-C' || (arg.startsWith('-C') && arg.length > 2)) {
      const dirArg = arg.length > 2 ? arg.slice(2) : args[++idx];
      if (!dirArg) {
        hasPathEscape = true;
      } else if (isPathEscaping) {
        if (isPathEscaping(dirArg, runningCwd)) {
          hasPathEscape = true;
        } else if (resolveNextCwd) {
          runningCwd = resolveNextCwd(dirArg, runningCwd);
        }
      }
      continue;
    }

    if (
      arg === '--git-dir' ||
      arg.startsWith('--git-dir=') ||
      arg === '--work-tree' ||
      arg.startsWith('--work-tree=')
    ) {
      const eqIdx = arg.indexOf('=');
      const pathArg = eqIdx !== -1 ? arg.slice(eqIdx + 1) : args[++idx];
      if (!pathArg) {
        hasPathEscape = true;
      } else {
        deferredGlobalPaths.push(pathArg);
      }
      continue;
    }

    if (arg === '--namespace' || arg === '--super-prefix') {
      idx++;
      continue;
    }

    if (
      arg.startsWith('--namespace=') ||
      arg.startsWith('--super-prefix=') ||
      arg.startsWith('-')
    ) {
      continue;
    }

    const lowerSub = arg.toLowerCase();
    if (isReadOnlyGitSubcommand(lowerSub)) {
      return finalize(idx, lowerSub);
    }

    return finalize(-1, null);
  }

  return finalize(-1, null);
}

/**
 * Checks whether non-flag / post-`--` arguments (or `-O`/`--orderfile` values)
 * passed to read-only git subcommands point outside the workspace — closing
 * implicit `git diff --no-index` reads of external files.
 */
function gitSubcommandPathsEscapeWorkspace(
  subcommandArgs: readonly string[],
  isPathEscaping: (arg: string, currentCwd?: string) => boolean,
  finalCwd: string | undefined,
): boolean {
  let passedDoubleDash = false;
  for (let i = 0; i < subcommandArgs.length; i++) {
    const arg = subcommandArgs[i];
    if (!passedDoubleDash) {
      if (arg === '--') {
        passedDoubleDash = true;
        continue;
      }
      if (arg === '-O' || arg === '--orderfile') {
        const orderFile = subcommandArgs[++i];
        if (!orderFile || isPathEscaping(orderFile, finalCwd)) {
          return true;
        }
        continue;
      }
      if (arg.startsWith('-O') && arg.length > 2) {
        if (isPathEscaping(arg.slice(2), finalCwd)) {
          return true;
        }
        continue;
      }
      if (arg.startsWith('--orderfile=')) {
        const orderFile = arg.slice('--orderfile='.length);
        if (!orderFile || isPathEscaping(orderFile, finalCwd)) {
          return true;
        }
        continue;
      }
      if (arg.startsWith('-')) {
        continue;
      }
    }
    if (isPathEscaping(arg, finalCwd)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates that a `git` command is strictly read-only, has no unsafe global
 * options, and does not access paths outside the workspace via `-C`,
 * `--git-dir`, `--work-tree`, or subcommand file arguments (including implicit
 * `git diff --no-index`). Shared between POSIX and Windows classifiers.
 */
export function isSafeGitCommand(
  args: readonly string[],
  options: SafeGitCommandOptions,
): boolean {
  const { idx, subcommand, hasUnsafeGlobalOption, hasPathEscape, finalCwd } =
    parseGitInvocation(args, options);

  if (hasUnsafeGlobalOption || hasPathEscape || !subcommand) {
    return false;
  }

  const subcommandArgs = args.slice(idx + 1);

  if (['status', 'log', 'diff', 'show'].includes(subcommand)) {
    return (
      gitSubcommandArgsAreReadOnly(subcommandArgs) &&
      !subcommandArgs.includes('--no-index') &&
      !gitSubcommandPathsEscapeWorkspace(
        subcommandArgs,
        options.isPathEscaping,
        finalCwd,
      )
    );
  }

  if (subcommand === 'branch') {
    return (
      gitSubcommandArgsAreReadOnly(subcommandArgs) &&
      gitBranchIsReadOnly(subcommandArgs)
    );
  }

  return false;
}

/**
 * Checks whether a `git` command contains explicitly dangerous global options
 * or mutating/code-executing subcommand flags. Shared between POSIX and
 * Windows classifiers.
 */
export function isDangerousGitCommand(args: readonly string[]): boolean {
  const { idx, subcommand, hasUnsafeGlobalOption } = parseGitInvocation(args);

  if (hasUnsafeGlobalOption) {
    return true;
  }

  if (!subcommand) {
    // It's a git command we don't recognize as explicitly safe.
    return false;
  }

  const subcommandArgs = args.slice(idx + 1);

  if (['status', 'log', 'diff', 'show'].includes(subcommand)) {
    return !gitSubcommandArgsAreReadOnly(subcommandArgs);
  }

  if (subcommand === 'branch') {
    return !(
      gitSubcommandArgsAreReadOnly(subcommandArgs) &&
      gitBranchIsReadOnly(subcommandArgs)
    );
  }

  return false;
}

/**
 * Validates that the arguments for safe git subcommands (like `status`, `log`,
 * `diff`, `show`) do not contain flags that could cause mutations or execute
 * arbitrary commands (e.g., `--output`, `--exec`).
 *
 * @param args - Arguments passed to the git subcommand.
 * @returns true if the arguments only represent read-only operations.
 */
function gitSubcommandArgsAreReadOnly(args: readonly string[]): boolean {
  const unsafeFlags = new Set([
    '--output',
    '--ext-diff',
    '--textconv',
    '--exec',
    '--paginate',
  ]);

  return !args.some(
    (arg) =>
      unsafeFlags.has(arg) ||
      arg.startsWith('--output=') ||
      arg.startsWith('--exec='),
  );
}

/**
 * Validates that `git branch` is only used for read operations
 * (e.g., listing branches) rather than creating, deleting, or renaming branches.
 *
 * @param args - Arguments passed to `git branch`.
 * @returns true if it's purely a listing/read-only branch command.
 */
function gitBranchIsReadOnly(args: readonly string[]): boolean {
  if (args.length === 0) return true;

  let sawReadOnlyFlag = false;
  for (const arg of args) {
    if (
      [
        '--list',
        '-l',
        '--show-current',
        '-a',
        '--all',
        '-r',
        '--remotes',
        '-v',
        '-vv',
        '--verbose',
      ].includes(arg)
    ) {
      sawReadOnlyFlag = true;
    } else if (arg.startsWith('--format=')) {
      sawReadOnlyFlag = true;
    } else {
      return false;
    }
  }
  return sawReadOnlyFlag;
}

/**
 * Ensures that a `sed` command argument is a valid line-printing instruction
 * (e.g., `10p` or `5,10p`), preventing unsafe script execution in `sed`.
 *
 * @param arg - The script argument passed to `sed -n`.
 * @returns true if it's a valid, safe print command.
 */
function isValidSedNArg(arg: string | undefined): boolean {
  if (!arg) return false;

  if (!arg.endsWith('p')) return false;
  const core = arg.slice(0, -1);

  const parts = core.split(',');
  if (parts.length === 1) {
    const num = parts[0];
    return num.length > 0 && /^\d+$/.test(num);
  } else if (parts.length === 2) {
    const a = parts[0];
    const b = parts[1];
    return a.length > 0 && b.length > 0 && /^\d+$/.test(a) && /^\d+$/.test(b);
  }

  return false;
}

/**
 * Validates BSD and GNU `base64` arguments, failing closed on any output or
 * unknown option and checking all input path operands (attached, separate,
 * or after `--`) against the workspace boundary.
 */
function isBase64CommandSafe(
  args: string[],
  options: { cwd: string; workspaceRoot: string },
): boolean {
  const { cwd: effectiveCwd, workspaceRoot: effectiveWorkspace } = options;
  let passedDoubleDash = false;
  const isAllowedInputOperand = (val: string): boolean =>
    val === '-' ||
    !isPathEscapingWorkspace(val, effectiveWorkspace, effectiveCwd);

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];

    if (passedDoubleDash) {
      if (!isAllowedInputOperand(arg)) {
        return false;
      }
      continue;
    }

    if (arg === '--') {
      passedDoubleDash = true;
      continue;
    }

    if (arg === '-') {
      continue;
    }

    if (arg.startsWith('--')) {
      if (
        arg === '--decode' ||
        arg === '--ignore-garbage' ||
        arg === '--help' ||
        arg === '--version'
      ) {
        continue;
      }
      if (arg === '--input' || arg.startsWith('--input=')) {
        const val =
          arg === '--input' ? args[++i] : arg.slice('--input='.length);
        if (
          !val ||
          (val.startsWith('-') && val !== '-') ||
          !isAllowedInputOperand(val)
        ) {
          return false;
        }
        continue;
      }
      if (
        arg === '--wrap' ||
        arg === '--break' ||
        arg.startsWith('--wrap=') ||
        arg.startsWith('--break=')
      ) {
        const eqIdx = arg.indexOf('=');
        const val = eqIdx === -1 ? args[++i] : arg.slice(eqIdx + 1);
        if (!val || !/^\d+$/.test(val)) {
          return false;
        }
        continue;
      }
      // Fail closed on --output, abbreviated getopt_long flags, or unknown long flags
      return false;
    }

    if (arg.startsWith('-')) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (ch === 'd' || ch === 'D' || ch === 'h') {
          continue;
        }
        if (ch === 'b' || ch === 'w') {
          const rest = arg.slice(j + 1);
          const val = rest.length > 0 ? rest : args[++i];
          if (!val || !/^\d+$/.test(val)) {
            return false;
          }
          break;
        }
        if (ch === 'i') {
          const rest = arg.slice(j + 1);
          if (rest.length > 0) {
            if (
              (rest.startsWith('-') && rest !== '-') ||
              !isAllowedInputOperand(rest)
            ) {
              return false;
            }
          } else {
            const nextArg = args[i + 1];
            // On BSD base64, `-i` unconditionally consumes the next token as
            // its input filename (even `--` or `-d`). Fail closed on empty or
            // dash-prefixed next tokens other than literal stdin `-`.
            // When `nextArg === undefined`, trailing `-i` is intentionally
            // allowed so GNU `--ignore-garbage` pipelines (`base64 -d -i`)
            // pass while BSD fails safely at runtime with no escaping operand.
            if (nextArg !== undefined) {
              if (
                !nextArg ||
                (nextArg.startsWith('-') && nextArg !== '-') ||
                !isAllowedInputOperand(nextArg)
              ) {
                return false;
              }
              i++;
            }
          }
          break;
        }
        // Fail closed on 'o' (output) or any unknown short flag
        return false;
      }
      continue;
    }

    if (!isAllowedInputOperand(arg)) {
      return false;
    }
  }

  return true;
}

/**
 * Checks whether a `base64` invocation uses an output-writing option
 * (`-o`, `--output`, clustered `-o`, or abbreviated `--o...`) before `--`.
 */
function isBase64CommandDangerous(args: string[]): boolean {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      break;
    }
    if (arg === '-') {
      continue;
    }
    if (arg.startsWith('--')) {
      // Non-dash tokens are ignored on the next iteration; only consume `--`
      // when a value-taking option (including getopt_long abbreviations)
      // consumes `--` as its operand instead of terminating option parsing.
      if (
        arg.length >= 3 &&
        ('--input'.startsWith(arg) ||
          '--wrap'.startsWith(arg) ||
          '--break'.startsWith(arg))
      ) {
        if (args[i + 1] === '--') {
          i++;
        }
        continue;
      }
      if (arg.startsWith('--o')) {
        return true;
      }
      continue;
    }
    if (arg.startsWith('-')) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (ch === 'o') {
          return true;
        }
        if (ch === 'i' || ch === 'b' || ch === 'w') {
          if (j + 1 === arg.length && args[i + 1] === '--') {
            i++;
          }
          break;
        }
      }
    }
  }
  return false;
}

const UNIQ_BOOLEAN_SHORT_FLAGS = new Set(['c', 'd', 'D', 'i', 'u', 'z']);
const UNIQ_VALUE_SHORT_FLAGS = new Set(['f', 's', 'w']);
const UNIQ_BOOLEAN_LONG_FLAGS = new Set([
  '--count',
  '--repeated',
  '--ignore-case',
  '--unique',
  '--zero-terminated',
  '--help',
  '--version',
]);
const UNIQ_VALUE_LONG_FLAGS = new Set([
  '--skip-fields',
  '--skip-chars',
  '--check-chars',
]);
const UNIQ_ALL_REPEATED_METHODS = new Set(['none', 'prepend', 'separate']);
const UNIQ_GROUP_METHODS = new Set(['separate', 'prepend', 'append', 'both']);

/**
 * Validates POSIX, BSD, and GNU `uniq` arguments, failing closed on any
 * second operand (which overwrites an output file), trailing arguments after
 * the first positional operand (which BSD `uniq` treats as an output path),
 * or unknown/invalid flags, and checking any input path against the workspace.
 */
function isUniqCommandSafe(
  args: string[],
  options: { cwd: string; workspaceRoot: string },
): boolean {
  const { cwd: effectiveCwd, workspaceRoot: effectiveWorkspace } = options;
  let passedDoubleDash = false;
  let positionalCount = 0;

  const isAllowedInputOperand = (val: string): boolean =>
    val === '-' ||
    (val.length > 0 &&
      !isPathEscapingWorkspace(val, effectiveWorkspace, effectiveCwd));

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];

    // On BSD/macOS, `uniq` stops option parsing at the first positional operand
    // and treats any second argument (even `-c` or `--`) as an output file.
    // On GNU, a second positional operand also overwrites the output file.
    if (positionalCount > 0) {
      return false;
    }

    if (passedDoubleDash) {
      if (!isAllowedInputOperand(arg)) {
        return false;
      }
      positionalCount++;
      continue;
    }

    if (arg === '--') {
      passedDoubleDash = true;
      continue;
    }

    if (arg === '-') {
      positionalCount++;
      continue;
    }

    if (arg.startsWith('--')) {
      if (UNIQ_BOOLEAN_LONG_FLAGS.has(arg)) {
        continue;
      }
      if (arg === '--all-repeated' || arg.startsWith('--all-repeated=')) {
        if (arg.startsWith('--all-repeated=')) {
          const method = arg.slice('--all-repeated='.length);
          if (!UNIQ_ALL_REPEATED_METHODS.has(method)) {
            return false;
          }
        }
        continue;
      }
      if (arg === '--group' || arg.startsWith('--group=')) {
        if (arg.startsWith('--group=')) {
          const method = arg.slice('--group='.length);
          if (!UNIQ_GROUP_METHODS.has(method)) {
            return false;
          }
        }
        continue;
      }
      const eqIdx = arg.indexOf('=');
      const optName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
      if (UNIQ_VALUE_LONG_FLAGS.has(optName)) {
        const val = eqIdx === -1 ? args[++i] : arg.slice(eqIdx + 1);
        if (!val || !/^\d+$/.test(val)) {
          return false;
        }
        continue;
      }
      // Fail closed on abbreviated getopt_long flags or unknown long flags
      return false;
    }

    if (arg.startsWith('-')) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (UNIQ_BOOLEAN_SHORT_FLAGS.has(ch)) {
          continue;
        }
        if (UNIQ_VALUE_SHORT_FLAGS.has(ch)) {
          const rest = arg.slice(j + 1);
          const val = rest.length > 0 ? rest : args[++i];
          if (!val || !/^\d+$/.test(val)) {
            return false;
          }
          break;
        }
        // Fail closed on obsolete `-N` numeric flags or unknown short flags
        return false;
      }
      continue;
    }

    // Fail closed on obsolete `+N` skip-chars syntax
    if (/^\+\d+$/.test(arg)) {
      return false;
    }

    if (!isAllowedInputOperand(arg)) {
      return false;
    }
    positionalCount++;
  }

  return true;
}

/**
 * Checks whether a `uniq` invocation can write to an output file on either
 * POSIX/BSD (any second argument after the input operand, including `-`) or
 * GNU (`uniq [OPTION]... INPUT OUTPUT`).
 */
function isUniqCommandDangerous(args: string[]): boolean {
  let passedDoubleDash = false;
  let positionalCount = 0;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];

    if (positionalCount > 0) {
      return true;
    }

    if (passedDoubleDash) {
      positionalCount++;
      continue;
    }

    if (arg === '--') {
      passedDoubleDash = true;
      continue;
    }

    if (arg === '-') {
      positionalCount++;
      continue;
    }

    if (arg.startsWith('--')) {
      if (!arg.includes('=')) {
        if (
          (arg.length >= 8 && '--skip-fields'.startsWith(arg)) ||
          (arg.length >= 8 && '--skip-chars'.startsWith(arg)) ||
          (arg.length >= 4 && '--check-chars'.startsWith(arg))
        ) {
          i++;
        }
      }
      continue;
    }

    if (arg.startsWith('-')) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (UNIQ_VALUE_SHORT_FLAGS.has(ch)) {
          if (j + 1 === arg.length) {
            i++;
          }
          break;
        }
      }
      continue;
    }

    positionalCount++;
  }

  return false;
}

const RG_UNSAFE_LONG_FLAGS_WITH_ARGS = new Set(['--pre', '--hostname-bin']);
const RG_UNSAFE_LONG_FLAGS_WITHOUT_ARGS = new Set(['--search-zip']);
const RG_VALUE_LONG_FLAGS = new Set([
  '--after-context',
  '--before-context',
  '--color',
  '--colors',
  '--context',
  '--context-separator',
  '--dfa-size-limit',
  '--encoding',
  '--engine',
  '--field-context-separator',
  '--field-match-separator',
  '--file',
  '--generate',
  '--glob',
  '--glob-not',
  '--hyperlink-format',
  '--iglob',
  '--ignore-file',
  '--in',
  '--in0',
  '--max-bytes',
  '--max-columns',
  '--max-count',
  '--max-depth',
  '--maxdepth',
  '--max-filesize',
  '--path-separator',
  '--pre-glob',
  '--regex-size-limit',
  '--regexp',
  '--replace',
  '--sort',
  '--sortr',
  '--threads',
  '--type',
  '--type-add',
  '--type-clear',
  '--type-not',
]);

/**
 * Checks whether a ripgrep (`rg`) invocation uses an unsafe execution flag
 * (`--pre`, `--hostname-bin`, `--search-zip`, or `-z`, including clustered
 * short flags such as `-iz`) before `--`, while skipping option values of
 * value-taking flags such as `-e` or `-g`. When `blockFollow` is true, also
 * rejects symlink-following flags (`-L` / `--follow`, including clustered `-iL`).
 */
function hasUnsafeRipgrepArgs(
  args: string[],
  options?: { blockFollow?: boolean },
): boolean {
  const blockFollow = options?.blockFollow ?? false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      break;
    }
    if (arg === '-') {
      continue;
    }
    if (arg.startsWith('--')) {
      if (
        RG_UNSAFE_LONG_FLAGS_WITHOUT_ARGS.has(arg) ||
        (blockFollow && arg === '--follow')
      ) {
        return true;
      }
      for (const opt of RG_UNSAFE_LONG_FLAGS_WITH_ARGS) {
        if (arg === opt || arg.startsWith(opt + '=')) {
          return true;
        }
      }
      if (RG_VALUE_LONG_FLAGS.has(arg)) {
        i++;
      }
      continue;
    }
    if (arg.startsWith('-')) {
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (ch === 'z' || (blockFollow && ch === 'L')) {
          return true;
        }
        if (RG_VALUE_SHORT_FLAGS.has(ch)) {
          if (j + 1 === arg.length) {
            i++;
          }
          break;
        }
      }
    }
  }
  return false;
}

/**
 * Checks if a command with its arguments is explicitly known to be dangerous
 * and should be blocked or require strict user confirmation. This catches
 * destructive commands like `rm -rf`, `sudo`, and commands with execution
 * flags like `find -exec`.
 *
 * @param args - The command and its arguments.
 * @returns true if the command is identified as dangerous, false otherwise.
 */
export function isDangerousCommand(
  args: string[],
  _cwd?: string,
  _workspaceRoot?: string,
): boolean {
  if (!args || args.length === 0) {
    return false;
  }

  const cmd = args[0];

  if (cmd === 'ln') {
    const isSymbolic = args.some(
      (arg) =>
        arg === '-s' ||
        arg === '--symbolic' ||
        (arg.startsWith('-') && !arg.startsWith('--') && arg.includes('s')),
    );
    if (isSymbolic) {
      return true;
    }
  }

  if (cmd === 'rm') {
    return args[1] === '-f' || args[1] === '-rf' || args[1] === '-fr';
  }

  if (cmd === 'sudo') {
    return isDangerousCommand(args.slice(1));
  }

  if (cmd === 'find') {
    const unsafeOptions = new Set([
      '-exec',
      '-execdir',
      '-ok',
      '-okdir',
      '-delete',
      '-fls',
      '-fprint',
      '-fprint0',
      '-fprintf',
    ]);
    return args.some((arg) => unsafeOptions.has(arg));
  }

  if (normalizeCommand(cmd) === 'rg') {
    return hasUnsafeRipgrepArgs(args);
  }

  if (isGitCommand(cmd)) {
    return isDangerousGitCommand(args);
  }

  if (normalizeCommand(cmd) === 'base64') {
    return isBase64CommandDangerous(args);
  }

  if (normalizeCommand(cmd) === 'uniq') {
    return isUniqCommandDangerous(args);
  }

  return false;
}
