/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initializeShellParsers,
  splitCommands,
  splitCommandsAsync,
  isDefaultSplitCommands,
  stripShellWrapper,
} from '../../utils/shell-utils.js';
import {
  hasBlockedPathSegment,
  isSubpath,
  resolveToRealPath,
} from '../../utils/paths.js';
import {
  isDangerousGitCommand,
  isGitCommand,
  isSafeGitCommand,
} from '../utils/commandSafety.js';

const WINDOWS_OPERATOR_DELIMITERS = new Set([
  '(',
  ')',
  '{',
  '}',
  ';',
  '|',
  '&',
  '<',
  '>',
]);

/**
 * Tokenizes a Windows (PowerShell / CMD) shell command without POSIX
 * backslash-stripping or silent `$VAR` expansion.
 *
 * Returns `null` on unterminated quotes so callers fail closed.
 */
export function tokenizeWindowsShellCommand(command: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  const flush = () => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (quote === "'") {
      if (ch === "'") {
        if (command[i + 1] === "'") {
          current += "'";
          i++;
        } else {
          quote = null;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '`' && i + 1 < command.length) {
        // Keep PowerShell backtick escapes visible so safety checks fail closed.
        current += ch + command[i + 1];
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (/[\s\u0085]/.test(ch)) {
      flush();
      continue;
    }

    if (WINDOWS_OPERATOR_DELIMITERS.has(ch)) {
      flush();
      tokens.push(ch);
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    return null;
  }

  flush();
  return tokens;
}

/**
 * Determines if a command is strictly approved for execution on Windows.
 * A command is approved if it's composed entirely of tools explicitly listed in `approvedTools`
 * OR if it's composed of known safe, read-only Windows commands.
 *
 * @param command - The full command string to execute.
 * @param args - The arguments for the command.
 * @param approvedTools - A list of explicitly approved tool names (e.g., ['npm', 'git']).
 * @param cwd - Optional working directory
 * @param workspaceRoot - Optional workspace root directory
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

  const pipelineCommands = isDefaultSplitCommands(splitCommands)
    ? await splitCommandsAsync(stripped)
    : splitCommands(stripped);

  // Fallback for simple commands or parsing failures
  if (pipelineCommands.length === 0) {
    return (
      tools.includes(command) ||
      isKnownSafeCommand([command, ...args], cwd, workspaceRoot)
    );
  }

  // Check every segment of the pipeline
  return pipelineCommands.every((cmdString) => {
    const trimmed = cmdString.trim();
    if (!trimmed) return true;

    const parsedArgs = tokenizeWindowsShellCommand(trimmed);
    if (parsedArgs === null) return false;
    if (parsedArgs.length === 0) return true;

    let root = parsedArgs[0].toLowerCase();
    if (root.endsWith('.exe')) {
      root = root.slice(0, -4);
    }
    // The segment is approved if the root tool is in the allowlist OR if the whole segment is safe.
    return (
      tools.some((t) => t.toLowerCase() === root) ||
      isKnownSafeCommand(parsedArgs, cwd, workspaceRoot)
    );
  });
}

function resolvePathFollowingSymlinksWin32(
  arg: string,
  cwd: string,
): string | null {
  // Fail closed on Windows drive-relative paths (e.g. `C:..\outside`, `D:secret.txt`)
  // because they depend on per-drive working directory state that cannot be verified statically.
  if (/^[A-Za-z]:(?![/\\])/.test(arg)) {
    return null;
  }

  let base: string;
  let rest: string;
  if (arg === '~' || arg.startsWith('~/') || arg.startsWith('~\\')) {
    base = os.homedir();
    rest = arg.slice(2);
  } else if (path.win32.isAbsolute(arg) || path.isAbsolute(arg)) {
    const parsed = path.win32.parse(arg);
    base = parsed.root || path.win32.resolve(arg);
    rest = parsed.root ? arg.slice(parsed.root.length) : '';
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

  const segments = rest.split(/[/\\]+/);
  for (const seg of segments) {
    if (!seg || seg === '.') {
      continue;
    }
    if (seg === '..') {
      curr = path.win32.dirname(curr);
      continue;
    }
    curr = path.win32.join(curr, seg);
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

// Include PowerShell SpecialChars (NextLine \u0085, Unicode dashes \u2013-\u2015,
// and Unicode smart quotes \u2018-\u201e) so lexer-level smuggling fails closed.
const WINDOWS_UNSAFE_PATH_TOKEN_REGEX =
  /[$`%!,*?[\](){};|&<>@\u0085\u2013-\u2015\u2018-\u201e]/;
const WINDOWS_UNSAFE_SWITCH_TOKEN_REGEX =
  /[$`%!(){};|&<>@,\u0085\u2013-\u2015\u2018-\u201e]/;

function isPathEscapingWorkspace(
  arg: string,
  workspaceRoot: string,
  cwd: string,
  checkBlockedSegments = false,
): boolean {
  if (!arg || typeof arg !== 'string') return false;

  if (WINDOWS_UNSAFE_PATH_TOKEN_REGEX.test(arg)) {
    return true;
  }

  // Only allow a single-letter absolute drive prefix (e.g. `C:\...` or `C:/...`)
  // with no additional colons. Rejects PowerShell providers (`FileSystem::...`),
  // multi-character PSDrives (`Env:\`, `HKLM:\`), drive-relative paths (`D:foo`),
  // leading colons, and NTFS alternate data streams.
  const colonIdx = arg.indexOf(':');
  if (colonIdx !== -1) {
    if (
      colonIdx !== 1 ||
      !/^[A-Za-z]:[/\\]/.test(arg) ||
      arg.indexOf(':', 2) !== -1
    ) {
      return true;
    }
  }

  if (
    arg.startsWith('~') &&
    arg !== '~' &&
    !arg.startsWith('~/') &&
    !arg.startsWith('~\\')
  ) {
    return true;
  }

  const resolved = resolvePathFollowingSymlinksWin32(arg, cwd);
  if (resolved === null) {
    return true;
  }

  if (isSubpath(workspaceRoot, resolved)) {
    return checkBlockedSegments
      ? hasBlockedRelativeSegmentWin32(workspaceRoot, resolved)
      : false;
  }

  try {
    const realWorkspace = fs.realpathSync(workspaceRoot);
    if (realWorkspace !== workspaceRoot && isSubpath(realWorkspace, resolved)) {
      return checkBlockedSegments
        ? hasBlockedRelativeSegmentWin32(realWorkspace, resolved)
        : false;
    }
  } catch {
    // workspaceRoot does not exist on disk; rely on lexical workspaceRoot check above.
  }

  return true;
}

function isPathOutsideOrBlockedWin32(
  arg: string,
  workspaceRoot: string,
  cwd: string,
): boolean {
  return isPathEscapingWorkspace(arg, workspaceRoot, cwd, true);
}

function hasBlockedRelativeSegmentWin32(
  workspaceRoot: string,
  resolvedPath: string,
): boolean {
  let root = path.win32.resolve(workspaceRoot);
  let target = path.win32.resolve(resolvedPath);
  if (
    process.platform === 'win32' &&
    (root.includes('~') || target.includes('~'))
  ) {
    try {
      root = resolveToRealPath(root);
      target = resolveToRealPath(target);
    } catch {
      // Keep resolved lexical paths if realpath resolution fails
    }
  }
  return hasBlockedPathSegment(path.win32.relative(root, target));
}

/**
 * Checks if a Windows command is known to be safe (read-only).
 */
export function isKnownSafeCommand(
  args: string[],
  cwd?: string,
  workspaceRoot?: string,
): boolean {
  if (!args || args.length === 0) return false;
  let cmd = args[0].toLowerCase();
  if (cmd.endsWith('.exe')) {
    cmd = cmd.slice(0, -4);
  }

  let effectiveWorkspace = workspaceRoot
    ? path.win32.isAbsolute(workspaceRoot)
      ? path.win32.resolve(workspaceRoot)
      : path.resolve(workspaceRoot)
    : cwd
      ? path.win32.isAbsolute(cwd)
        ? path.win32.resolve(cwd)
        : path.resolve(cwd)
      : process.cwd();
  try {
    effectiveWorkspace = resolveToRealPath(effectiveWorkspace);
  } catch {
    // Keep resolved path on failure
  }

  let effectiveCwd = cwd
    ? path.win32.isAbsolute(cwd)
      ? path.win32.resolve(cwd)
      : path.resolve(cwd)
    : effectiveWorkspace;
  try {
    effectiveCwd = resolveToRealPath(effectiveCwd);
  } catch {
    // Keep resolved path on failure
  }

  if (
    effectiveCwd !== effectiveWorkspace &&
    (!isSubpath(effectiveWorkspace, effectiveCwd) ||
      hasBlockedRelativeSegmentWin32(effectiveWorkspace, effectiveCwd))
  ) {
    return false;
  }

  // Native Windows/PowerShell safe commands
  const safeCommands = new Set([
    '__read',
    '__write',
    'dir',
    'type',
    'echo',
    'cd',
    'pwd',
    'whoami',
    'hostname',
    'ver',
    'vol',
    'systeminfo',
    'attrib',
    'findstr',
    'sort',
    'more',
    'get-childitem',
    'get-content',
    'get-location',
    'get-help',
    'get-process',
    'get-service',
    'select-string',
  ]);

  if (safeCommands.has(cmd)) {
    // Reject unresolved PowerShell/CMD expansions, drive-qualified file variables
    // (e.g. `echo ${D:\outside\secret.txt}`), subexpressions, and operators across
    // all safe commands before any command-specific allow path.
    for (let i = 1; i < args.length; i++) {
      if (WINDOWS_UNSAFE_SWITCH_TOKEN_REGEX.test(args[i])) {
        return false;
      }
    }

    if (cmd === 'cd') {
      let hasPath = false;
      for (let i = 1; i < args.length; i++) {
        const arg = args[i];
        const isSwitch = arg.startsWith('-');
        if (isSwitch) {
          const eqIdx = arg.indexOf('=');
          const colonIdx = arg.indexOf(':');
          const sepIdx =
            eqIdx !== -1 && colonIdx !== -1
              ? Math.min(eqIdx, colonIdx)
              : eqIdx !== -1
                ? eqIdx
                : colonIdx;
          if (sepIdx !== -1) {
            hasPath = true;
            const val = arg.slice(sepIdx + 1);
            if (
              isPathOutsideOrBlockedWin32(val, effectiveWorkspace, effectiveCwd)
            ) {
              return false;
            }
          }
          continue;
        }
        hasPath = true;
        if (
          isPathOutsideOrBlockedWin32(arg, effectiveWorkspace, effectiveCwd)
        ) {
          return false;
        }
      }
      if (!hasPath) {
        if (
          isPathOutsideOrBlockedWin32('~', effectiveWorkspace, effectiveCwd)
        ) {
          return false;
        }
      }
      return true;
    }

    const fileReadingCommands = new Set([
      'dir',
      'type',
      'attrib',
      'more',
      'findstr',
      'get-childitem',
      'get-content',
      'get-help',
      'select-string',
      '__read',
      'sort',
    ]);

    // Only classic CMD utilities accept `/` switches; PowerShell cmdlets and
    // aliases (`dir`, `type`) treat `/foo` as a drive-root path.
    const cmdSlashSwitchCommands = new Set([
      'attrib',
      'more',
      'findstr',
      'sort',
    ]);

    const psNonPathValueSwitches = new Set([
      '-exclude',
      '-include',
      '-filter',
      '-pattern',
      '-encoding',
      '-delimiter',
      '-totalcount',
      '-head',
      '-first',
      '-tail',
      '-last',
      '-readcount',
      '-depth',
      '-attributes',
      '-context',
      '-culture',
    ]);
    const psPathValueSwitches = new Set([
      '-path',
      '-literalpath',
      '-lp',
      '-pspath',
    ]);
    const psCommandsWithNamedSwitches = new Set([
      'get-childitem',
      'dir',
      'get-content',
      'select-string',
    ]);
    const isPsPatternSwitch = (prefix: string): boolean =>
      prefix.length >= 5 && '-pattern'.startsWith(prefix);
    const isPsPathValueSwitch = (prefix: string): boolean =>
      psPathValueSwitches.has(prefix) ||
      (prefix.length >= 4 && '-literalpath'.startsWith(prefix));

    if (fileReadingCommands.has(cmd)) {
      const acceptsSlashSwitch = cmdSlashSwitchCommands.has(cmd);
      const takesPositionalPattern =
        cmd === 'select-string' || cmd === 'findstr';
      let hasExplicitPattern = false;
      let passedDoubleDash = false;
      const positionalArgs: string[] = [];
      for (let i = 1; i < args.length; i++) {
        const arg = args[i];
        if (!passedDoubleDash) {
          if (arg === '--') {
            passedDoubleDash = true;
            continue;
          }
          const isSwitch =
            arg.startsWith('-') ||
            (acceptsSlashSwitch &&
              arg.startsWith('/') &&
              /^\/(?:[a-zA-Z0-9?]|[a-zA-Z0-9?]{1,4}:.*)$/.test(arg));
          if (isSwitch) {
            if (cmd === 'get-childitem' || cmd === 'dir') {
              const lowerArg = arg.toLowerCase();
              if (lowerArg.startsWith('-fol')) {
                return false;
              }
            }
            if (cmd === 'sort') {
              const lowerArg = arg.toLowerCase();
              if (
                lowerArg.startsWith('/o') ||
                lowerArg.startsWith('--o') ||
                (lowerArg.startsWith('-') &&
                  !lowerArg.startsWith('--') &&
                  lowerArg.includes('o'))
              ) {
                return false;
              }
            }
            const eqIdx = arg.indexOf('=');
            const colonIdx = arg.indexOf(':');
            const sepIdx =
              eqIdx !== -1 && colonIdx !== -1
                ? Math.min(eqIdx, colonIdx)
                : eqIdx !== -1
                  ? eqIdx
                  : colonIdx;
            const switchPrefix = (
              sepIdx !== -1 ? arg.slice(0, sepIdx) : arg
            ).toLowerCase();
            let isFindstrLiteralPatternSwitch = false;
            if (cmd === 'findstr') {
              if (
                switchPrefix !== '/off' &&
                switchPrefix !== '-off' &&
                switchPrefix !== '/offline' &&
                switchPrefix !== '-offline' &&
                switchPrefix.includes('f')
              ) {
                return false;
              }
              isFindstrLiteralPatternSwitch =
                /^[-/][a-z]*c$/.test(switchPrefix) &&
                !switchPrefix.includes('g');
              if (
                isFindstrLiteralPatternSwitch ||
                switchPrefix.includes('c') ||
                switchPrefix.includes('g')
              ) {
                hasExplicitPattern = true;
              }
            }
            if (sepIdx !== -1) {
              const val = arg.slice(sepIdx + 1);
              const isSelectStringPattern =
                cmd === 'select-string' && isPsPatternSwitch(switchPrefix);
              if (isSelectStringPattern) {
                hasExplicitPattern = true;
              }
              const isNonPathSwitchVal =
                (cmd === 'findstr' && isFindstrLiteralPatternSwitch) ||
                (psCommandsWithNamedSwitches.has(cmd) &&
                  (psNonPathValueSwitches.has(switchPrefix) ||
                    isSelectStringPattern));
              if (
                isNonPathSwitchVal
                  ? isPathEscapingWorkspace(
                      val,
                      effectiveWorkspace,
                      effectiveCwd,
                    )
                  : isPathOutsideOrBlockedWin32(
                      val,
                      effectiveWorkspace,
                      effectiveCwd,
                    )
              ) {
                return false;
              }
              continue;
            }

            let existingHyphenEntry = false;
            if (arg.startsWith('-')) {
              try {
                const stat = fs.lstatSync(
                  path.win32.resolve(effectiveCwd, arg),
                  {
                    throwIfNoEntry: false,
                  },
                );
                existingHyphenEntry = Boolean(stat);
              } catch {
                existingHyphenEntry = false;
              }
            }

            if (
              existingHyphenEntry &&
              isPathOutsideOrBlockedWin32(arg, effectiveWorkspace, effectiveCwd)
            ) {
              return false;
            }

            if (psCommandsWithNamedSwitches.has(cmd)) {
              if (isPsPathValueSwitch(switchPrefix)) {
                const pathVal = args[++i];
                if (
                  !pathVal ||
                  isPathOutsideOrBlockedWin32(
                    pathVal,
                    effectiveWorkspace,
                    effectiveCwd,
                  )
                ) {
                  return false;
                }
                continue;
              }
              const isSelectStringPattern =
                cmd === 'select-string' && isPsPatternSwitch(switchPrefix);
              if (
                psNonPathValueSwitches.has(switchPrefix) ||
                isSelectStringPattern
              ) {
                if (isSelectStringPattern) {
                  hasExplicitPattern = true;
                }
                if (i + 1 < args.length) {
                  const val = args[++i];
                  if (
                    isPathEscapingWorkspace(
                      val,
                      effectiveWorkspace,
                      effectiveCwd,
                    )
                  ) {
                    return false;
                  }
                }
                continue;
              }
            }
            continue;
          }
        }
        positionalArgs.push(arg);
      }

      const firstFileIdx =
        takesPositionalPattern && !hasExplicitPattern ? 1 : 0;
      if (
        takesPositionalPattern &&
        !hasExplicitPattern &&
        positionalArgs.length > 0
      ) {
        if (
          isPathEscapingWorkspace(
            positionalArgs[0],
            effectiveWorkspace,
            effectiveCwd,
          )
        ) {
          return false;
        }
      }
      for (let i = firstFileIdx; i < positionalArgs.length; i++) {
        if (
          isPathOutsideOrBlockedWin32(
            positionalArgs[i],
            effectiveWorkspace,
            effectiveCwd,
          )
        ) {
          return false;
        }
      }
      return true;
    }

    return true;
  }

  // We allow git on Windows if it's read-only, using the same logic as POSIX
  if (cmd === 'git') {
    return isSafeGitCommand(args, {
      isPathEscaping: (arg, currentCwd) =>
        isPathEscapingWorkspace(
          arg,
          effectiveWorkspace,
          currentCwd ?? effectiveCwd,
        ),
      isPathBlocked: (arg, currentCwd) =>
        isPathOutsideOrBlockedWin32(
          arg,
          effectiveWorkspace,
          currentCwd ?? effectiveCwd,
        ),
      resolveNextCwd: (dirArg, currentCwd) => {
        const base = currentCwd ?? effectiveCwd;
        const next =
          resolvePathFollowingSymlinksWin32(dirArg, base) ??
          path.win32.resolve(base, dirArg);
        try {
          return resolveToRealPath(next);
        } catch {
          return next;
        }
      },
      initialCwd: effectiveCwd,
    });
  }

  return false;
}

/**
 * Checks if a Windows command is explicitly dangerous.
 */
export function isDangerousCommand(
  args: string[],
  _cwd?: string,
  _workspaceRoot?: string,
): boolean {
  if (!args || args.length === 0) return false;
  let cmd = args[0].toLowerCase();
  if (cmd.endsWith('.exe')) {
    cmd = cmd.slice(0, -4);
  }

  const dangerous = new Set([
    'del',
    'erase',
    'rd',
    'rmdir',
    'net',
    'reg',
    'sc',
    'format',
    'mklink',
    'takeown',
    'icacls',
    'powershell', // prevent shell escapes
    'pwsh',
    'cmd',
    'remove-item',
    'stop-process',
    'stop-service',
    'set-item',
    'new-item',
  ]);

  if (isGitCommand(args[0])) {
    return isDangerousGitCommand(args);
  }

  return dangerous.has(cmd);
}
