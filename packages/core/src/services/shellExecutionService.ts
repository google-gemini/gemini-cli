/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import stripAnsi from 'strip-ansi';
import { getPty, type PtyImplementation } from '../utils/getPty.js';
import { spawn as cpSpawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import type { Writable } from 'node:stream';
import os from 'node:os';
import fs, { mkdirSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { IPty } from '@lydell/node-pty';
import {
  getShellConfiguration,
  resolveExecutable,
  GEMINI_CLI_IN_SHELL_ENV_VAR,
  GEMINI_CLI_IN_SHELL_ENV_VAR_VALUE,
  type ShellType,
} from '../utils/shell-utils.js';
import { isBinary, truncateString } from '../utils/textUtils.js';
import pkg from '@xterm/headless';
import { debugLogger } from '../utils/debugLogger.js';
import { Storage } from '../config/storage.js';
import {
  serializeTerminalToObject,
  type AnsiOutput,
} from '../utils/terminalSerializer.js';
import {
  sanitizeEnvironment,
  type EnvironmentSanitizationConfig,
} from './environmentSanitization.js';
import {
  NoopSandboxManager,
  type SandboxManager,
  type SandboxPermissions,
} from './sandboxManager.js';
import type { SandboxConfig } from '../config/config.js';
import { killProcessGroup } from '../utils/process-utils.js';
import { isNodeError } from '../utils/errors.js';
import {
  ExecutionLifecycleService,
  type ExecutionHandle,
  type ExecutionOutputEvent,
  type ExecutionResult,
} from './executionLifecycleService.js';
const { Terminal } = pkg;

const MAX_CHILD_PROCESS_BUFFER_SIZE = 16 * 1024 * 1024; // 16MB

const PTY_ORPHAN_FD_SEARCH_RANGE = 8;
const DARWIN_DEV_MAJOR_SHIFT = 24;
const DARWIN_DEV_MAJOR_MASK = 0xff;
const STDERR_FILENO = 2;

/**
 * Internal/undocumented properties of `@lydell/node-pty`'s Unix implementation.
 *
 * Rationale & Why Public API Is Insufficient:
 * The public `IPty` interface does not expose the underlying master file descriptor (`fd`)
 * or the slave pseudo-terminal device path (`ptsName`). Accessing these properties is
 * required to perform synchronous cleanup of leaked/orphan file descriptors (both master
 * and slave) on macOS immediately after spawning, preventing system-wide PTY descriptor
 * exhaustion.
 */
export interface UnixPtyInternal {
  fd?: number;
  ptsName?: string;
}

/**
 * An environment variable that is set for shell executions. This can be used
 * by downstream executables and scripts to identify that they were executed
 * from within Gemini CLI.
 */
export const GEMINI_CLI_IDENTIFICATION_ENV_VAR = 'GEMINI_CLI';

/**
 * The value of {@link GEMINI_CLI_IDENTIFICATION_ENV_VAR}
 */
export const GEMINI_CLI_IDENTIFICATION_ENV_VAR_VALUE = '1';

// We want to allow shell outputs that are close to the context window in size.
// 50,000 lines is roughly equivalent to a large context window while preventing
// excessive V8 heap growth in @xterm/headless circular buffers.
export const SCROLLBACK_LIMIT = 50000;

const BASH_SHOPT_OPTIONS = 'promptvars nullglob extglob nocaseglob dotglob';
const BASH_SHOPT_GUARD = `shopt -u ${BASH_SHOPT_OPTIONS};`;

function ensurePromptvarsDisabled(command: string, shell: ShellType): string {
  if (shell !== 'bash') {
    return command;
  }

  const trimmed = command.trimStart();
  if (trimmed.startsWith(BASH_SHOPT_GUARD)) {
    return command;
  }

  return `${BASH_SHOPT_GUARD} ${command}`;
}

// On Windows, a new ConPTY session inherits its codepage from the system
// OEMCP (microsoft/terminal `src/host/settings.cpp:41` defaults
// `_uCodePage` to `Globals.uiOEMCP`, set from `GetOEMCP()` in
// `srvinit.cpp:44`). On locales without "Beta: Use Unicode UTF-8 for
// worldwide language support" the OEMCP is a legacy codepage (e.g. 850,
// 866, 936, 932), and conhost converts every byte from the child via
// `MultiByteToWideChar(gci.OutputCP, ...)` in `_stream.cpp:341-343`,
// turning UTF-8 output from child processes (perl, python, node, ...)
// into mojibake.
//
// `CreatePseudoConsole` does not accept a codepage argument
// (microsoft/terminal#9174 — open as a feature request). The only way
// to set the ConPTY codepage is from inside the new session via
// `SetConsoleOutputCP` (intercepted by conhost in `getset.cpp:1144`).
// Prefix the command with `chcp 65001` so the first thing the new
// session does is switch its codepage to UTF-8.
function injectUtf8CodepageForPty(
  command: string,
  shell: ShellType,
  isWindows: boolean,
  usingPty: boolean,
): string {
  if (!isWindows || !usingPty) {
    return command;
  }
  if (shell === 'powershell') {
    return `chcp 65001 >$null;${command}`;
  }
  if (shell === 'cmd') {
    return `chcp 65001>nul&${command}`;
  }
  return command;
}

/** A structured result from a shell command execution. */
export type ShellExecutionResult = ExecutionResult;

/** A handle for an ongoing shell execution. */
export type ShellExecutionHandle = ExecutionHandle;

export interface ShellExecutionConfig {
  additionalPermissions?: SandboxPermissions;
  terminalWidth?: number;
  terminalHeight?: number;
  pager?: string;
  showColor?: boolean;
  defaultFg?: string;
  defaultBg?: string;
  sanitizationConfig: EnvironmentSanitizationConfig;
  sandboxManager: SandboxManager;
  // Used for testing
  disableDynamicLineTrimming?: boolean;
  scrollback?: number;
  maxSerializedLines?: number;
  sandboxConfig?: SandboxConfig;
  backgroundCompletionBehavior?: 'inject' | 'notify' | 'silent';
  originalCommand?: string;
  sessionId?: string;
  env?: Record<string, string | undefined>;
  tempDir?: string;
}

/**
 * Describes a structured event emitted during shell command execution.
 */
export type ShellOutputEvent = ExecutionOutputEvent;

/**
 * Internal/undocumented properties of `@lydell/node-pty`'s Windows agent (`WindowsPtyAgent`).
 *
 * Rationale & Why Public API Is Insufficient:
 * The public `IPty` interface only exposes high-level `onExit` and `resize()` methods:
 * 1. On Windows ConPTY, `IPty.onExit` is only emitted when the named-pipe data socket (`_socket`)
 *    closes after `conoutSocketWorker` emits `'ready_datapipe'`. For fast-exiting processes,
 *    the native OS process exit callback (`RegisterWaitForSingleObject` -> `_$onProcessExit`)
 *    can complete before `'ready_datapipe'` attaches the socket close listener or while
 *    `conhost.exe` retains open pipe handles, causing `IPty.onExit` to never fire. Accessing
 *    `_$onProcessExit` and `_exitCode`/`exitCode` allows `ShellExecutionService` to detect
 *    OS-level process termination and schedule a deterministic drain-and-finalize fallback.
 * 2. When `IPty.resize()` is called before the first `'data'` event (`_isReady === false`),
 *    `WindowsTerminal` queues `() => _agent.resize(cols, rows)` into an internal `_deferreds` array
 *    outside the caller's synchronous `try/catch` block. If the process exits before the first
 *    `'data'` event arrives, flushing `_deferreds` synchronously inside `net.Socket.emit('data')`
 *    throws an uncaught `Error('Cannot resize a pty that has already exited')`, aborting
 *    cleanup. Wrapping `_agent.resize` and checking `_exitCode`/`exitCode` prevents this crash.
 */
export interface WindowsPtyAgentInternal {
  _exitCode?: number;
  exitCode?: number;
  resize?: (cols: number, rows: number) => void;
  _$onProcessExit?: (exitCode: number) => void;
}

export type DestroyablePty = IPty &
  UnixPtyInternal & {
    destroy?: () => void;
    _agent?: WindowsPtyAgentInternal;
  };

interface ActivePty {
  ptyProcess: DestroyablePty;
  headlessTerminal: pkg.Terminal;
  maxSerializedLines?: number;
  command: string;
  sessionId?: string;
  cancelRender?: () => void;
  tempDir?: string;
}

interface ActiveChildProcess {
  process: ChildProcess;
  state: {
    output: string;
    truncated: boolean;
    sniffChunks: Buffer[];
    binaryBytesReceived: number;
  };
  command: string;
  sessionId?: string;
  tempDir?: string;
}

const isAnsiOutputEqual = (
  a: string | AnsiOutput | null,
  b: AnsiOutput,
): boolean => {
  if (!Array.isArray(a) || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const lineA = a[i];
    const lineB = b[i];
    if (lineA.length !== lineB.length) {
      return false;
    }
    for (let j = 0; j < lineA.length; j++) {
      const tokA = lineA[j];
      const tokB = lineB[j];
      if (
        tokA.text !== tokB.text ||
        tokA.bold !== tokB.bold ||
        tokA.italic !== tokB.italic ||
        tokA.underline !== tokB.underline ||
        tokA.dim !== tokB.dim ||
        tokA.inverse !== tokB.inverse ||
        tokA.isUninitialized !== tokB.isUninitialized ||
        tokA.fg !== tokB.fg ||
        tokA.bg !== tokB.bg
      ) {
        return false;
      }
    }
  }
  return true;
};

const findLastContentLine = (
  buffer: pkg.IBuffer,
  startLine: number,
): number => {
  const lineCount = buffer.length;
  for (let i = lineCount - 1; i >= startLine; i--) {
    const line = buffer.getLine(i);
    if (line && line.translateToString(true).length > 0) {
      return i;
    }
  }
  return -1;
};

const getFullBufferText = (
  terminal: pkg.Terminal,
  startLine = 0,
  maxBytes = MAX_CHILD_PROCESS_BUFFER_SIZE,
): string => {
  const buffer = terminal.buffer.active;
  const lastContentLine = findLastContentLine(buffer, startLine);

  if (lastContentLine === -1 || lastContentLine < startLine) return '';

  const logicalLinesReversed: string[] = [];
  let currentLogicalLineChunks: string[] = [];
  let accumulatedChars = 0;

  for (let i = lastContentLine; i >= startLine; i--) {
    const line = buffer.getLine(i);
    let trimRight = true;
    if (i + 1 <= lastContentLine) {
      const nextLine = buffer.getLine(i + 1);
      if (nextLine?.isWrapped) {
        trimRight = false;
      }
    }

    const lineContent = line ? line.translateToString(trimRight) : '';
    currentLogicalLineChunks.push(lineContent);

    if (!line?.isWrapped) {
      const logicalLine =
        currentLogicalLineChunks.length === 1
          ? currentLogicalLineChunks[0]
          : currentLogicalLineChunks.reverse().join('');
      currentLogicalLineChunks = [];
      logicalLinesReversed.push(logicalLine);
      accumulatedChars +=
        logicalLine.length + (logicalLinesReversed.length > 1 ? 1 : 0);

      if (maxBytes > 0 && accumulatedChars >= maxBytes) {
        break;
      }
    }
  }

  if (currentLogicalLineChunks.length > 0) {
    logicalLinesReversed.push(currentLogicalLineChunks.reverse().join(''));
  }

  const fullText = logicalLinesReversed.reverse().join('\n');
  if (maxBytes > 0 && fullText.length > maxBytes) {
    return fullText.slice(-maxBytes);
  }
  return fullText;
};

const writeBufferToLogStream = (
  terminal: pkg.Terminal,
  stream: fs.WriteStream,
  startLine = 0,
): number => {
  const buffer = terminal.buffer.active;
  const lastContentLine = findLastContentLine(buffer, startLine);

  if (lastContentLine === -1 || lastContentLine < startLine) return startLine;

  for (let i = startLine; i <= lastContentLine; i++) {
    const line = buffer.getLine(i);
    if (!line) {
      stream.write('\n');
      continue;
    }

    let trimRight = true;
    if (i + 1 <= lastContentLine) {
      const nextLine = buffer.getLine(i + 1);
      if (nextLine?.isWrapped) {
        trimRight = false;
      }
    }

    const lineContent = line.translateToString(trimRight);
    const stripped = stripAnsi(lineContent);

    if (line.isWrapped) {
      stream.write(stripped);
    } else {
      if (i > startLine) {
        stream.write('\n');
      }
      stream.write(stripped);
    }
  }

  // Ensure it ends with a newline if we wrote anything and the next line is not wrapped
  if (lastContentLine >= startLine) {
    const nextLine = terminal.buffer.active.getLine(lastContentLine + 1);
    if (!nextLine?.isWrapped) {
      stream.write('\n');
    }
  }

  return lastContentLine + 1;
};

/**
 * A centralized service for executing shell commands with robust process
 * management, cross-platform compatibility, and streaming output capabilities.
 *
 */

export type BackgroundProcess = {
  pid: number;
  command: string;
  status: 'running' | 'exited';
  exitCode?: number | null;
  signal?: number | null;
};

export type BackgroundProcessRecord = Omit<BackgroundProcess, 'pid'> & {
  startTime: number;
  endTime?: number;
  tempDir?: string;
  logPath?: string;
};

export class ShellExecutionService {
  private static activePtys = new Map<number, ActivePty>();
  private static activeChildProcesses = new Map<number, ActiveChildProcess>();
  private static backgroundLogPids = new Set<number>();
  private static backgroundLogStreams = new Map<number, fs.WriteStream>();
  private static backgroundTempDirs = new Map<number, string>();
  private static backgroundProcessHistory = new Map<
    string, // sessionId
    Map<number, BackgroundProcessRecord>
  >();

  static getLogDir(): string {
    return path.join(Storage.getGlobalTempDir(), 'background-processes');
  }

  private static formatShellBackgroundCompletion(
    pid: number,
    sessionId: string,
    behavior: string,
    output: string,
    error?: Error,
  ): string {
    const status = error ? `with error: ${error.message}` : 'successfully';
    const logHint = this.getBackgroundProcess(pid, sessionId)?.logPath
      ? ` Use read_background_output with PID ${pid} to read the log.`
      : '';
    const message = `[Background command completed ${status}.${logHint}]`;

    if (behavior === 'inject') {
      const truncated = truncateString(output, 5000);
      return `${message}\n\n${truncated}`;
    }

    return message;
  }

  static getBackgroundProcess(
    pid: number,
    sessionId: string,
  ): Readonly<BackgroundProcessRecord> | undefined {
    return this.backgroundProcessHistory.get(sessionId)?.get(pid);
  }

  static isBackgroundLogActive(logPath: string): boolean {
    const name = path.basename(logPath);
    const owner = /^background-\d+-(\d+)-[\da-f-]+\.log$/.exec(name);
    // A shared marker identifies an open log even if the shell has exited and
    // its output is still draining. Legacy logs only have the shell PID.
    const pid = Number(owner?.[1] ?? /^background-(\d+)\.log$/.exec(name)?.[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
      return false;
    }
    if (owner) {
      try {
        fs.statSync(`${logPath}.active`);
      } catch (error) {
        return !isNodeError(error) || error.code !== 'ENOENT';
      }
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return !isNodeError(error) || error.code !== 'ESRCH';
    }
  }

  private static removeBackgroundLogMarker(markerPath: string): void {
    try {
      fs.unlinkSync(markerPath);
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') {
        debugLogger.warn('Failed to remove background log marker:', error);
      }
    }
  }

  private static openBackgroundLog(pid: number): {
    logPath: string;
    stream: fs.WriteStream;
  } {
    const logDir = this.getLogDir();
    mkdirSync(logDir, { recursive: true, mode: 0o700 });

    for (let attempt = 0; ; attempt++) {
      const logPath = path.join(
        logDir,
        `background-${pid}-${process.pid}-${randomUUID()}.log`,
      );
      let fd: number;
      try {
        fd = fs.openSync(logPath, 'wx', 0o600);
      } catch (error) {
        if (isNodeError(error) && error.code === 'EEXIST' && attempt < 2) {
          continue;
        }
        throw error;
      }

      const markerPath = `${logPath}.active`;
      let marked = false;
      try {
        fs.writeFileSync(markerPath, '', { flag: 'wx', mode: 0o600 });
        marked = true;
        const stream = fs.createWriteStream(logPath, { fd });
        stream.once('close', () => this.removeBackgroundLogMarker(markerPath));
        return { logPath, stream };
      } catch (error) {
        fs.closeSync(fd);
        if (marked) {
          this.removeBackgroundLogMarker(markerPath);
        }
        throw error;
      }
    }
  }

  private static syncBackgroundLog(pid: number, content: string): void {
    if (!this.backgroundLogPids.has(pid)) return;

    const stream = this.backgroundLogStreams.get(pid);
    if (stream && !stream.destroyed && content) {
      // Strip ANSI escape codes before logging
      stream.write(stripAnsi(content));
    }
  }

  private static async cleanupLogStream(pid: number): Promise<void> {
    const tempDir = this.backgroundTempDirs.get(pid);
    this.backgroundTempDirs.delete(pid);
    const rmPromise = tempDir
      ? fsPromises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
      : Promise.resolve();

    const stream = this.backgroundLogStreams.get(pid);
    this.backgroundLogStreams.delete(pid);
    this.backgroundLogPids.delete(pid);
    if (stream && !stream.closed) {
      await new Promise<void>((resolve) => {
        // A destroyed stream may still be closing its file descriptor.
        stream.once('close', resolve);
        if (!stream.destroyed) {
          try {
            stream.end();
          } catch (error) {
            debugLogger.warn('Failed to end background log stream:', error);
            stream.destroy();
          }
        }
      });
    }

    await rmPromise;
  }

  /**
   * Executes a shell command using `node-pty`, capturing all output and lifecycle events.
   *
   * @param commandToExecute The exact command string to run.
   * @param cwd The working directory to execute the command in.
   * @param onOutputEvent A callback for streaming structured events about the execution, including data chunks and status updates.
   * @param abortSignal An AbortSignal to terminate the process and its children.
   * @returns An object containing the process ID (pid) and a promise that
   *          resolves with the complete execution result.
   */
  static async execute(
    commandToExecute: string,
    cwd: string,
    onOutputEvent: (event: ShellOutputEvent) => void,
    abortSignal: AbortSignal,
    shouldUseNodePty: boolean,
    shellExecutionConfig: ShellExecutionConfig,
  ): Promise<ShellExecutionHandle> {
    if (shouldUseNodePty) {
      const ptyInfo = await getPty();
      if (ptyInfo) {
        try {
          return await this.executeWithPty(
            commandToExecute,
            cwd,
            onOutputEvent,
            abortSignal,
            shellExecutionConfig,
            ptyInfo,
          );
        } catch {
          // Fallback to child_process
        }
      }
    }

    return this.childProcessFallback(
      commandToExecute,
      cwd,
      onOutputEvent,
      abortSignal,
      shellExecutionConfig,
      shouldUseNodePty,
    );
  }

  private static appendAndTruncate(
    currentBuffer: string,
    chunk: string,
    maxSize: number,
  ): { newBuffer: string; truncated: boolean } {
    const chunkLength = chunk.length;
    const currentLength = currentBuffer.length;
    const newTotalLength = currentLength + chunkLength;

    if (newTotalLength <= maxSize) {
      return { newBuffer: currentBuffer + chunk, truncated: false };
    }

    // Truncation is needed.
    if (chunkLength >= maxSize) {
      // The new chunk is larger than or equal to the max buffer size.
      // The new buffer will be the tail of the new chunk.
      return {
        newBuffer: chunk.substring(chunkLength - maxSize),
        truncated: true,
      };
    }

    // The combined buffer exceeds the max size, but the new chunk is smaller than it.
    // We need to truncate the current buffer from the beginning to make space.
    const charsToTrim = newTotalLength - maxSize;
    const truncatedBuffer = currentBuffer.substring(charsToTrim);
    return { newBuffer: truncatedBuffer + chunk, truncated: true };
  }

  private static async prepareExecution(
    commandToExecute: string,
    cwd: string,
    shellExecutionConfig: ShellExecutionConfig,
    isInteractive: boolean,
    usingPty: boolean,
  ): Promise<{
    program: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    cwd: string;
    cleanup?: () => void;
  }> {
    const sandboxManager =
      shellExecutionConfig.sandboxManager ?? new NoopSandboxManager();

    // 1. Determine Shell Configuration
    const isWindows = os.platform() === 'win32';
    const isStrictSandbox =
      isWindows &&
      shellExecutionConfig.sandboxConfig?.enabled &&
      shellExecutionConfig.sandboxConfig?.command === 'windows-native' &&
      !shellExecutionConfig.sandboxConfig?.networkAccess;

    let { executable, argsPrefix, shell } = getShellConfiguration();
    if (isStrictSandbox) {
      shell = 'cmd';
      argsPrefix = ['/c'];
      executable = 'cmd.exe';
    }

    const resolvedExecutable = resolveExecutable(executable) ?? executable;

    const guardedCommand = ensurePromptvarsDisabled(commandToExecute, shell);
    const finalCommand = injectUtf8CodepageForPty(
      guardedCommand,
      shell,
      isWindows,
      usingPty,
    );
    const spawnArgs = [...argsPrefix, finalCommand];

    // 2. Prepare Environment
    const sourceEnv = shellExecutionConfig.env ?? process.env;
    const gitConfigKeys: string[] = [];
    for (const key in sourceEnv) {
      if (key.startsWith('GIT_CONFIG_')) {
        gitConfigKeys.push(key);
      }
    }

    const sanitizationConfig = {
      ...shellExecutionConfig.sanitizationConfig,
      allowedEnvironmentVariables: [
        ...(shellExecutionConfig.sanitizationConfig
          .allowedEnvironmentVariables || []),
        ...gitConfigKeys,
      ],
    };

    const sanitizedEnv = sanitizeEnvironment(sourceEnv, sanitizationConfig);

    const baseEnv: Record<string, string | undefined> = {
      ...sanitizedEnv,
      [GEMINI_CLI_IDENTIFICATION_ENV_VAR]:
        GEMINI_CLI_IDENTIFICATION_ENV_VAR_VALUE,
      [GEMINI_CLI_IN_SHELL_ENV_VAR]: GEMINI_CLI_IN_SHELL_ENV_VAR_VALUE,
      TERM: 'xterm-256color',
      PAGER: shellExecutionConfig.pager ?? 'cat',
      GIT_PAGER: shellExecutionConfig.pager ?? 'cat',
    };

    // Ensure all GIT_CONFIG_* variables are preserved even if they were redacted
    for (const key of gitConfigKeys) {
      baseEnv[key] = sourceEnv[key];
    }

    if (!baseEnv['GIT_CONFIG_GLOBAL']) {
      delete baseEnv['GIT_CONFIG_GLOBAL'];
    }

    let gitConfigCount = parseInt(baseEnv['GIT_CONFIG_COUNT'] || '0', 10);
    const devNullPath = os.platform() === 'win32' ? 'NUL' : '/dev/null';

    baseEnv['GIT_CONFIG_SYSTEM'] = devNullPath;
    baseEnv['GIT_CONFIG_NOSYSTEM'] = '1';

    sanitizationConfig.allowedEnvironmentVariables.push(
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_SYSTEM',
      'GIT_CONFIG_NOSYSTEM',
    );

    const defaultGitOverrides: Array<[string, string]> = [
      ['credential.helper', ''],
      ['core.fsmonitor', ''],
      ['core.hooksPath', ''],
      ['core.sshCommand', ''],
      ['core.pager', 'cat'],
      ['core.editor', ''],
      ['sequence.editor', ''],
    ];

    for (const [overrideKey, overrideVal] of defaultGitOverrides) {
      const keyVar = `GIT_CONFIG_KEY_${gitConfigCount}`;
      const valVar = `GIT_CONFIG_VALUE_${gitConfigCount}`;
      sanitizationConfig.allowedEnvironmentVariables.push(keyVar, valVar);
      baseEnv[keyVar] = overrideKey;
      baseEnv[valVar] = overrideVal;
      gitConfigCount++;
    }

    baseEnv['GIT_CONFIG_COUNT'] = gitConfigCount.toString();

    Object.assign(baseEnv, {
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GH_PROMPT_DISABLED: '1',
      GCM_INTERACTIVE: 'never',
      DISPLAY: '',
      DBUS_SESSION_BUS_ADDRESS: '',
    });

    // 3. Prepare Sandboxed Command
    const sandboxedCommand = await sandboxManager.prepareCommand({
      command: resolvedExecutable,
      args: spawnArgs,
      env: baseEnv,
      cwd,
      policy: {
        ...shellExecutionConfig,
        ...(shellExecutionConfig.sandboxConfig || {}),
        sanitizationConfig,
        additionalPermissions: shellExecutionConfig.additionalPermissions,
      },
    });

    return {
      program: sandboxedCommand.program,
      args: sandboxedCommand.args,
      env: sandboxedCommand.env,
      cwd: sandboxedCommand.cwd ?? cwd,
      cleanup: sandboxedCommand.cleanup,
    };
  }

  private static async childProcessFallback(
    commandToExecute: string,
    cwd: string,
    onOutputEvent: (event: ShellOutputEvent) => void,
    abortSignal: AbortSignal,
    shellExecutionConfig: ShellExecutionConfig,
    isInteractive: boolean,
  ): Promise<ShellExecutionHandle> {
    let cmdCleanup: (() => void) | undefined;
    try {
      const isWindows = os.platform() === 'win32';

      const prepared = await this.prepareExecution(
        commandToExecute,
        cwd,
        shellExecutionConfig,
        isInteractive,
        false,
      );
      cmdCleanup = prepared.cleanup;

      const {
        program: finalExecutable,
        args: finalArgs,
        env: finalEnv,
        cwd: finalCwd,
      } = prepared;

      // Bun's child_process does not properly call setsid() for detached
      // processes, leaving children in the parent's session without a
      // controlling terminal. They receive SIGHUP immediately. Disable
      // detached mode in Bun; killProcessGroup already falls back to
      // direct-pid kill when the group kill fails.
      const isBun = 'bun' in process.versions;
      const child = cpSpawn(finalExecutable, finalArgs, {
        cwd: finalCwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsVerbatimArguments: isWindows ? false : undefined,
        shell: false,
        detached: !isWindows && !isBun,
        env: finalEnv,
      });

      const state = {
        output: '',
        truncated: false,
        sniffChunks: [] as Buffer[],
        binaryBytesReceived: 0,
      };

      if (child.pid !== undefined) {
        this.activeChildProcesses.set(child.pid, {
          process: child,
          state,
          command: shellExecutionConfig.originalCommand ?? commandToExecute,
          sessionId: shellExecutionConfig.sessionId,
          tempDir: shellExecutionConfig.tempDir,
        });
      }

      const lifecycleHandle = child.pid
        ? ExecutionLifecycleService.attachExecution(child.pid, {
            executionMethod: 'child_process',
            getBackgroundOutput: () => state.output,
            getSubscriptionSnapshot: () => state.output || undefined,
            writeInput: (input) => {
              const stdin = child.stdin as Writable | null;
              if (stdin) {
                stdin.write(input);
              }
            },
            kill: () => {
              if (child.pid) {
                killProcessGroup({ pid: child.pid }).catch(() => {});
                this.activeChildProcesses.delete(child.pid);
              }
            },
            isActive: () => {
              if (!child.pid) {
                return false;
              }
              try {
                return process.kill(child.pid, 0);
              } catch {
                return false;
              }
            },
            formatInjection: (output, error) =>
              ShellExecutionService.formatShellBackgroundCompletion(
                child.pid!,
                shellExecutionConfig.sessionId ?? 'default',
                shellExecutionConfig.backgroundCompletionBehavior || 'silent',
                output,
                error ?? undefined,
              ),
            completionBehavior:
              shellExecutionConfig.backgroundCompletionBehavior || 'silent',
          })
        : undefined;

      let resolveWithoutPid:
        | ((result: ShellExecutionResult) => void)
        | undefined;
      const result =
        lifecycleHandle?.result ??
        new Promise<ShellExecutionResult>((resolve) => {
          resolveWithoutPid = resolve;
        });

      let stdoutDecoder: TextDecoder | null = null;
      let stderrDecoder: TextDecoder | null = null;
      let error: Error | null = null;
      let exited = false;

      let isStreamingRawContent = true;
      const MAX_SNIFF_SIZE = 4096;
      let sniffedBytes = 0;

      const handleOutput = (data: Buffer, stream: 'stdout' | 'stderr') => {
        if (!stdoutDecoder || !stderrDecoder) {
          stdoutDecoder = new TextDecoder('utf-8');
          stderrDecoder = new TextDecoder('utf-8');
        }

        if (isStreamingRawContent && sniffedBytes < MAX_SNIFF_SIZE) {
          state.sniffChunks.push(data);
        } else if (!isStreamingRawContent) {
          state.binaryBytesReceived += data.length;
        }

        if (isStreamingRawContent && sniffedBytes < MAX_SNIFF_SIZE) {
          const sniffBuffer = Buffer.concat(state.sniffChunks);
          sniffedBytes = sniffBuffer.length;

          if (isBinary(sniffBuffer)) {
            isStreamingRawContent = false;
            state.binaryBytesReceived = sniffBuffer.length;
            const event: ShellOutputEvent = { type: 'binary_detected' };
            onOutputEvent(event);
            if (child.pid) {
              ExecutionLifecycleService.emitEvent(child.pid, event);
            }
          }
        }

        if (isStreamingRawContent) {
          const decoder = stream === 'stdout' ? stdoutDecoder : stderrDecoder;
          const decodedChunk = decoder.decode(data, { stream: true });

          const { newBuffer, truncated } = this.appendAndTruncate(
            state.output,
            decodedChunk,
            MAX_CHILD_PROCESS_BUFFER_SIZE,
          );
          state.output = newBuffer;
          if (truncated) {
            state.truncated = true;
          }

          if (decodedChunk) {
            const event: ShellOutputEvent = {
              type: 'data',
              chunk: decodedChunk,
            };
            onOutputEvent(event);
            if (child.pid) {
              ExecutionLifecycleService.emitEvent(child.pid, event);
              if (ShellExecutionService.backgroundLogPids.has(child.pid)) {
                ShellExecutionService.syncBackgroundLog(
                  child.pid,
                  decodedChunk,
                );
              }
            }
          }
        } else {
          const totalBytes = state.binaryBytesReceived;
          const event: ShellOutputEvent = {
            type: 'binary_progress',
            bytesReceived: totalBytes,
          };
          onOutputEvent(event);
          if (child.pid) {
            ExecutionLifecycleService.emitEvent(child.pid, event);
          }
        }
      };

      const handleExit = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ) => {
        cleanup();
        cmdCleanup?.();

        let combinedOutput = state.output;
        state.output = ''; // Dereference buffer immediately to avoid heap retention
        if (state.truncated) {
          const truncationMessage = `\n[GEMINI_CLI_WARNING: Output truncated. The buffer is limited to ${
            MAX_CHILD_PROCESS_BUFFER_SIZE / (1024 * 1024)
          }MB.]`;
          combinedOutput += truncationMessage;
        }

        const finalStrippedOutput = stripAnsi(combinedOutput).trim();
        const exitCode = code;
        const exitSignal =
          signal && os.constants.signals
            ? (os.constants.signals[signal] ?? null)
            : null;

        const resultPayload: ShellExecutionResult = {
          rawOutput: Buffer.from(''),
          output: finalStrippedOutput,
          exitCode,
          signal: exitSignal,
          error,
          aborted: abortSignal.aborted,
          pid: child.pid,
          executionMethod: 'child_process',
        };

        if (child.pid) {
          const pid = child.pid;
          const event: ShellOutputEvent = {
            type: 'exit',
            exitCode,
            signal: exitSignal,
          };

          const sessionId = shellExecutionConfig.sessionId ?? 'default';
          const history =
            ShellExecutionService.backgroundProcessHistory.get(sessionId);
          const historyItem = history?.get(pid);
          if (historyItem) {
            historyItem.status = 'exited';
            historyItem.exitCode = exitCode ?? undefined;
            historyItem.signal = exitSignal ?? undefined;
            historyItem.endTime = Date.now();
          }
          onOutputEvent(event);

          ShellExecutionService.activeChildProcesses.delete(pid);
          // eslint-disable-next-line @typescript-eslint/no-floating-promises
          ShellExecutionService.cleanupLogStream(pid);

          ExecutionLifecycleService.completeWithResult(pid, resultPayload);
        } else {
          resolveWithoutPid?.(resultPayload);
        }
      };

      child.stdout.on('data', (data) => handleOutput(data, 'stdout'));
      child.stderr.on('data', (data) => handleOutput(data, 'stderr'));
      child.on('error', (err) => {
        error = err;
        handleExit(1, null);
      });

      const abortHandler = async () => {
        if (child.pid && !exited) {
          await killProcessGroup({
            pid: child.pid,
            escalate: true,
            isExited: () => exited,
          });
        }
      };

      abortSignal.addEventListener('abort', abortHandler, { once: true });

      child.on('close', (code, signal) => {
        handleExit(code, signal);
      });

      function cleanup() {
        exited = true;
        abortSignal.removeEventListener('abort', abortHandler);
        if (stdoutDecoder) {
          const remaining = stdoutDecoder.decode();
          if (remaining) {
            state.output += remaining;
            if (isStreamingRawContent) {
              const event: ShellOutputEvent = {
                type: 'data',
                chunk: remaining,
              };
              onOutputEvent(event);
              if (child.pid) {
                ExecutionLifecycleService.emitEvent(child.pid, event);
              }
            }
          }
        }
        if (stderrDecoder) {
          const remaining = stderrDecoder.decode();
          if (remaining) {
            state.output += remaining;
            if (isStreamingRawContent) {
              const event: ShellOutputEvent = {
                type: 'data',
                chunk: remaining,
              };
              onOutputEvent(event);
              if (child.pid) {
                ExecutionLifecycleService.emitEvent(child.pid, event);
              }
            }
          }
        }

        // Release child process streams, event listeners, and native buffers
        if (child.stdout) {
          child.stdout.removeAllListeners();
          try {
            child.stdout.destroy();
          } catch {
            // Ignore errors during stream destruction
          }
        }
        if (child.stderr) {
          child.stderr.removeAllListeners();
          try {
            child.stderr.destroy();
          } catch {
            // Ignore errors during stream destruction
          }
        }
        const stdin = child.stdin as Writable | null;
        if (stdin) {
          stdin.removeAllListeners();
          try {
            stdin.destroy();
          } catch {
            // Ignore errors during stream destruction
          }
        }
        child.removeAllListeners('error');
        child.removeAllListeners('close');
        state.sniffChunks.length = 0;
        stdoutDecoder = null;
        stderrDecoder = null;

        return;
      }

      return { pid: child.pid, result };
    } catch (e) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      const error = e as Error;
      cmdCleanup?.();
      return {
        pid: undefined,
        result: Promise.resolve({
          error,
          rawOutput: Buffer.from(''),
          output: '',
          exitCode: 1,
          signal: null,
          aborted: false,
          pid: undefined,
          executionMethod: 'none',
        }),
      };
    }
  }
  /**
   * Destroys a PTY process to release its file descriptors.
   * This is critical to prevent system-wide PTY exhaustion (see #15945).
   */
  private static destroyPtyProcess(ptyProcess: DestroyablePty): void {
    try {
      if (typeof ptyProcess?.destroy === 'function') {
        ptyProcess.destroy();
      } else if (typeof ptyProcess?.kill === 'function') {
        ptyProcess.kill();
      }
    } catch {
      // ignored
    }
  }

  /**
   * Synchronously closes the orphan dummy `/dev/ptmx` master file descriptor
   * (`low_fds[0]`) leaked in the parent process by `@lydell/node-pty` on macOS
   * (`darwin`).
   *
   * In `@lydell/node-pty`'s `pty_posix_spawn`, a `low_fds` loop calls
   * `posix_openpt(O_RDWR)` before allocating `*master` to guard `stdin`,
   * `stdout`, and `stderr` (`0..2`). When `low_fds[0] >= STDERR_FILENO`, the
   * loop breaks with `count === 0` and the cleanup loop
   * `for (; count > 0; count--) close(low_fds[count]);` never closes
   * `low_fds[0]`. This leaks one `/dev/ptmx` master FD (`masterFd - 1`) per
   * spawned PTY until `kern.tty.ptmx_max` is exhausted.
   *
   * Must be called immediately and synchronously on the same JS tick as
   * `pty.spawn()` while `masterFd` is open and before the new PTY entry is
   * added to `activePtys`.
   */
  private static closeOrphanMasterFd(
    masterFd: number | undefined,
  ): number | undefined {
    if (os.platform() !== 'darwin') {
      return undefined;
    }
    if (
      typeof masterFd !== 'number' ||
      !Number.isFinite(masterFd) ||
      masterFd <= STDERR_FILENO + 1
    ) {
      return undefined;
    }

    let masterStat: fs.Stats | undefined;
    try {
      masterStat = fs.fstatSync(masterFd);
    } catch {
      return undefined;
    }
    if (
      !masterStat ||
      typeof masterStat.rdev !== 'number' ||
      typeof masterStat.isCharacterDevice !== 'function' ||
      !masterStat.isCharacterDevice()
    ) {
      return undefined;
    }

    const masterMajor =
      (masterStat.rdev >>> DARWIN_DEV_MAJOR_SHIFT) & DARWIN_DEV_MAJOR_MASK;
    if (masterMajor === 0) {
      return undefined;
    }

    const activeMasterFds = new Set<number>();
    for (const entry of this.activePtys.values()) {
      const activeFd = entry.ptyProcess?.fd;
      if (typeof activeFd === 'number') {
        activeMasterFds.add(activeFd);
      }
    }

    const candidateFd = masterFd - 1;
    if (candidateFd > STDERR_FILENO && !activeMasterFds.has(candidateFd)) {
      try {
        const candidateStat = fs.fstatSync(candidateFd);
        if (
          candidateStat &&
          typeof candidateStat.rdev === 'number' &&
          typeof candidateStat.isCharacterDevice === 'function' &&
          candidateStat.isCharacterDevice() &&
          candidateStat.rdev !== masterStat.rdev
        ) {
          const candidateMajor =
            (candidateStat.rdev >>> DARWIN_DEV_MAJOR_SHIFT) &
            DARWIN_DEV_MAJOR_MASK;
          if (
            candidateMajor === masterMajor &&
            (typeof masterStat.ino !== 'number' ||
              masterStat.ino <= 0 ||
              typeof candidateStat.ino !== 'number' ||
              candidateStat.ino <= 0 ||
              candidateStat.ino === masterStat.ino)
          ) {
            fs.closeSync(candidateFd);
            return candidateFd;
          }
        }
      } catch {
        // ignored
      }
    }

    return undefined;
  }

  /**
   * Synchronously closes the orphan slave PTY file descriptor leaked in the
   * parent process by @lydell/node-pty on macOS (darwin).
   *
   * Must be called immediately and synchronously on the same JS tick as
   * `pty.spawn()` while `masterFd` is open. Closing synchronously at spawn
   * time eliminates any risk of asynchronous FD reuse or closing an unrelated
   * descriptor later in the lifecycle.
   */
  private static closeOrphanSlaveFd(
    masterFd: number | undefined,
    ptsName: string | undefined,
  ): number | undefined {
    if (os.platform() !== 'darwin') {
      return undefined;
    }
    if (
      typeof masterFd !== 'number' ||
      !Number.isFinite(masterFd) ||
      masterFd < 0 ||
      typeof ptsName !== 'string' ||
      ptsName.length === 0
    ) {
      return undefined;
    }

    let targetRdev: number;
    try {
      const targetStat = fs.statSync(ptsName);
      if (
        typeof targetStat.isCharacterDevice === 'function' &&
        !targetStat.isCharacterDevice()
      ) {
        return undefined;
      }
      targetRdev = targetStat.rdev;
    } catch {
      return undefined;
    }

    let targetRealPath: string | undefined;
    try {
      targetRealPath = fs.realpathSync(ptsName);
    } catch {
      // Optional path verification when realpathSync is supported/available
    }

    const startFd = masterFd + 1;
    const endFd = masterFd + PTY_ORPHAN_FD_SEARCH_RANGE;

    for (let candidateFd = startFd; candidateFd <= endFd; candidateFd++) {
      try {
        const candidateStat = fs.fstatSync(candidateFd);
        if (
          typeof candidateStat.isCharacterDevice === 'function' &&
          !candidateStat.isCharacterDevice()
        ) {
          continue;
        }
        if (candidateStat.rdev !== targetRdev) {
          continue;
        }
        if (targetRealPath !== undefined) {
          try {
            const candidatePath = fs.realpathSync(`/dev/fd/${candidateFd}`);
            if (candidatePath !== targetRealPath) {
              continue;
            }
          } catch {
            // If /dev/fd resolution is unavailable (e.g. in mocked unit tests),
            // rely on the verified character device rdev match.
          }
        }
        fs.closeSync(candidateFd);
        return candidateFd;
      } catch {
        // ignored
      }
    }

    return undefined;
  }

  /**
   * Cleans up all resources associated with a PTY entry:
   * the PTY process (file descriptors) and the headless terminal (memory buffers).
   */
  private static cleanupPtyEntry(pid: number): void {
    const entry = this.activePtys.get(pid);
    if (!entry) return;

    entry.cancelRender?.();
    this.destroyPtyProcess(entry.ptyProcess);

    try {
      entry.headlessTerminal.dispose();
    } catch {
      // ignored
    }

    this.activePtys.delete(pid);
  }

  private static async executeWithPty(
    commandToExecute: string,
    cwd: string,
    onOutputEvent: (event: ShellOutputEvent) => void,
    abortSignal: AbortSignal,
    shellExecutionConfig: ShellExecutionConfig,
    ptyInfo: PtyImplementation,
  ): Promise<ShellExecutionHandle> {
    if (!ptyInfo) {
      // This should not happen, but as a safeguard...
      throw new Error('PTY implementation not found');
    }
    let spawnedPty: DestroyablePty | undefined;
    let cmdCleanup: (() => void) | undefined;
    let ptyPid: number | undefined;
    let headlessTerminal: pkg.Terminal | undefined;
    const disposables: Array<{ dispose: () => void }> = [];

    try {
      const cols = shellExecutionConfig.terminalWidth ?? 80;
      const rows = shellExecutionConfig.terminalHeight ?? 30;

      const prepared = await this.prepareExecution(
        commandToExecute,
        cwd,
        shellExecutionConfig,
        true,
        true,
      );
      cmdCleanup = prepared.cleanup;

      const {
        program: finalExecutable,
        args: finalArgs,
        env: finalEnv,
        cwd: finalCwd,
      } = prepared;

      const isWindowsPlatform = os.platform() === 'win32';
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const ptyProcess = ptyInfo.module.spawn(finalExecutable, finalArgs, {
        cwd: finalCwd,
        name: 'xterm-256color',
        cols,
        rows,
        env: finalEnv,
        // handleFlowControl intercepts XON/XOFF (Ctrl+S/Q) and prevents them
        // from reaching the child.  On Windows, the flag can interfere with
        // ConPTY's internal input routing and cause interactive TUI tools to
        // miss key events, so we disable it there.
        handleFlowControl: !isWindowsPlatform,
        // On Windows, explicitly request ConPTY (introduced in Windows 10 1809).
        // Without this, @lydell/node-pty may silently fall back to WinPTY, which
        // has known incompatibilities with interactive Node.js TUI applications
        // that rely on VT-sequence-based arrow-key navigation.
        ...(isWindowsPlatform ? { useConpty: true } : {}),
      });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      spawnedPty = ptyProcess as DestroyablePty;
      const pty = spawnedPty;
      const assignedPid = Number(pty.pid);
      ptyPid = assignedPid;

      const masterFd = pty.fd;
      const ptsName = pty.ptsName;
      ShellExecutionService.closeOrphanMasterFd(masterFd);
      ShellExecutionService.closeOrphanSlaveFd(masterFd, ptsName);

      const agent = pty._agent;
      if (agent && typeof agent.resize === 'function') {
        const originalAgentResize = agent.resize.bind(agent);
        agent.resize = (c: number, r: number) => {
          if (agent._exitCode !== undefined || agent.exitCode !== undefined) {
            return;
          }
          try {
            originalAgentResize(c, r);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (
              !message.includes('Cannot resize a pty that has already exited')
            ) {
              throw err;
            }
          }
        };
      }

      headlessTerminal = new Terminal({
        allowProposedApi: true,
        cols,
        rows,
        scrollback: shellExecutionConfig.scrollback ?? SCROLLBACK_LIMIT,
      });
      headlessTerminal.scrollToTop();

      const terminal = headlessTerminal;

      let renderTimeout: NodeJS.Timeout | null = null;
      const cancelRender = () => {
        if (renderTimeout) {
          clearTimeout(renderTimeout);
          renderTimeout = null;
        }
      };

      this.activePtys.set(assignedPid, {
        ptyProcess: pty,
        headlessTerminal,
        maxSerializedLines: shellExecutionConfig.maxSerializedLines,
        command: shellExecutionConfig.originalCommand ?? commandToExecute,
        sessionId: shellExecutionConfig.sessionId,
        cancelRender,
        tempDir: shellExecutionConfig.tempDir,
      });

      const result = ExecutionLifecycleService.attachExecution(assignedPid, {
        executionMethod: ptyInfo?.name ?? 'node-pty',
        writeInput: (input) => {
          if (!ExecutionLifecycleService.isActive(assignedPid)) {
            return;
          }
          pty.write(input);
        },
        kill: () => {
          killProcessGroup({
            pid: assignedPid,
            pty,
          }).catch(() => {});
        },
        isActive: () => {
          // On Windows, process.kill(pid, 0) can return false negatives
          // for ConPTY-managed shell wrappers (powershell.exe), causing
          // writeToPty to silently discard input (including arrow keys).
          // Check the internal activePtys map first for reliable status.
          if (ShellExecutionService.activePtys.has(assignedPid)) {
            return true;
          }
          try {
            return process.kill(assignedPid, 0);
          } catch {
            return false;
          }
        },
        getBackgroundOutput: () => getFullBufferText(terminal),
        getSubscriptionSnapshot: () => {
          const endLine = terminal.buffer.active.length;
          const startLine = Math.max(
            0,
            endLine - (shellExecutionConfig.maxSerializedLines ?? 2000),
          );
          const bufferData = serializeTerminalToObject(
            terminal,
            startLine,
            endLine,
          );
          return bufferData.length > 0 ? bufferData : undefined;
        },
        formatInjection: (output, error) =>
          ShellExecutionService.formatShellBackgroundCompletion(
            assignedPid,
            shellExecutionConfig.sessionId ?? 'default',
            shellExecutionConfig.backgroundCompletionBehavior || 'silent',
            output,
            error ?? undefined,
          ),
        completionBehavior:
          shellExecutionConfig.backgroundCompletionBehavior || 'silent',
      }).result;

      let processingChain = Promise.resolve();
      let decoder: TextDecoder | null = null;
      let output: string | AnsiOutput | null = null;
      const sniffChunks: Buffer[] = [];
      let binaryBytesReceived = 0;
      const error: Error | null = null;
      let exited = false;

      let isStreamingRawContent = true;
      const MAX_SNIFF_SIZE = 4096;
      let sniffedBytes = 0;
      let isWriting = false;
      let hasStartedOutput = false;

      const renderFn = () => {
        renderTimeout = null;

        if (!isStreamingRawContent) {
          return;
        }

        if (!shellExecutionConfig.disableDynamicLineTrimming) {
          if (!hasStartedOutput) {
            const bufferText = getFullBufferText(terminal);
            if (bufferText.trim().length === 0) {
              return;
            }
            hasStartedOutput = true;
          }
        }

        const buffer = terminal.buffer.active;
        const endLine = buffer.length;
        const startLine = Math.max(
          0,
          endLine - (shellExecutionConfig.maxSerializedLines ?? 2000),
        );

        const newOutput: AnsiOutput =
          serializeTerminalToObject(
            terminal,
            startLine,
            endLine,
            Boolean(shellExecutionConfig.showColor),
          ) || [];

        let lastNonEmptyLine = -1;
        for (let i = newOutput.length - 1; i >= 0; i--) {
          const line = newOutput[i];
          if (
            line
              .map((segment) => segment.text)
              .join('')
              .trim().length > 0
          ) {
            lastNonEmptyLine = i;
            break;
          }
        }

        const absoluteCursorY = buffer.baseY + buffer.cursorY;
        const cursorRelativeIndex = absoluteCursorY - startLine;

        if (cursorRelativeIndex > lastNonEmptyLine) {
          lastNonEmptyLine = cursorRelativeIndex;
        }

        const trimmedOutput = newOutput.slice(0, lastNonEmptyLine + 1);

        const finalOutput = shellExecutionConfig.disableDynamicLineTrimming
          ? newOutput
          : trimmedOutput;

        if (!isAnsiOutputEqual(output, finalOutput)) {
          output = finalOutput;
          const event: ShellOutputEvent = {
            type: 'data',
            chunk: finalOutput,
          };
          try {
            onOutputEvent(event);
            ExecutionLifecycleService.emitEvent(assignedPid, event);
          } catch (err) {
            debugLogger.warn('Error emitting shell output event:', err);
          }
        }
      };

      const render = (finalRender = false) => {
        if (finalRender) {
          if (renderTimeout) {
            clearTimeout(renderTimeout);
          }
          renderFn();
          return;
        }

        if (renderTimeout) {
          return;
        }

        renderTimeout = setTimeout(() => {
          renderFn();
          renderTimeout = null;
        }, 68);
      };

      headlessTerminal.onScroll(() => {
        if (!isWriting) {
          render();
        }
      });

      const handleOutput = (data: Buffer) => {
        processingChain = processingChain
          .then(
            () =>
              new Promise<void>((resolveChunk) => {
                if (!decoder) {
                  decoder = new TextDecoder('utf-8');
                }

                if (isStreamingRawContent && sniffedBytes < MAX_SNIFF_SIZE) {
                  sniffChunks.push(data);
                } else if (!isStreamingRawContent) {
                  binaryBytesReceived += data.length;
                }

                if (isStreamingRawContent && sniffedBytes < MAX_SNIFF_SIZE) {
                  const sniffBuffer = Buffer.concat(sniffChunks);
                  sniffedBytes = sniffBuffer.length;

                  if (isBinary(sniffBuffer, 512, true)) {
                    isStreamingRawContent = false;
                    binaryBytesReceived = sniffBuffer.length;
                    const event: ShellOutputEvent = { type: 'binary_detected' };
                    try {
                      onOutputEvent(event);
                      ExecutionLifecycleService.emitEvent(assignedPid, event);
                    } catch (err) {
                      debugLogger.warn(
                        'Error emitting binary detected event:',
                        err,
                      );
                    }
                  }
                }

                if (isStreamingRawContent) {
                  const decodedChunk = decoder.decode(data, { stream: true });
                  if (decodedChunk.length === 0) {
                    resolveChunk();
                    return;
                  }

                  if (
                    ShellExecutionService.backgroundLogPids.has(assignedPid)
                  ) {
                    ShellExecutionService.syncBackgroundLog(
                      assignedPid,
                      decodedChunk,
                    );
                  }

                  isWriting = true;
                  terminal.write(decodedChunk, () => {
                    render();
                    isWriting = false;
                    resolveChunk();
                  });
                } else {
                  const totalBytes = binaryBytesReceived;
                  const event: ShellOutputEvent = {
                    type: 'binary_progress',
                    bytesReceived: totalBytes,
                  };
                  try {
                    onOutputEvent(event);
                    ExecutionLifecycleService.emitEvent(assignedPid, event);
                  } catch (err) {
                    debugLogger.warn(
                      'Error emitting binary progress event:',
                      err,
                    );
                  }
                  resolveChunk();
                }
              }),
          )
          .catch((err) => {
            debugLogger.warn('Error in PTY output processing chain:', err);
          });
      };

      let ptyExitFlushTimer: NodeJS.Timeout | null = null;
      let nativeExitCode: number | undefined;

      const handlePtyExit = (exitCode: number, signal?: number | null) => {
        if (exited) {
          return;
        }
        exited = true;
        if (ptyExitFlushTimer) {
          clearTimeout(ptyExitFlushTimer);
          ptyExitFlushTimer = null;
        }
        abortSignal.removeEventListener('abort', abortHandler);

        // Immediately destroy the PTY to release its master FD.
        // The headless terminal is kept alive until finalize() extracts
        // its buffer contents, then disposed to free memory.
        ShellExecutionService.destroyPtyProcess(pty);

        const finalize = () => {
          cancelRender();
          try {
            render(true);
          } catch (err) {
            debugLogger.warn('Error during final PTY render:', err);
          }
          cmdCleanup?.();

          // Explicitly dispose of all node-pty event listeners to prevent closures from leaking
          disposables.forEach((d) => {
            try {
              d.dispose();
            } catch {
              // Ignore
            }
          });

          const event: ShellOutputEvent = {
            type: 'exit',
            exitCode,
            signal: signal ?? null,
          };

          const sessionId = shellExecutionConfig.sessionId ?? 'default';
          const history =
            ShellExecutionService.backgroundProcessHistory.get(sessionId);
          const historyItem = history?.get(assignedPid);
          if (historyItem) {
            historyItem.status = 'exited';
            historyItem.exitCode = exitCode;
            historyItem.signal = signal ?? null;
            historyItem.endTime = Date.now();
          }
          try {
            onOutputEvent(event);
          } catch (err) {
            debugLogger.warn('Error in exit output event listener:', err);
          }

          const endLine = headlessTerminal
            ? headlessTerminal.buffer.active.length
            : 0;
          const startLine = Math.max(
            0,
            endLine - (shellExecutionConfig.maxSerializedLines ?? 2000),
          );
          const ansiOutputSnapshot = headlessTerminal
            ? serializeTerminalToObject(
                headlessTerminal,
                startLine,
                endLine,
                Boolean(shellExecutionConfig.showColor),
              )
            : [];
          const finalOutput = headlessTerminal
            ? getFullBufferText(headlessTerminal)
            : '';

          // Release intermediate closure buffers to prevent heap retention
          output = null;
          sniffChunks.length = 0;

          // Dispose the headless terminal to free scrollback buffers.
          // This must happen after getFullBufferText() extracts the output.
          try {
            headlessTerminal?.dispose();
          } catch {
            // Ignore errors during terminal cleanup
          }

          ShellExecutionService.activePtys.delete(assignedPid);

          // eslint-disable-next-line @typescript-eslint/no-floating-promises
          ShellExecutionService.cleanupLogStream(assignedPid);

          ExecutionLifecycleService.completeWithResult(assignedPid, {
            rawOutput: Buffer.from(''),
            output: finalOutput,
            ansiOutput: ansiOutputSnapshot,
            exitCode,
            signal: signal ?? null,
            error,
            aborted: abortSignal.aborted,
            pid: assignedPid,
            executionMethod: ptyInfo?.name ?? 'node-pty',
          });
        };

        if (abortSignal.aborted) {
          finalize();
          return;
        }

        const processingComplete = processingChain.then(
          () => 'processed' as const,
          () => 'processed' as const,
        );
        const onRaceAbort = () => {
          raceAbortResolve?.('aborted');
        };
        let raceAbortResolve: ((value: 'aborted') => void) | undefined;
        const abortFired = new Promise<'aborted'>((res) => {
          raceAbortResolve = res;
          if (abortSignal.aborted) {
            res('aborted');
            return;
          }
          abortSignal.addEventListener('abort', onRaceAbort, {
            once: true,
          });
        });

        // eslint-disable-next-line @typescript-eslint/no-floating-promises
        Promise.race([processingComplete, abortFired]).then(() => {
          abortSignal.removeEventListener('abort', onRaceAbort);
          finalize();
        });
      };

      const scheduleNativeExitFallback = (code: number) => {
        nativeExitCode = code;
        if (exited) {
          return;
        }
        if (ptyExitFlushTimer) {
          clearTimeout(ptyExitFlushTimer);
        }
        ptyExitFlushTimer = setTimeout(() => {
          ptyExitFlushTimer = null;
          if (!exited) {
            handlePtyExit(nativeExitCode ?? code, null);
          }
        }, 150);
      };

      if (agent) {
        if (typeof agent._$onProcessExit === 'function') {
          const originalOnProcessExit = agent._$onProcessExit.bind(agent);
          agent._$onProcessExit = (code: number) => {
            try {
              originalOnProcessExit(code);
            } finally {
              scheduleNativeExitFallback(code);
            }
          };
        }
        if (agent._exitCode !== undefined || agent.exitCode !== undefined) {
          scheduleNativeExitFallback(agent._exitCode ?? agent.exitCode ?? 0);
        }
      }

      const dataListener = pty.onData((data) => {
        if (nativeExitCode !== undefined && !exited) {
          scheduleNativeExitFallback(nativeExitCode);
        }
        const bufferData = Buffer.from(data, 'utf-8');
        handleOutput(bufferData);
      });
      disposables.push(dataListener);

      const exitListener = pty.onExit(({ exitCode, signal }) => {
        handlePtyExit(exitCode, signal);
      });
      disposables.push(exitListener);

      const abortHandler = async () => {
        if (ptyProcess.pid && !exited) {
          await killProcessGroup({
            pid: assignedPid,
            escalate: true,
            isExited: () => exited,
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            pty: ptyProcess,
          });
        }
      };

      abortSignal.addEventListener('abort', abortHandler, { once: true });

      return { pid: assignedPid, result };
    } catch (e) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      const error = e as Error;
      cmdCleanup?.();

      if (ptyPid !== undefined) {
        try {
          ExecutionLifecycleService.kill(ptyPid);
        } catch {
          // Ignore
        }
        ShellExecutionService.activePtys.delete(ptyPid);
      }

      if (spawnedPty) {
        ShellExecutionService.destroyPtyProcess(spawnedPty);
      }

      if (headlessTerminal) {
        try {
          headlessTerminal.dispose();
        } catch {
          // Ignore
        }
      }

      // Dispose any registered event listeners to prevent leaks
      disposables.forEach((d) => {
        try {
          d.dispose();
        } catch {
          // Ignore
        }
      });

      const isPtyCreationFailure =
        error?.message?.includes('posix_spawnp failed') ||
        error?.message?.includes('ENXIO') ||
        (isNodeError(error) && error.code === 'ENXIO') ||
        error?.message?.includes('Device not configured');

      if (isPtyCreationFailure) {
        onOutputEvent({
          type: 'data',
          chunk:
            '[GEMINI_CLI_WARNING] PTY execution failed, falling back to child_process. This may be due to terminal exhaustion or sandbox restrictions.\n',
        });
        throw e;
      } else {
        return {
          pid: undefined,
          result: Promise.resolve({
            error,
            rawOutput: Buffer.from(''),
            output: '',
            exitCode: 1,
            signal: null,
            aborted: false,
            pid: undefined,
            executionMethod: 'none',
          }),
        };
      }
    }
  }
  /**
   * Writes a string to the pseudo-terminal (PTY) of a running process.
   *
   * @param pid The process ID of the target PTY.
   * @param input The string to write to the terminal.
   */
  static writeToPty(pid: number, input: string): void {
    ExecutionLifecycleService.writeInput(pid, input);
  }

  static isPtyActive(pid: number): boolean {
    if (!this.activePtys.get(pid) && !this.activeChildProcesses.get(pid)) {
      return false;
    }
    return ExecutionLifecycleService.isActive(pid);
  }

  /**
   * Registers a callback to be invoked when the process with the given PID exits.
   * This attaches directly to the PTY's exit event.
   *
   * @param pid The process ID to watch.
   * @param callback The function to call on exit.
   * @returns An unsubscribe function.
   */
  static onExit(
    pid: number,
    callback: (exitCode: number, signal?: number) => void,
  ): () => void {
    return ExecutionLifecycleService.onExit(pid, callback);
  }

  /**
   * Kills a process by its PID.
   *
   * @param pid The process ID to kill.
   */
  static async kill(pid: number): Promise<void> {
    await this.cleanupLogStream(pid);
    this.activeChildProcesses.delete(pid);
    ExecutionLifecycleService.kill(pid);
    this.cleanupPtyEntry(pid);
  }

  /**
   * Moves a running shell command to the background.
   * This resolves the execution promise but keeps the PTY active.
   *
   * @param pid The process ID of the target PTY.
   * @param sessionId Optional session ID for process history tracking.
   * @param command Optional command string for display.
   * @param tempDir Optional temporary directory path owned by this execution to clean up on exit.
   * @returns true if the process was successfully moved to the background; false otherwise.
   */
  static background(
    pid: number,
    sessionId?: string,
    command?: string,
    tempDir?: string,
  ): boolean {
    const activePty = this.activePtys.get(pid);
    const activeChild = this.activeChildProcesses.get(pid);

    const resolvedTempDir =
      tempDir ?? activePty?.tempDir ?? activeChild?.tempDir;

    const resolvedSessionId =
      sessionId ?? activePty?.sessionId ?? activeChild?.sessionId;
    const resolvedCommand =
      command ??
      activePty?.command ??
      activeChild?.command ??
      'unknown command';

    if (!resolvedSessionId) {
      throw new Error('Session ID is required for background operations');
    }

    if (!activePty && !activeChild) {
      if (resolvedTempDir) {
        fsPromises
          .rm(resolvedTempDir, { recursive: true, force: true })
          .catch(() => {});
      }
      return false;
    }

    if (this.backgroundLogPids.has(pid)) {
      return false;
    }

    const backgrounded = ExecutionLifecycleService.background(pid);
    if (!backgrounded) {
      if (resolvedTempDir) {
        fsPromises
          .rm(resolvedTempDir, { recursive: true, force: true })
          .catch(() => {});
      }
      return false;
    }

    if (resolvedTempDir) {
      this.backgroundTempDirs.set(pid, resolvedTempDir);
    }

    const MAX_BACKGROUND_PROCESS_HISTORY_SIZE = 100;
    const history =
      this.backgroundProcessHistory.get(resolvedSessionId) ??
      new Map<number, BackgroundProcessRecord>();

    if (history.size >= MAX_BACKGROUND_PROCESS_HISTORY_SIZE) {
      const oldestPid = history.keys().next().value;
      if (oldestPid !== undefined) {
        history.delete(oldestPid);
      }
    }

    const record: BackgroundProcessRecord = {
      command: resolvedCommand,
      status: 'running',
      startTime: Date.now(),
      ...(resolvedTempDir ? { tempDir: resolvedTempDir } : {}),
    };
    history.set(pid, record);
    this.backgroundProcessHistory.set(resolvedSessionId, history);

    // Set up background logging
    try {
      const { logPath, stream } = this.openBackgroundLog(pid);
      stream.once('close', () => {
        if (this.backgroundLogStreams.get(pid) === stream) {
          this.backgroundLogStreams.delete(pid);
        }
      });
      stream.on('error', (err) => {
        delete record.logPath;
        debugLogger.warn('Background log stream error:', err);
      });
      try {
        if (activePty) {
          writeBufferToLogStream(activePty.headlessTerminal, stream, 0);
        } else if (activeChild?.state.output) {
          stream.write(stripAnsi(activeChild.state.output) + '\n');
        }
      } catch (error) {
        stream.destroy();
        throw error;
      }
      record.logPath = logPath;
      this.backgroundLogStreams.set(pid, stream);
    } catch (e) {
      debugLogger.warn('Failed to setup background logging:', e);
    }

    this.backgroundLogPids.add(pid);

    return true;
  }

  static subscribe(
    pid: number,
    listener: (event: ShellOutputEvent) => void,
  ): () => void {
    return ExecutionLifecycleService.subscribe(pid, listener);
  }

  /**
   * Resizes the pseudo-terminal (PTY) of a running process.
   *
   * @param pid The process ID of the target PTY.
   * @param cols The new number of columns.
   * @param rows The new number of rows.
   */
  static resizePty(pid: number, cols: number, rows: number): void {
    if (!this.isPtyActive(pid)) {
      return;
    }

    const activePty = this.activePtys.get(pid);
    if (!activePty) {
      return;
    }

    const agent = activePty.ptyProcess._agent;
    if (
      agent &&
      (agent._exitCode !== undefined || agent.exitCode !== undefined)
    ) {
      return;
    }

    // Skip Windows: process.kill(pid, 0) is heavy and native errors are catchable there.
    if (process.platform !== 'win32') {
      try {
        process.kill(pid, 0);
      } catch (e) {
        // Bail only if the process is explicitly confirmed dead (ESRCH).
        if (isNodeError(e) && e.code === 'ESRCH') {
          return;
        }
      }
    }

    try {
      activePty.ptyProcess.resize(cols, rows);
      activePty.headlessTerminal.resize(cols, rows);
    } catch (e) {
      // Ignore errors if the pty has already exited, which can happen
      // due to a race condition between the exit event and this call.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      const err = e as { code?: string; message?: string };
      const isEsrch = err.code === 'ESRCH';
      const isEbadf = err.code === 'EBADF' || err.message?.includes('EBADF');
      const isWindowsPtyError = err.message?.includes(
        'Cannot resize a pty that has already exited',
      );

      if (isEsrch || isEbadf || isWindowsPtyError) {
        // On Unix, we get an ESRCH or EBADF error.
        // On Windows, we get a message-based error.
        // In both cases, it's safe to ignore.
      } else {
        throw e;
      }
    }

    // Force emit the new state after resize
    if (activePty) {
      const endLine = activePty.headlessTerminal.buffer.active.length;
      const startLine = Math.max(
        0,
        endLine - (activePty.maxSerializedLines ?? 2000),
      );
      const bufferData = serializeTerminalToObject(
        activePty.headlessTerminal,
        startLine,
        endLine,
      );
      const event: ShellOutputEvent = { type: 'data', chunk: bufferData };
      ExecutionLifecycleService.emitEvent(pid, event);
    }
  }

  /**
   * Scrolls the pseudo-terminal (PTY) of a running process.
   *
   * @param pid The process ID of the target PTY.
   * @param lines The number of lines to scroll.
   */
  static scrollPty(pid: number, lines: number): void {
    if (!this.isPtyActive(pid)) {
      return;
    }

    const activePty = this.activePtys.get(pid);
    if (activePty) {
      try {
        activePty.headlessTerminal.scrollLines(lines);
        if (activePty.headlessTerminal.buffer.active.viewportY < 0) {
          activePty.headlessTerminal.scrollToTop();
        }
      } catch (e) {
        // Ignore errors if the pty has already exited, which can happen
        // due to a race condition between the exit event and this call.
        if (e instanceof Error && 'code' in e && e.code === 'ESRCH') {
          // ignore
        } else {
          throw e;
        }
      }
    }
  }

  static listBackgroundProcesses(sessionId: string): BackgroundProcess[] {
    if (!sessionId) {
      throw new Error('Session ID is required');
    }
    const history = this.backgroundProcessHistory.get(sessionId);
    if (!history) return [];

    return Array.from(history.entries()).map(([pid, info]) => ({
      pid,
      command: info.command,
      status: info.status,
      exitCode: info.exitCode,
      signal: info.signal,
    }));
  }

  /**
   * Terminates all active child shell process groups and PTYs before process exit.
   */
  static async cleanupAllActiveProcesses(): Promise<void> {
    const terminationPromises: Array<Promise<void>> = [];

    for (const [pid, entry] of this.activeChildProcesses.entries()) {
      const proc = entry.process;
      if (proc?.pid) {
        terminationPromises.push(
          killProcessGroup({
            pid: proc.pid,
            escalate: true,
            isExited: () =>
              !this.activeChildProcesses.has(pid) ||
              proc.exitCode !== null ||
              proc.signalCode !== null,
          }).catch(() => {}),
        );
      }
    }

    for (const [pid, entry] of this.activePtys.entries()) {
      terminationPromises.push(
        killProcessGroup({
          pid,
          escalate: true,
          pty: entry.ptyProcess,
          isExited: () => !this.isPtyActive(pid),
        }).catch(() => {}),
      );
    }

    await Promise.all(terminationPromises);
    this.activeChildProcesses.clear();
    this.activePtys.clear();
  }

  /**
   * Resets the internal state of the ShellExecutionService.
   * This is intended for use in tests to ensure isolation.
   */
  static resetForTest(): void {
    for (const pid of Array.from(this.activePtys.keys())) {
      this.cleanupPtyEntry(pid);
    }
    this.activePtys.clear();

    for (const entry of this.activeChildProcesses.values()) {
      try {
        entry.process.kill?.();
      } catch {
        // ignored
      }
    }
    this.activeChildProcesses.clear();

    for (const stream of this.backgroundLogStreams.values()) {
      try {
        stream.end();
      } catch {
        // ignored
      }
    }
    for (const tempDir of this.backgroundTempDirs.values()) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignored
      }
    }
    this.backgroundLogPids.clear();
    this.backgroundLogStreams.clear();
    this.backgroundTempDirs.clear();
    this.backgroundProcessHistory.clear();
  }
}
