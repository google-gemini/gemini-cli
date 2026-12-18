/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, getEventListeners, once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { NoopSandboxManager } from '../services/sandboxManager.js';
import { isNodeError } from './errors.js';
import { execStreaming } from './shell-utils.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn(actual.spawn),
    execFile: vi.fn(actual.execFile),
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(spawn).mockReset();
  vi.mocked(execFile).mockReset();
});

function mockStreamingChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    exitCode: null as number | null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
    unref: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  return {
    child,
    exit() {
      if (child.exitCode !== null) return;
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    },
  };
}

async function withinDeadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Subprocess deadline')),
          4000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('execStreaming (Integration)', () => {
  it('should yield lines from stdout', async () => {
    // Use node to echo for cross-platform support
    const generator = execStreaming(process.execPath, [
      '-e',
      'console.log("line 1\\nline 2")',
    ]);
    const lines = [];
    for await (const line of generator) {
      lines.push(line);
    }
    expect(lines).toEqual(['line 1', 'line 2']);
  });

  it('should throw error on non-zero exit code', async () => {
    // exit 2 via node
    const generator = execStreaming(process.execPath, [
      '-e',
      'process.exit(2)',
    ]);

    await expect(async () => {
      for await (const _ of generator) {
        // consume
      }
    }).rejects.toThrow();
  });

  it('should abort cleanly when signal is aborted', async () => {
    const controller = new AbortController();
    // sleep for 2s via node
    const generator = execStreaming(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 2000)'],
      { signal: controller.signal },
    );

    // Start reading
    const readPromise = (async () => {
      const lines = [];
      try {
        for await (const line of generator) {
          lines.push(line);
        }
      } catch {
        // ignore
      }
      return lines;
    })();

    setTimeout(() => {
      controller.abort();
    }, 100);

    const lines = await readPromise;
    expect(lines).toEqual([]);
  });

  it('cancels after the child exits while a descendant holds stderr open', async ({
    onTestFinished,
  }) => {
    const controller = new AbortController();
    if (process.platform === 'win32') {
      // The native fixture reaches EOF on Windows. Keep stderr open here to
      // exercise the pending read after the parent exits.
      const { child } = mockStreamingChild();
      const generator = execStreaming('streaming-command', [], {
        signal: controller.signal,
      });
      try {
        child.stdout.write('ready\n');
        await expect(withinDeadline(generator.next())).resolves.toEqual({
          done: false,
          value: 'ready',
        });
        child.exitCode = 0;
        child.emit('exit', 0, null);
        const stdoutEnded = once(child.stdout, 'end');
        child.stdout.end();
        const pending = generator.next();
        await withinDeadline(stdoutEnded);
        expect(child.stderr.readableEnded).toBe(false);

        controller.abort();
        await expect(withinDeadline(pending)).resolves.toEqual({
          done: true,
          value: undefined,
        });
        expect(child.stderr.destroyed).toBe(true);
        expect(execFile).not.toHaveBeenCalled();
      } finally {
        controller.abort();
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0, null);
        await generator.return();
      }
      return;
    }

    const generator = execStreaming(
      process.execPath,
      [
        '-e',
        `const descendant = require('node:child_process').spawn(
          process.execPath,
          ['-e', 'process.send("ready"); setTimeout(() => {}, 10000)'],
          { stdio: ['ignore', 'ignore', process.stderr, 'ipc'], windowsHide: true },
        );
        descendant.once('message', () => {
          console.log(descendant.pid);
          descendant.disconnect();
          descendant.unref();
        });`,
      ],
      { signal: controller.signal },
    );
    let descendantPid: number | undefined;
    const reportCleanupError = (error: unknown) => {
      onTestFinished(() => {
        throw new Error('Subprocess cleanup failed', { cause: error });
      });
    };

    try {
      const firstLine = await withinDeadline(generator.next());
      expect(firstLine.done).toBe(false);
      descendantPid = Number(firstLine.value);
      expect(descendantPid).toBeGreaterThan(0);
      const spawned = vi.mocked(spawn).mock.results[0];
      if (spawned?.type !== 'return') {
        throw new Error('The parent process did not spawn');
      }
      const parent = spawned.value;
      if (parent.exitCode === null) {
        await withinDeadline(once(parent, 'exit'));
      }
      expect(parent.exitCode).toBe(0);
      expect(parent.stderr?.readableEnded).toBe(false);

      const pending = generator.next();
      controller.abort();
      await expect(withinDeadline(pending)).resolves.toEqual({
        done: true,
        value: undefined,
      });
    } finally {
      controller.abort();
      const spawned = vi.mocked(spawn).mock.results[0];
      const parent = spawned?.type === 'return' ? spawned.value : undefined;
      if (parent?.exitCode === null && parent.signalCode === null) {
        try {
          parent.kill('SIGKILL');
        } catch (error) {
          reportCleanupError(error);
        }
      }
      if (descendantPid && descendantPid > 0) {
        try {
          process.kill(descendantPid, 'SIGKILL');
        } catch (error) {
          if (!isNodeError(error) || error.code !== 'ESRCH') {
            reportCleanupError(error);
          }
        }
      }
      await generator.return().catch(reportCleanupError);
    }
  });

  it('escalates a silent Windows child after a stalled graceful tree kill', async () => {
    vi.useFakeTimers();
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    const { child, exit } = mockStreamingChild();
    const helper = { unref: vi.fn() } as unknown as ChildProcess;
    const helperAborted = vi.fn();
    const taskkill = vi
      .mocked(execFile)
      .mockImplementationOnce((_file, _args, options, callback) => {
        options?.signal?.addEventListener('abort', () => {
          helperAborted();
          callback?.(new Error('Helper cancelled'), '', '');
        });
        return helper;
      })
      .mockImplementationOnce((_file, _args, _options, callback) => {
        queueMicrotask(() => {
          exit();
          callback?.(null, '', '');
        });
        return helper;
      });
    const controller = new AbortController();
    const generator = execStreaming('silent-command', [], {
      signal: controller.signal,
    });
    const onResult = vi.fn();
    const read = generator.next().then(onResult);

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(spawn).toHaveBeenCalledOnce();
      controller.abort();
      expect(taskkill).toHaveBeenCalledOnce();
      expect(onResult).not.toHaveBeenCalled();
      await vi.advanceTimersToNextTimerAsync();
      expect(helperAborted).toHaveBeenCalledOnce();
      expect(taskkill).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync();

      expect(
        taskkill.mock.calls.map(([command, args]) => [
          path.basename(command),
          args,
        ]),
      ).toEqual([
        ['taskkill.exe', ['/pid', String(child.pid), '/t']],
        ['taskkill.exe', ['/pid', String(child.pid), '/t', '/f']],
      ]);
      expect(onResult).toHaveBeenCalledWith({ done: true, value: undefined });
      await read;
      expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      controller.abort();
      exit();
      await vi.runAllTimersAsync();
      await generator.return();
    }
  });

  it('runs sandbox cleanup and termination once when a consumer returns and aborts', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    const { child, exit } = mockStreamingChild();
    const kill = vi
      .spyOn(process, 'kill')
      .mockImplementation((_pid, signal) => {
        if (signal === 'SIGTERM') {
          queueMicrotask(exit);
          return true;
        }
        return false;
      });
    const cleanup = vi.fn();
    const sandboxManager = new NoopSandboxManager();
    vi.spyOn(sandboxManager, 'prepareCommand').mockResolvedValue({
      program: 'streaming-command',
      args: [],
      env: {},
      cleanup,
    });
    const controller = new AbortController();
    const generator = execStreaming('streaming-command', [], {
      signal: controller.signal,
      sandboxManager,
      detached: true,
    });
    try {
      child.stdout.write('first\n');
      await expect(generator.next()).resolves.toEqual({
        done: false,
        value: 'first',
      });
      const closing = generator.return();
      controller.abort();
      await closing;
      expect(
        kill.mock.calls.filter(([, signal]) => signal === 'SIGTERM'),
      ).toHaveLength(1);
      expect(cleanup).toHaveBeenCalledOnce();
      expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
    } finally {
      exit();
      await generator.return();
    }
  });

  it('completes a pre-aborted request without preparing or spawning a command', async () => {
    const controller = new AbortController();
    controller.abort();
    const sandboxManager = new NoopSandboxManager();
    const prepareCommand = vi.spyOn(sandboxManager, 'prepareCommand');
    const generator = execStreaming('pre-aborted-command', [], {
      signal: controller.signal,
      sandboxManager,
    });

    await expect(generator.next()).resolves.toEqual({
      done: true,
      value: undefined,
    });
    expect(prepareCommand).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
  });
});
