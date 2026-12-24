/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ShellExecutionService,
  type BackgroundProcessRecord,
} from '../services/shellExecutionService.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import {
  ListBackgroundProcessesTool,
  ReadBackgroundOutputTool,
} from './shellBackgroundTools.js';
import { createMockMessageBus } from '../test-utils/mock-message-bus.js';
import fs from 'node:fs';
import type { AgentLoopContext } from '../config/agent-loop-context.js';

describe('Background Tools', () => {
  let listTool: ListBackgroundProcessesTool;
  let readTool: ReadBackgroundOutputTool;
  const bus = createMockMessageBus();

  beforeEach(() => {
    vi.restoreAllMocks();
    const mockContext = {
      config: { getSessionId: () => 'default' },
    } as unknown as AgentLoopContext;
    listTool = new ListBackgroundProcessesTool(mockContext, bus);
    readTool = new ReadBackgroundOutputTool(mockContext, bus);

    // Clear history to avoid state leakage from previous runs
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.clear();
  });

  it('list_background_processes should return empty message when no processes', async () => {
    const invocation = listTool.build({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });
    expect(result.llmContent).toBe('No background processes found.');
  });

  it('list_background_processes should list processes after they are backgrounded', async () => {
    const pid = 99999 + Math.floor(Math.random() * 1000);

    // Simulate adding to history
    // Since background method relies on activePtys/activeChildProcesses,
    // we should probably mock those or just call the history add logic if we can't easily trigger background.
    // Wait, ShellExecutionService.background() reads from activePtys/activeChildProcesses!
    // So we MUST populate them or mock them!
    // Let's use vi.spyOn or populate the map if accessible?
    // activePtys is private static.
    // Mock active process map to provide sessionId
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).activeChildProcesses.set(pid, {
      process: {},
      state: { output: '' },
      command: 'unknown command',
      sessionId: 'default',
    });
    ExecutionLifecycleService.attachExecution(pid, {
      executionMethod: 'child_process',
    });

    ShellExecutionService.background(pid, 'default', 'unknown command');

    const invocation = listTool.build({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });

    expect(result.llmContent).toContain(
      `[PID ${pid}] RUNNING: \`unknown command\``,
    );
  });

  it('list_background_processes should show exited status with code or signal', async () => {
    const pid = 98989;
    const history = new Map();
    history.set(pid, {
      command: 'exited command',
      status: 'exited',
      exitCode: 1,
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

    const invocation = listTool.build({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });

    expect(result.llmContent).toContain(
      `- [PID ${pid}] EXITED: \`exited command\` (Exit Code: 1)`,
    );
  });

  it.each([
    {
      name: 'a null exit code without a signal',
      exitCode: null,
      signal: undefined,
      suffix: '',
    },
    {
      name: 'a null exit code with a signal',
      exitCode: null,
      signal: 15,
      suffix: ' (Signal: 15)',
    },
    {
      name: 'an undefined exit code with a signal',
      exitCode: undefined,
      signal: 15,
      suffix: ' (Signal: 15)',
    },
    {
      name: 'a zero exit code reported together with a signal',
      exitCode: 0,
      signal: 9,
      suffix: ' (Signal: 9)',
    },
    {
      name: 'a zero exit code without a signal',
      exitCode: 0,
      signal: undefined,
      suffix: ' (Exit Code: 0)',
    },
    {
      name: 'a non-zero exit code with a zero signal value',
      exitCode: 2,
      signal: 0,
      suffix: ' (Exit Code: 2)',
    },
  ])(
    'list_background_processes should format $name',
    async ({ exitCode, signal, suffix }) => {
      const pid = 97979;
      const history = new Map<number, BackgroundProcessRecord>([
        [
          pid,
          {
            command: 'bg command',
            status: 'exited',
            exitCode,
            signal,
            startTime: Date.now(),
          },
        ],
      ]);
      (
        ShellExecutionService as unknown as {
          backgroundProcessHistory: Map<
            string,
            Map<number, BackgroundProcessRecord>
          >;
        }
      ).backgroundProcessHistory.set('default', history);

      const result = await listTool
        .build({})
        .execute({ abortSignal: new AbortController().signal });

      expect(result.llmContent).toBe(
        `- [PID ${pid}] EXITED: \`bg command\`${suffix}`,
      );
      expect(result.returnDisplay).toBe(result.llmContent);
    },
  );

  it('read_background_output should return error if log file does not exist', async () => {
    const pid = 12345 + Math.floor(Math.random() * 1000);
    const history = new Map();
    history.set(pid, {
      command: 'unknown command',
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

    const invocation = readTool.build({ pid });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('No output log found');
  });

  it('read_background_output should read content from log file', async () => {
    const pid = 88888 + Math.floor(Math.random() * 1000);
    const logPath = ShellExecutionService.getLogFilePath(pid);
    const logDir = ShellExecutionService.getLogDir();

    // Ensure dir exists
    // Add to history to pass access check
    const history = new Map();
    history.set(pid, {
      command: 'unknown command',
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

    // Ensure dir exists
    fs.mkdirSync(logDir, { recursive: true });

    // Write mock log
    fs.writeFileSync(logPath, 'line 1\nline 2\nline 3\n');

    const invocation = readTool.build({ pid, lines: 2 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });

    expect(result.llmContent).toContain('Showing last 2 of 3 lines');
    expect(result.llmContent).toContain('line 2\nline 3');

    // Cleanup
    fs.unlinkSync(logPath);
  });

  it('read_background_output should return Access Denied for processes in other sessions', async () => {
    const pid = 77777;
    const history = new Map();
    history.set(pid, {
      command: 'other command',
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'other-session',
      history,
    );

    const invocation = readTool.build({ pid });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } }; // Asking for PID from another session
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('Access denied');
  });

  it('read_background_output should handle empty log files', async () => {
    const pid = 66666;
    const logPath = ShellExecutionService.getLogFilePath(pid);
    const logDir = ShellExecutionService.getLogDir();

    const history = new Map();
    history.set(pid, {
      command: 'empty output command',
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(logPath, '');

    const invocation = readTool.build({ pid });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });

    expect(result.llmContent).toContain('Log is empty');

    fs.unlinkSync(logPath);
  });

  it('read_background_output should handle direct tool errors gracefully', async () => {
    const pid = 55555;
    const logPath = ShellExecutionService.getLogFilePath(pid);
    const logDir = ShellExecutionService.getLogDir();

    const history = new Map();
    history.set(pid, {
      command: 'fail command',
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(logPath, 'dummy content');

    // Mock open to throw to hit catch block
    vi.spyOn(fs.promises, 'open').mockRejectedValue(
      new Error('Simulated read error'),
    );

    const invocation = readTool.build({ pid });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('Error reading background log');

    fs.unlinkSync(logPath);
  });

  it('read_background_output should deny access if log is a symbolic link', async () => {
    const pid = 66666;
    const logPath = ShellExecutionService.getLogFilePath(pid);
    const logDir = ShellExecutionService.getLogDir();

    const history = new Map();
    history.set(pid, {
      command: 'symlink command',
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(logPath, 'dummy content');

    // Mock open to throw ELOOP error for symbolic link
    const mockError = new Error('ELOOP: too many symbolic links encountered');
    Object.assign(mockError, { code: 'ELOOP' });
    vi.spyOn(fs.promises, 'open').mockRejectedValue(mockError);

    const invocation = readTool.build({ pid });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });

    expect(result.llmContent).toContain('Access is denied');
    expect(result.error?.message).toContain('Symbolic link detected');

    fs.unlinkSync(logPath);
  });

  it('read_background_output should tail reading trailing logic correctly', async () => {
    const pid = 77777;
    const logPath = ShellExecutionService.getLogFilePath(pid);
    const logDir = ShellExecutionService.getLogDir();

    const history = new Map();
    history.set(pid, {
      command: 'tail command',
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

    fs.mkdirSync(logDir, { recursive: true });
    // Write 5 lines
    fs.writeFileSync(logPath, 'line1\nline2\nline3\nline4\nline5');

    const invocation = readTool.build({ pid, lines: 2 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });

    expect(result.llmContent).toContain('line4\nline5');
    expect(result.llmContent).not.toContain('line1');

    fs.unlinkSync(logPath);
  });

  describe('read_background_output with logs larger than the read cap', () => {
    const pid = 33333;
    const capBytes = 64 * 1024;
    let logPath: string;

    const readLog = async (content: string, lines?: number) => {
      fs.writeFileSync(logPath, content);
      return readTool
        .build({ pid, lines })
        .execute({ abortSignal: new AbortController().signal });
    };

    beforeEach(() => {
      logPath = ShellExecutionService.getLogFilePath(pid);
      const history = new Map<number, BackgroundProcessRecord>([
        [
          pid,
          { command: 'tail command', status: 'running', startTime: Date.now() },
        ],
      ]);
      (
        ShellExecutionService as unknown as {
          backgroundProcessHistory: Map<
            string,
            Map<number, BackgroundProcessRecord>
          >;
        }
      ).backgroundProcessHistory.set('default', history);
      fs.mkdirSync(ShellExecutionService.getLogDir(), { recursive: true });
    });

    afterEach(() => {
      fs.rmSync(logPath, { force: true });
    });

    it('keeps the tail of a single oversized line and marks it partial', async () => {
      const result = await readLog(`${'a'.repeat(70_000)}\n`);

      expect(result.llmContent).toContain('a'.repeat(capBytes - 1));
      expect(result.llmContent).not.toContain('Full Log Output');
      expect(result.llmContent).toMatch(/^Partial Log Output/);
    });

    it('keeps a complete first line when the read starts on a line boundary', async () => {
      const tail = `first\n${'b'.repeat(capBytes - 7)}\n`;
      expect(Buffer.byteLength(tail)).toBe(capBytes);

      const result = await readLog(`old\n${tail}`);

      expect(result.llmContent).toContain('first\n');
      expect(result.llmContent).not.toContain('old');
    });

    it('keeps a complete first line after a CRLF line boundary', async () => {
      const tail = `first\r\n${'b'.repeat(capBytes - 9)}\r\n`;
      expect(Buffer.byteLength(tail)).toBe(capBytes);

      const result = await readLog(`old\r\n${tail}`);

      expect(result.llmContent).toContain('first\r\n');
      expect(result.llmContent).not.toContain('old');
    });

    it('reads a log of exactly the cap size as full output', async () => {
      const content = `start\n${'c'.repeat(capBytes - 7)}\n`;
      expect(Buffer.byteLength(content)).toBe(capBytes);

      const result = await readLog(content);

      expect(result.llmContent).toBe(
        `Full Log Output:\nstart\n${'c'.repeat(capBytes - 7)}`,
      );
    });

    it('drops a partial first line when later complete lines exist', async () => {
      const result = await readLog(
        `${'x'.repeat(capBytes)}\nkeep1\nkeep2\n`,
        100,
      );

      expect(result.llmContent).toMatch(/keep1\nkeep2$/);
      expect(result.llmContent).not.toContain('x');
    });

    it('keeps the tail of an oversized line followed only by blank lines', async () => {
      const result = await readLog(`${'A'.repeat(70_000)}\n\n`);

      expect(result.llmContent).toMatch(/^Partial Log Output/);
      expect(result.llmContent).toContain('A'.repeat(capBytes - 2));
    });

    it('returns the blank line when only the last line is requested', async () => {
      const result = await readLog(`${'A'.repeat(70_000)}\n\n`, 1);

      expect(result.llmContent).toBe('Partial Log Output (last 64 KB):\n');
    });

    it('does not split a multi-byte UTF-8 character at the read boundary', async () => {
      // 3-byte characters: the 64 KB window starts on a continuation byte.
      const result = await readLog('€'.repeat(30_000));

      const output = String(result.llmContent).split('\n').pop();
      expect(output).not.toContain('�');
      expect(output).toMatch(/^€+$/);
    });

    it('labels a truncated multi-line log as partial', async () => {
      const result = await readLog('log line\n'.repeat(20_000), 5);

      expect(result.llmContent).not.toContain('Full Log Output');
      expect(result.llmContent).toMatch(/^Partial Log Output/);
    });

    it('still labels a log under the cap as full output', async () => {
      const result = await readLog('line 1\nline 2\n');

      expect(result.llmContent).toBe('Full Log Output:\nline 1\nline 2');
    });

    it('only decodes the bytes read when the log shrinks after stat', async () => {
      const realOpen = fs.promises.open.bind(fs.promises);
      const openSpy = vi
        .spyOn(fs.promises, 'open')
        .mockImplementation(async (...args) => {
          const handle = await realOpen(...args);
          const realStat = handle.stat.bind(handle);
          // Report a larger size than the file has, as if it was truncated
          // between stat() and read().
          handle.stat = (async () =>
            Object.assign(await realStat(), {
              size: 100,
            })) as typeof handle.stat;
          return handle;
        });

      try {
        const result = await readLog('line 1\nline 2\n');

        expect(result.llmContent).toBe('Full Log Output:\nline 1\nline 2');
      } finally {
        openSpy.mockRestore();
      }
    });
  });
});
