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
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { debugLogger } from '../utils/debugLogger.js';

describe('Background Tools', () => {
  let listTool: ListBackgroundProcessesTool;
  let readTool: ReadBackgroundOutputTool;
  let logDir: string;
  const backgroundPid = 12345;
  const bus = createMockMessageBus();

  beforeEach(() => {
    vi.restoreAllMocks();
    const mockContext = {
      config: { getSessionId: () => 'default' },
    } as unknown as AgentLoopContext;
    listTool = new ListBackgroundProcessesTool(mockContext, bus);
    readTool = new ReadBackgroundOutputTool(mockContext, bus);
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-background-'));
    vi.spyOn(ShellExecutionService, 'getLogDir').mockReturnValue(logDir);
  });

  afterEach(async () => {
    await ShellExecutionService.kill(backgroundPid);
    ShellExecutionService.resetForTest();
    ExecutionLifecycleService.resetForTest();
    fs.rmSync(logDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function backgroundProcess(output: string) {
    // Supply the minimum state of a spawned child with a deterministic PID.
    ShellExecutionService['activeChildProcesses'].set(backgroundPid, {
      process: {} as ChildProcess,
      state: {
        output,
        truncated: false,
        sniffChunks: [],
        binaryBytesReceived: 0,
      },
      command: 'bg command',
      sessionId: 'default',
    });
    ExecutionLifecycleService.attachExecution(backgroundPid, {
      executionMethod: 'child_process',
    });
    expect(ShellExecutionService.background(backgroundPid)).toBe(true);
  }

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
    backgroundProcess('');

    const invocation = listTool.build({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });

    expect(result.llmContent).toContain(
      `[PID ${backgroundPid}] RUNNING: \`bg command\``,
    );
  });

  it('records and reads only the new output after a PID is reused', async () => {
    const legacyPath = path.join(logDir, `background-${backgroundPid}.log`);
    fs.writeFileSync(legacyPath, 'legacy output');
    backgroundProcess('previous output');
    const previousPath = ShellExecutionService.getBackgroundProcess(
      backgroundPid,
      'default',
    )!.logPath!;
    expect(ShellExecutionService.isBackgroundLogActive(previousPath)).toBe(
      true,
    );
    await ShellExecutionService.kill(backgroundPid);
    expect(ShellExecutionService.isBackgroundLogActive(previousPath)).toBe(
      false,
    );

    backgroundProcess('new output');
    const newPath = ShellExecutionService.getBackgroundProcess(
      backgroundPid,
      'default',
    )!.logPath!;
    await ShellExecutionService.kill(backgroundPid);

    expect(newPath).not.toBe(previousPath);
    expect(newPath).not.toBe(legacyPath);
    expect(fs.readFileSync(newPath, 'utf-8')).toBe('new output\n');
    expect(fs.readFileSync(previousPath, 'utf-8')).toBe('previous output\n');
    expect(fs.readFileSync(legacyPath, 'utf-8')).toBe('legacy output');
    const result = await readTool
      .build({ pid: backgroundPid })
      .execute({ abortSignal: new AbortController().signal });
    expect(result.llmContent).toBe('Full Log Output:\nnew output');
  });

  it('retries an exclusive-create collision without writing to the existing log', async () => {
    const openSync = fs.openSync;
    let occupiedPath: string | undefined;
    vi.spyOn(fs, 'openSync').mockImplementationOnce((filePath, flags, mode) => {
      occupiedPath = String(filePath);
      const fd = openSync(filePath, 'wx');
      try {
        fs.writeSync(fd, 'occupied log');
      } finally {
        fs.closeSync(fd);
      }
      return openSync(filePath, flags, mode);
    });

    backgroundProcess('new output');
    const newPath = ShellExecutionService.getBackgroundProcess(
      backgroundPid,
      'default',
    )!.logPath!;
    await ShellExecutionService.kill(backgroundPid);

    expect(newPath).not.toBe(occupiedPath);
    expect(fs.readFileSync(occupiedPath!, 'utf-8')).toBe('occupied log');
    expect(fs.readFileSync(newPath, 'utf-8')).toBe('new output\n');
  });

  it('reports unavailable output when log initialization fails after PID reuse', async () => {
    backgroundProcess('previous output');
    await ShellExecutionService.kill(backgroundPid);
    const error = Object.assign(new Error('Permission denied'), {
      code: 'EACCES',
    });
    vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw error;
    });
    const warn = vi.spyOn(debugLogger, 'warn').mockImplementation(() => {});

    backgroundProcess('new output');

    expect(warn).toHaveBeenCalledWith(
      'Failed to setup background logging:',
      error,
    );
    expect(
      ShellExecutionService.getBackgroundProcess(backgroundPid, 'default')
        ?.logPath,
    ).toBeUndefined();
    const result = await readTool
      .build({ pid: backgroundPid })
      .execute({ abortSignal: new AbortController().signal });
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('No output log found');
    expect(result.llmContent).not.toContain('previous output');
    expect(result.error?.message).not.toContain(logDir);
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
      logPath: path.join(logDir, 'missing.log'),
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
    const logPath = path.join(logDir, 'execution.log');

    const history = new Map();
    history.set(pid, {
      command: 'unknown command',
      logPath,
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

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
    const logPath = path.join(logDir, 'execution.log');

    const history = new Map();
    history.set(pid, {
      command: 'empty output command',
      logPath,
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

    fs.writeFileSync(logPath, '');

    const invocation = readTool.build({ pid });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });

    expect(result.llmContent).toContain('Log is empty');
  });

  it('read_background_output should handle direct tool errors gracefully', async () => {
    const pid = 55555;
    const logPath = path.join(logDir, 'execution.log');

    const history = new Map();
    history.set(pid, {
      command: 'fail command',
      logPath,
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

    fs.writeFileSync(logPath, 'dummy content');

    // Mock open to throw to hit catch block
    vi.spyOn(fs.promises, 'open').mockRejectedValue(
      new Error(`Simulated read error at ${logPath}`),
    );

    const invocation = readTool.build({ pid });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (invocation as any).context = { config: { getSessionId: () => 'default' } };
    const result = await invocation.execute({
      abortSignal: new AbortController().signal,
    });

    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('Error reading background log');
    expect(result.llmContent).not.toContain(logPath);
    expect(result.error?.message).not.toContain(logPath);
  });

  it('read_background_output should deny access if log is a symbolic link', async () => {
    const pid = 66666;
    const logPath = path.join(logDir, 'execution.log');

    const history = new Map();
    history.set(pid, {
      command: 'symlink command',
      logPath,
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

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
  });

  it('read_background_output should tail reading trailing logic correctly', async () => {
    const pid = 77777;
    const logPath = path.join(logDir, 'execution.log');

    const history = new Map();
    history.set(pid, {
      command: 'tail command',
      logPath,
      status: 'running',
      startTime: Date.now(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ShellExecutionService as any).backgroundProcessHistory.set(
      'default',
      history,
    );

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
  });
});
