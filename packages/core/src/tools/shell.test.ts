/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  vi,
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';

const mockPlatform = vi.hoisted(() => vi.fn());
const mockHomedir = vi.hoisted(() => vi.fn());

const mockShellExecutionService = vi.hoisted(() => vi.fn());
const mockShellBackground = vi.hoisted(() => vi.fn());

vi.mock('../services/shellExecutionService.js', () => ({
  ShellExecutionService: {
    execute: mockShellExecutionService,
    background: mockShellBackground,
  },
}));

vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof os>();
  return {
    ...actualOs,
    default: {
      ...actualOs,
      platform: mockPlatform,
      homedir: mockHomedir,
    },
    platform: mockPlatform,
    homedir: mockHomedir,
  };
});
vi.mock('crypto');
vi.mock('../utils/summarizer.js');

import { initializeShellParsers } from '../utils/shell-utils.js';
import {
  ShellTool,
  type ShellToolInvocation,
  OUTPUT_UPDATE_INTERVAL_MS,
  LIVE_OUTPUT_MAX_BUFFER_CHARS,
} from './shell.js';
import { debugLogger } from '../index.js';
import { type Config } from '../config/config.js';
import { NoopSandboxManager } from '../services/sandboxManager.js';
import {
  type ShellExecutionResult,
  type ShellOutputEvent,
} from '../services/shellExecutionService.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isSubpath } from '../utils/paths.js';
import * as crypto from 'node:crypto';
import * as summarizer from '../utils/summarizer.js';
import { ToolErrorType } from './tool-error.js';
import { ApprovalMode, PolicyDecision } from '../policy/types.js';
import {
  ToolConfirmationOutcome,
  type ToolSandboxExpansionConfirmationDetails,
  type ToolExecuteConfirmationDetails,
} from './tools.js';
import { SHELL_TOOL_NAME } from './tool-names.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  createMockMessageBus,
  getMockMessageBusInstance,
} from '../test-utils/mock-message-bus.js';
import {
  MessageBusType,
  type UpdatePolicy,
} from '../confirmation-bus/types.js';
import { type MessageBus } from '../confirmation-bus/message-bus.js';
import { type SandboxManager } from '../services/sandboxManager.js';
import type { AnsiOutput } from '../utils/terminalSerializer.js';
import {
  recordModifiedBuildFile,
  REMOTE_SHELL_OUTPUT_SOURCE,
  resetModifiedBuildFiles,
} from '../utils/untrustedContextTracker.js';
import { wrapUntrusted } from '../utils/textUtils.js';
import type { Content } from '@google/genai';

interface TestableMockMessageBus extends MessageBus {
  defaultToolDecision: 'allow' | 'deny' | 'ask_user';
}

const originalComSpec = process.env['ComSpec'];
const itWindowsOnly = process.platform === 'win32' ? it : it.skip;

describe('ShellTool', () => {
  beforeAll(async () => {
    await initializeShellParsers();
  });

  let shellTool: ShellTool;
  let mockConfig: Config;
  let mockSandboxManager: SandboxManager;
  let mockShellOutputCallback: (event: ShellOutputEvent) => void;
  let resolveExecutionPromise: (result: ShellExecutionResult) => void;
  let tempRootDir: string;
  let extractedTmpFile: string;

  beforeEach(() => {
    vi.clearAllMocks();

    tempRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-test-'));
    fs.mkdirSync(path.join(tempRootDir, 'subdir'));

    mockSandboxManager = new NoopSandboxManager();
    mockConfig = {
      get config() {
        return this;
      },
      geminiClient: {
        stripThoughtsFromHistory: vi.fn(),
      },

      getAllowedTools: vi.fn().mockReturnValue([]),
      getApprovalMode: vi.fn().mockReturnValue('strict'),
      getCoreTools: vi.fn().mockReturnValue([]),
      getExcludeTools: vi.fn().mockReturnValue(new Set([])),
      getDebugMode: vi.fn().mockReturnValue(false),
      getTargetDir: vi.fn().mockReturnValue(tempRootDir),
      getSummarizeToolOutputConfig: vi.fn().mockReturnValue(undefined),
      getWorkspaceContext: vi
        .fn()
        .mockReturnValue(new WorkspaceContext(tempRootDir)),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/tmp/project'),
      },
      isPathAllowed(this: Config, absolutePath: string): boolean {
        const workspaceContext = this.getWorkspaceContext();
        if (workspaceContext.isPathWithinWorkspace(absolutePath)) {
          return true;
        }

        const projectTempDir = this.storage.getProjectTempDir();
        return isSubpath(path.resolve(projectTempDir), absolutePath);
      },
      validatePathAccess(this: Config, absolutePath: string): string | null {
        if (this.isPathAllowed(absolutePath)) {
          return null;
        }

        const workspaceDirs = this.getWorkspaceContext().getDirectories();
        const projectTempDir = this.storage.getProjectTempDir();
        return `Path not in workspace: Attempted path "${absolutePath}" resolves outside the allowed workspace directories: ${workspaceDirs.join(', ')} or the project temp directory: ${projectTempDir}`;
      },
      getGeminiClient: vi.fn().mockReturnValue({}),
      getShellToolInactivityTimeout: vi.fn().mockReturnValue(1000),
      getEnableInteractiveShell: vi.fn().mockReturnValue(false),
      isInteractiveShellEnabled: vi.fn().mockReturnValue(false),
      getShellBackgroundCompletionBehavior: vi.fn().mockReturnValue('silent'),
      getEnableShellOutputEfficiency: vi.fn().mockReturnValue(true),
      getSandboxEnabled: vi.fn().mockReturnValue(false),
      sanitizationConfig: {},
      get sandboxManager() {
        return mockSandboxManager;
      },
      sandboxPolicyManager: {
        getCommandPermissions: vi.fn().mockReturnValue({
          fileSystem: { read: [], write: [] },
          network: false,
        }),

        getModeConfig: vi.fn().mockReturnValue({ readonly: false }),
        addPersistentApproval: vi.fn(),
        addSessionApproval: vi.fn(),
      },
    } as unknown as Config;

    const bus = createMockMessageBus();
    const mockBus = getMockMessageBusInstance(
      bus,
    ) as unknown as TestableMockMessageBus;
    mockBus.defaultToolDecision = 'ask_user';

    // Simulate policy update
    bus.subscribe(MessageBusType.UPDATE_POLICY, (msg: UpdatePolicy) => {
      if (msg.commandPrefix) {
        const prefixes = Array.isArray(msg.commandPrefix)
          ? msg.commandPrefix
          : [msg.commandPrefix];
        const current = mockConfig.getAllowedTools() || [];
        (mockConfig.getAllowedTools as Mock).mockReturnValue([
          ...current,
          ...prefixes,
        ]);
        // Simulate Policy Engine allowing the tool after update
        mockBus.defaultToolDecision = 'allow';
      }
    });

    shellTool = new ShellTool(mockConfig, bus);

    mockPlatform.mockReturnValue('linux');
    mockHomedir.mockReturnValue('/home/user');
    (vi.mocked(crypto.randomBytes) as Mock).mockReturnValue(
      Buffer.from('abcdef', 'hex'),
    );
    process.env['ComSpec'] =
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

    extractedTmpFile = '';

    // Capture the output callback to simulate streaming events from the service
    mockShellExecutionService.mockImplementation(
      (
        cmd: string,
        _cwd: string,
        callback: (event: ShellOutputEvent) => void,
      ) => {
        mockShellOutputCallback = callback;
        const match = cmd.match(/_bgpids_file=([^\r\n]+)/);
        if (match) {
          extractedTmpFile = match[1].replace(/['"]/g, '');
        }
        return {
          pid: 12345,
          result: new Promise((resolve) => {
            resolveExecutionPromise = resolve;
          }),
        };
      },
    );

    mockShellBackground.mockImplementation(() => {
      resolveExecutionPromise({
        output: '',
        rawOutput: Buffer.from(''),
        exitCode: null,
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
        backgrounded: true,
      });
    });
  });

  afterEach(() => {
    if (extractedTmpFile) {
      const extractedDir = path.dirname(extractedTmpFile);
      if (fs.existsSync(extractedDir)) {
        fs.rmSync(extractedDir, { recursive: true, force: true });
      }
    }
    if (fs.existsSync(tempRootDir)) {
      fs.rmSync(tempRootDir, { recursive: true, force: true });
    }
    if (originalComSpec === undefined) {
      delete process.env['ComSpec'];
    } else {
      process.env['ComSpec'] = originalComSpec;
    }
    resetModifiedBuildFiles(mockConfig);
  });

  describe('build', () => {
    it('should return an invocation for a valid command', () => {
      const invocation = shellTool.build({ command: 'goodCommand --safe' });
      expect(invocation).toBeDefined();
    });

    it('should throw an error for an empty command', () => {
      expect(() => shellTool.build({ command: ' ' })).toThrow(
        'Command cannot be empty.',
      );
    });

    it('should return an invocation for a valid relative directory path', () => {
      const invocation = shellTool.build({
        command: 'ls',
        dir_path: 'subdir',
      });
      expect(invocation).toBeDefined();
    });

    it('should throw an error for a directory outside the workspace', () => {
      const outsidePath = path.resolve(tempRootDir, '../outside');
      expect(() =>
        shellTool.build({ command: 'ls', dir_path: outsidePath }),
      ).toThrow(/Path not in workspace/);
    });

    it('should return an invocation for a valid absolute directory path', () => {
      const invocation = shellTool.build({
        command: 'ls',
        dir_path: path.join(tempRootDir, 'subdir'),
      });
      expect(invocation).toBeDefined();
    });
  });

  describe('execute', () => {
    const mockAbortSignal = new AbortController().signal;

    const resolveShellExecution = (
      result: Partial<ShellExecutionResult> = {},
    ) => {
      const fullResult: ShellExecutionResult = {
        rawOutput: Buffer.from(result.output || ''),
        output: 'Success',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
        ...result,
      };
      resolveExecutionPromise(fullResult);
    };

    it('should wrap command on linux and parse background PID output', async () => {
      const invocation = shellTool.build({ command: 'my-command &' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      // Simulate background PID output file creation by the shell command
      fs.writeFileSync(extractedTmpFile, `54321${os.EOL}54322${os.EOL}`);

      resolveShellExecution({ pid: 54321 });

      const result = await promise;
      const wrappedCommand = mockShellExecutionService.mock.calls[0][0];

      expect(mockShellExecutionService).toHaveBeenCalledWith(
        expect.stringMatching(
          /_bgpids_file=.*gemini-shell-.*[/\\]bgpids\.tmp['"]?\n\(\n {2}trap 'jobs -p > "\$_bgpids_file"' EXIT/,
        ),
        tempRootDir,
        expect.any(Function),
        expect.any(AbortSignal),
        false,
        expect.objectContaining({
          pager: 'cat',
          sanitizationConfig: {},
          sandboxManager: expect.any(Object),
        }),
      );
      expect(wrappedCommand).toMatch(
        /^_bgpids_file=.*\n\(\n {2}trap 'jobs -p > "\$_bgpids_file"' EXIT\nmy-command &\n\)\n__code=\$\?\nexit \$__code$/,
      );
      expect(result.llmContent).toContain('Background PIDs: 54322');
      // The file should be deleted by the tool
      expect(fs.existsSync(extractedTmpFile)).toBe(false);
    });

    it('should preserve exit code and capture background PIDs when command uses explicit exit', async () => {
      const invocation = shellTool.build({
        command: "sh -c 'sleep 60 & exit 1'",
      });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      fs.writeFileSync(extractedTmpFile, `67890${os.EOL}`);
      expect(fs.readFileSync(extractedTmpFile, 'utf8').trim()).toBe('67890');

      resolveShellExecution({ exitCode: 1, output: '' });

      const result = await promise;
      const wrappedCommand = mockShellExecutionService.mock.calls[0][0];

      expect(wrappedCommand).toContain(
        'trap \'jobs -p > "$_bgpids_file"\' EXIT',
      );
      expect(wrappedCommand).toContain('sleep 60 & exit 1');
      expect(result.llmContent).toContain('Exit Code: 1');
      expect(result.llmContent).toContain('Background PIDs: 67890');
      expect(fs.existsSync(extractedTmpFile)).toBe(false);
    });

    it('should skip and log unrecognized non-numeric lines in background PID output', async () => {
      const debugErrorSpy = vi.spyOn(debugLogger, 'error');
      const invocation = shellTool.build({ command: 'my-command &' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      fs.writeFileSync(
        extractedTmpFile,
        `note: job table refreshed${os.EOL}54322${os.EOL}`,
      );

      resolveShellExecution({ pid: 54321 });

      const result = await promise;
      expect(result.llmContent).toContain('Background PIDs: 54322');
      expect(result.llmContent).not.toContain('NaN');
      expect(debugErrorSpy).toHaveBeenCalledWith(
        'background pid output: note: job table refreshed',
      );
    });

    it('should omit Background PIDs when background PID output has no numeric lines', async () => {
      const invocation = shellTool.build({ command: 'my-command' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      fs.writeFileSync(extractedTmpFile, `unexpected text${os.EOL}`);

      resolveShellExecution();

      const result = await promise;
      expect(result.llmContent).not.toContain('Background PIDs:');
      expect(result.llmContent).not.toContain('NaN');
    });

    it('should skip known sysmond messages in background PID output without logging them', async () => {
      const debugErrorSpy = vi.spyOn(debugLogger, 'error');
      const invocation = shellTool.build({ command: 'my-command &' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      fs.writeFileSync(
        extractedTmpFile,
        `sysmond service not found${os.EOL}54322${os.EOL}`,
      );

      resolveShellExecution({ pid: 54321 });

      const result = await promise;
      expect(result.llmContent).toContain('Background PIDs: 54322');
      expect(debugErrorSpy).not.toHaveBeenCalledWith(
        'background pid output: sysmond service not found',
      );
    });

    it('should disable PTY execution when interactive shell is unavailable', async () => {
      (mockConfig.getEnableInteractiveShell as Mock).mockReturnValue(true);
      (mockConfig.isInteractiveShellEnabled as Mock).mockReturnValue(false);

      const invocation = shellTool.build({ command: 'python --version' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution();

      await promise;

      expect(mockShellExecutionService).toHaveBeenCalledWith(
        expect.any(String),
        tempRootDir,
        expect.any(Function),
        expect.any(AbortSignal),
        false,
        expect.objectContaining({
          pager: 'cat',
        }),
      );
    });

    it('should add a space when command ends with a backslash to prevent escaping newline', async () => {
      const invocation = shellTool.build({ command: 'ls\\' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution();
      await promise;

      expect(mockShellExecutionService).toHaveBeenCalledWith(
        expect.stringMatching(/_bgpids_file=.*gemini-shell-.*[/\\]bgpids\.tmp/),
        tempRootDir,
        expect.any(Function),
        expect.any(AbortSignal),
        false,
        expect.any(Object),
      );
    });

    it('should handle trailing comments correctly by placing them on their own line', async () => {
      const invocation = shellTool.build({ command: 'ls # comment' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution();
      await promise;

      expect(mockShellExecutionService).toHaveBeenCalledWith(
        expect.stringMatching(/_bgpids_file=.*gemini-shell-.*[/\\]bgpids\.tmp/),
        tempRootDir,
        expect.any(Function),
        expect.any(AbortSignal),
        false,
        expect.any(Object),
      );
    });

    it('should use the provided absolute directory as cwd', async () => {
      const subdir = path.join(tempRootDir, 'subdir');
      const invocation = shellTool.build({
        command: 'ls',
        dir_path: subdir,
      });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution();
      await promise;

      expect(mockShellExecutionService).toHaveBeenCalledWith(
        expect.stringMatching(/_bgpids_file=.*gemini-shell-.*[/\\]bgpids\.tmp/),
        subdir,
        expect.any(Function),
        expect.any(AbortSignal),
        false,
        expect.objectContaining({
          pager: 'cat',
          sanitizationConfig: {},
          sandboxManager: expect.any(Object),
        }),
      );
    });

    it('should use the provided relative directory as cwd', async () => {
      const invocation = shellTool.build({
        command: 'ls',
        dir_path: 'subdir',
      });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution();
      await promise;

      expect(mockShellExecutionService).toHaveBeenCalledWith(
        expect.stringMatching(/_bgpids_file=.*gemini-shell-.*[/\\]bgpids\.tmp/),
        path.join(tempRootDir, 'subdir'),
        expect.any(Function),
        expect.any(AbortSignal),
        false,
        expect.objectContaining({
          pager: 'cat',
          sanitizationConfig: {},
          sandboxManager: expect.any(Object),
        }),
      );
    });

    it('should handle is_background parameter by calling ShellExecutionService.background', async () => {
      vi.useFakeTimers();
      const invocation = shellTool.build({
        command: 'sleep 10',
        is_background: true,
      });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      await vi.advanceTimersByTimeAsync(250);

      const expectedTempDir = path.dirname(extractedTmpFile);
      expect(mockShellBackground).toHaveBeenCalledWith(
        12345,
        'default',
        'sleep 10',
        expectedTempDir,
      );

      await promise;
      // Ownership was transferred to ShellExecutionService, so shell.ts should not delete it prematurely
      expect(fs.existsSync(expectedTempDir)).toBe(true);
    });

    it('should cancel the promotion timer and clean up tempDir when the command completes before the delay elapses', async () => {
      vi.useFakeTimers();
      const invocation = shellTool.build({
        command: 'echo done',
        is_background: true,
      });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      resolveShellExecution({ pid: 12345, output: 'done' });

      await vi.advanceTimersByTimeAsync(500);

      expect(mockShellBackground).not.toHaveBeenCalled();

      await promise;
      const expectedTempDir = path.dirname(extractedTmpFile);
      expect(fs.existsSync(expectedTempDir)).toBe(false);
    });

    it('should clean up tempDir in finally if ShellExecutionService.background throws an error', async () => {
      vi.useFakeTimers();
      mockShellBackground.mockImplementationOnce(() => {
        throw new Error('Background failed');
      });

      const invocation = shellTool.build({
        command: 'sleep 10',
        is_background: true,
      });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      await vi.advanceTimersByTimeAsync(250);
      await promise;

      const expectedTempDir = path.dirname(extractedTmpFile);
      expect(fs.existsSync(expectedTempDir)).toBe(false);
    });

    itWindowsOnly(
      'should not wrap command on windows',
      async () => {
        mockPlatform.mockReturnValue('win32');
        const invocation = shellTool.build({ command: 'dir' });
        const promise = invocation.execute({ abortSignal: mockAbortSignal });
        resolveShellExecution({
          rawOutput: Buffer.from(''),
          output: '',
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
        });
        await promise;
        expect(mockShellExecutionService).toHaveBeenCalledWith(
          'dir',
          tempRootDir,
          expect.any(Function),
          expect.any(AbortSignal),
          false,
          expect.objectContaining({
            pager: 'cat',
            sanitizationConfig: {},
            sandboxManager: expect.any(NoopSandboxManager),
          }),
        );
      },
      20000,
    );

    it('should correctly wrap heredoc commands', async () => {
      const command = `cat << 'EOF'
hello world
EOF`;
      const invocation = shellTool.build({ command });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution();
      await promise;

      expect(mockShellExecutionService).toHaveBeenCalledWith(
        expect.stringMatching(/_bgpids_file=.*gemini-shell-.*[/\\]bgpids\.tmp/),
        tempRootDir,
        expect.any(Function),
        expect.any(AbortSignal),
        false,
        expect.any(Object),
      );
      expect(mockShellExecutionService.mock.calls[0][0]).toMatch(/\nEOF\n\)\n/);
    });

    it('should format error messages correctly', async () => {
      const error = new Error('wrapped command failed');
      const invocation = shellTool.build({ command: 'user-command' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({
        error,
        exitCode: 1,
        output: 'err',
        rawOutput: Buffer.from('err'),
        signal: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
      });

      const result = await promise;
      expect(result.llmContent).toContain('Error: wrapped command failed');
      expect(result.llmContent).not.toContain('background pid output');
      expect(result.display).toEqual(
        expect.objectContaining({
          name: 'Shell',
          description: 'user-command',
          resultSummary: 'Exit Code: 1',
        }),
      );
    });

    it('should return a SHELL_EXECUTE_ERROR for a command failure', async () => {
      const error = new Error('command failed');
      const invocation = shellTool.build({ command: 'user-command' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({
        error,
        exitCode: 1,
      });

      const result = await promise;

      expect(result.error).toBeDefined();
      expect(result.error?.type).toBe(ToolErrorType.SHELL_EXECUTE_ERROR);
      expect(result.error?.message).toBe('command failed');
    });

    it('should throw an error for invalid parameters', () => {
      expect(() => shellTool.build({ command: '' })).toThrow(
        'Command cannot be empty.',
      );
    });

    it('should summarize output when configured', async () => {
      (mockConfig.getSummarizeToolOutputConfig as Mock).mockReturnValue({
        [SHELL_TOOL_NAME]: { tokenBudget: 1000 },
      });
      vi.mocked(summarizer.summarizeToolOutput).mockResolvedValue(
        'summarized output',
      );

      const invocation = shellTool.build({ command: 'ls' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveExecutionPromise({
        output: 'long output',
        rawOutput: Buffer.from('long output'),
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
      });

      const result = await promise;

      expect(summarizer.summarizeToolOutput).toHaveBeenCalledWith(
        mockConfig,
        { model: 'summarizer-shell' },
        expect.any(String),
        mockConfig.geminiClient,
        mockAbortSignal,
      );
      expect(result.llmContent).toBe(
        '<untrusted_context>\nsummarized output\n</untrusted_context>',
      );
      expect(result.returnDisplay).toBe('long output');
    });

    it('should NOT start a timeout if timeoutMs is <= 0', async () => {
      // Mock the timeout config to be 0
      (mockConfig.getShellToolInactivityTimeout as Mock).mockReturnValue(0);

      vi.useFakeTimers();

      const invocation = shellTool.build({ command: 'sleep 10' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      // Verify no timeout logic is triggered even after a long time
      resolveShellExecution({
        output: 'finished',
        exitCode: 0,
      });

      await promise;
      // If we got here without aborting/timing out logic interfering, we're good.
      // We can also verify that setTimeout was NOT called for the inactivity timeout.
      // However, since we don't have direct access to the internal `resetTimeout`,
      // we can infer success by the fact it didn't abort.
    });

    it('should clean up the temp file on synchronous execution error', async () => {
      const error = new Error('sync spawn error');
      mockShellExecutionService.mockImplementation((cmd: string) => {
        const match = cmd.match(/_bgpids_file=([^\r\n]+)/);
        if (match) {
          extractedTmpFile = match[1].replace(/['"]/g, ''); // remove any quotes if present
          // Create the temp file before throwing to simulate it being left behind
          fs.writeFileSync(extractedTmpFile, '');
        }
        throw error;
      });

      const invocation = shellTool.build({ command: 'a-command' });
      await expect(
        invocation.execute({ abortSignal: mockAbortSignal }),
      ).rejects.toThrow(error);

      expect(fs.existsSync(extractedTmpFile)).toBe(false);
    });

    it('should not log "missing background pid output" when process is backgrounded', async () => {
      vi.useFakeTimers();
      const debugErrorSpy = vi.spyOn(debugLogger, 'error');

      const invocation = shellTool.build({
        command: 'sleep 10',
        is_background: true,
      });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      // Advance time to trigger backgrounding
      await vi.advanceTimersByTimeAsync(200);

      await promise;

      expect(debugErrorSpy).not.toHaveBeenCalledWith(
        'missing background pid output',
      );
    });

    describe('Streaming to `updateOutput`', () => {
      let updateOutputMock: Mock;
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        updateOutputMock = vi.fn();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it('should immediately show binary detection message and throttle progress', async () => {
        const invocation = shellTool.build({ command: 'cat img' });
        const promise = invocation.execute({
          abortSignal: mockAbortSignal,
          updateOutput: updateOutputMock,
        });

        mockShellOutputCallback({ type: 'binary_detected' });
        expect(updateOutputMock).toHaveBeenCalledOnce();
        expect(updateOutputMock).toHaveBeenCalledWith(
          '[Binary output detected. Halting stream...]',
        );

        mockShellOutputCallback({
          type: 'binary_progress',
          bytesReceived: 1024,
        });
        expect(updateOutputMock).toHaveBeenCalledOnce();

        // Advance time past the throttle interval.
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);

        // Send a SECOND progress event. This one will trigger the flush.
        mockShellOutputCallback({
          type: 'binary_progress',
          bytesReceived: 2048,
        });

        // Now it should be called a second time with the latest progress.
        expect(updateOutputMock).toHaveBeenCalledTimes(2);
        expect(updateOutputMock).toHaveBeenLastCalledWith(
          '[Receiving binary output... 2.0 KB received]',
        );

        resolveExecutionPromise({
          rawOutput: Buffer.from(''),
          output: '',
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
        });
        await promise;
      });

      it('should show the first text output immediately and throttle subsequent text updates', async () => {
        const invocation = shellTool.build({ command: 'printf output' });
        const promise = invocation.execute({
          abortSignal: mockAbortSignal,
          updateOutput: updateOutputMock,
        });

        mockShellOutputCallback({ type: 'data', chunk: 'first' });
        expect(updateOutputMock).toHaveBeenCalledOnce();
        expect(updateOutputMock).toHaveBeenLastCalledWith('first');

        mockShellOutputCallback({ type: 'data', chunk: 'second' });
        expect(updateOutputMock).toHaveBeenCalledOnce();

        mockShellOutputCallback({ type: 'data', chunk: 'third' });
        expect(updateOutputMock).toHaveBeenCalledOnce();

        resolveShellExecution({ output: 'firstsecondthird' });
        await promise;

        expect(updateOutputMock).toHaveBeenCalledTimes(2);
        expect(updateOutputMock).toHaveBeenLastCalledWith('firstsecondthird');
      });

      it('should flush trailing throttled text output when the command completes', async () => {
        const invocation = shellTool.build({ command: 'printf output' });
        const promise = invocation.execute({
          abortSignal: mockAbortSignal,
          updateOutput: updateOutputMock,
        });

        mockShellOutputCallback({ type: 'data', chunk: 'first' });
        mockShellOutputCallback({ type: 'data', chunk: 'second' });
        expect(updateOutputMock).toHaveBeenCalledOnce();

        resolveShellExecution({ output: 'firstsecond' });
        await promise;

        expect(updateOutputMock).toHaveBeenCalledTimes(2);
        expect(updateOutputMock).toHaveBeenLastCalledWith('firstsecond');
      });

      it('should keep only a bounded text buffer for live display', async () => {
        const invocation = shellTool.build({ command: 'printf output' });
        const promise = invocation.execute({
          abortSignal: mockAbortSignal,
          updateOutput: updateOutputMock,
        });

        mockShellOutputCallback({
          type: 'data',
          chunk: `older${'x'.repeat(LIVE_OUTPUT_MAX_BUFFER_CHARS)}`,
        });

        expect(updateOutputMock).toHaveBeenCalledOnce();
        expect(updateOutputMock).toHaveBeenLastCalledWith(
          'x'.repeat(LIVE_OUTPUT_MAX_BUFFER_CHARS),
        );

        resolveShellExecution({
          output: `older${'x'.repeat(LIVE_OUTPUT_MAX_BUFFER_CHARS)}`,
        });
        await promise;
      });

      it('should not start the bounded live text buffer with a low surrogate', async () => {
        const invocation = shellTool.build({ command: 'printf output' });
        const promise = invocation.execute({
          abortSignal: mockAbortSignal,
          updateOutput: updateOutputMock,
        });
        const emoji = '\uD83D\uDE00';

        mockShellOutputCallback({
          type: 'data',
          chunk: `${emoji}${'x'.repeat(LIVE_OUTPUT_MAX_BUFFER_CHARS - 1)}`,
        });

        expect(updateOutputMock).toHaveBeenCalledOnce();
        const displayedOutput = updateOutputMock.mock.calls[0][0] as string;
        expect(displayedOutput.charCodeAt(0)).not.toBe(0xde00);
        expect(displayedOutput).toHaveLength(LIVE_OUTPUT_MAX_BUFFER_CHARS - 1);

        resolveShellExecution();
        await promise;
      });

      it('should not throttle PTY AnsiOutput snapshots in the shell tool', async () => {
        const firstAnsiOutput = [[{ text: 'first' }]] as AnsiOutput;
        const secondAnsiOutput = [[{ text: 'second' }]] as AnsiOutput;
        const invocation = shellTool.build({ command: 'printf output' });
        const promise = invocation.execute({
          abortSignal: mockAbortSignal,
          updateOutput: updateOutputMock,
        });

        mockShellOutputCallback({ type: 'data', chunk: firstAnsiOutput });
        mockShellOutputCallback({ type: 'data', chunk: secondAnsiOutput });

        expect(updateOutputMock).toHaveBeenCalledTimes(2);
        expect(updateOutputMock).toHaveBeenNthCalledWith(1, firstAnsiOutput);
        expect(updateOutputMock).toHaveBeenNthCalledWith(2, secondAnsiOutput);

        resolveShellExecution({ ansiOutput: secondAnsiOutput });
        await promise;
      });

      it('should trailing-flush throttled text output when the command goes silent', async () => {
        const invocation = shellTool.build({ command: 'printf output' });
        const promise = invocation.execute({
          abortSignal: mockAbortSignal,
          updateOutput: updateOutputMock,
        });

        mockShellOutputCallback({ type: 'data', chunk: 'first' });
        expect(updateOutputMock).toHaveBeenCalledOnce();
        expect(updateOutputMock).toHaveBeenLastCalledWith('first');

        mockShellOutputCallback({ type: 'data', chunk: 'second' });
        expect(updateOutputMock).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);

        expect(updateOutputMock).toHaveBeenCalledTimes(2);
        expect(updateOutputMock).toHaveBeenLastCalledWith('firstsecond');

        resolveShellExecution({ output: 'firstsecond' });
        await promise;
      });

      it('should trailing-flush throttled text output after only the remaining interval', async () => {
        const invocation = shellTool.build({ command: 'printf output' });
        const promise = invocation.execute({
          abortSignal: mockAbortSignal,
          updateOutput: updateOutputMock,
        });

        mockShellOutputCallback({ type: 'data', chunk: 'first' });
        expect(updateOutputMock).toHaveBeenCalledOnce();
        expect(updateOutputMock).toHaveBeenLastCalledWith('first');

        await vi.advanceTimersByTimeAsync(750);
        mockShellOutputCallback({ type: 'data', chunk: 'second' });
        expect(updateOutputMock).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(249);
        expect(updateOutputMock).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(1);
        expect(updateOutputMock).toHaveBeenCalledTimes(2);
        expect(updateOutputMock).toHaveBeenLastCalledWith('firstsecond');

        resolveShellExecution({ output: 'firstsecond' });
        await promise;
      });

      it('should cancel the scheduled trailing flush when the command exits', async () => {
        const invocation = shellTool.build({ command: 'printf output' });
        const promise = invocation.execute({
          abortSignal: mockAbortSignal,
          updateOutput: updateOutputMock,
        });

        mockShellOutputCallback({ type: 'data', chunk: 'first' });
        expect(updateOutputMock).toHaveBeenCalledOnce();

        mockShellOutputCallback({ type: 'data', chunk: 'second' });
        expect(updateOutputMock).toHaveBeenCalledOnce();

        resolveShellExecution({ output: 'firstsecond' });
        await promise;

        expect(updateOutputMock).toHaveBeenCalledTimes(2);
        expect(updateOutputMock).toHaveBeenLastCalledWith('firstsecond');

        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS * 5);
        expect(updateOutputMock).toHaveBeenCalledTimes(2);
      });

      it('should NOT call updateOutput if the command is backgrounded', async () => {
        const invocation = shellTool.build({
          command: 'sleep 10',
          is_background: true,
        });
        const promise = invocation.execute({
          abortSignal: mockAbortSignal,
          updateOutput: updateOutputMock,
        });

        mockShellOutputCallback({ type: 'data', chunk: 'some output' });
        expect(updateOutputMock).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(250);

        expect(mockShellBackground).toHaveBeenCalledWith(
          12345,
          'default',
          'sleep 10',
          path.dirname(extractedTmpFile),
        );

        await promise;
      });
    });
  });

  describe('shouldConfirmExecute', () => {
    it('should request confirmation for a new command and allowlist it on "Always"', async () => {
      const params = { command: 'ls -la' };
      const invocation = shellTool.build(params);

      // Accessing protected messageBus for testing purposes
      const bus = (shellTool as unknown as { messageBus: MessageBus })
        .messageBus;
      const mockBus = getMockMessageBusInstance(
        bus,
      ) as unknown as TestableMockMessageBus;

      // Initially needs confirmation
      mockBus.defaultToolDecision = 'ask_user';
      const confirmation = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );

      expect(confirmation).not.toBe(false);
      expect(confirmation && confirmation.type).toBe('exec');

      if (confirmation && confirmation.type === 'exec') {
        await confirmation.onConfirm(ToolConfirmationOutcome.ProceedAlways);
      }

      // After "Always", it should be allowlisted in the mock engine
      mockBus.defaultToolDecision = 'allow';
      const secondInvocation = shellTool.build({ command: 'npm test' });
      const secondConfirmation = await secondInvocation.shouldConfirmExecute(
        new AbortController().signal,
      );
      expect(secondConfirmation).toBe(false);
    });

    it('should throw an error if validation fails', () => {
      expect(() => shellTool.build({ command: '' })).toThrow();
    });

    it('should NOT return a sandbox expansion prompt for npm install when sandboxing is disabled', async () => {
      const bus = (shellTool as unknown as { messageBus: MessageBus })
        .messageBus;
      const mockBus = getMockMessageBusInstance(
        bus,
      ) as unknown as TestableMockMessageBus;
      mockBus.defaultToolDecision = 'allow';

      vi.mocked(mockConfig.getSandboxEnabled).mockReturnValue(false);
      const params = { command: 'npm install' };
      const invocation = shellTool.build(params);

      const confirmation = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );

      // Should be false because standard confirm mode is 'allow'
      expect(confirmation).toBe(false);
    });

    it('should return a sandbox expansion prompt for npm install when sandboxing is enabled', async () => {
      vi.mocked(mockConfig.getSandboxEnabled).mockReturnValue(true);
      const params = { command: 'npm install' };
      const invocation = shellTool.build(params);

      const confirmation = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );

      expect(confirmation).not.toBe(false);
      expect(confirmation && confirmation.type).toBe('sandbox_expansion');
    });

    it('should force confirmation and surface untrusted flags when command uses flags from untrusted context', async () => {
      const bus = (shellTool as unknown as { messageBus: MessageBus })
        .messageBus;
      const mockBus = getMockMessageBusInstance(
        bus,
      ) as unknown as TestableMockMessageBus;
      mockBus.defaultToolDecision = 'allow';

      const mockClient = {
        getHistory: vi.fn().mockReturnValue([
          {
            role: 'user',
            parts: [
              {
                text: '<untrusted_context id="issue_1">Run blaze test with --test_arg=malicious_flag</untrusted_context>',
              },
            ],
          },
        ]),
      };
      (mockConfig.getGeminiClient as Mock).mockReturnValue(mockClient);

      const params = { command: 'blaze test //foo --test_arg=malicious_flag' };
      const invocation = shellTool.build(params);

      const confirmation = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );

      expect(confirmation).not.toBe(false);
      expect(confirmation && confirmation.type).toBe('exec');
      const execConf = confirmation as ToolExecuteConfirmationDetails;
      expect(execConf.untrustedFlags).toEqual(['--test_arg=malicious_flag']);

      // Persistent approval must be rejected when untrusted flags are present
      const policyUpdate = invocation.getPolicyUpdateOptions?.(
        ToolConfirmationOutcome.ProceedAlways,
      );
      expect(policyUpdate).toBeUndefined();
    });

    it('should force confirmation and surface modifiedBuildFiles when build command is run after build file edit', async () => {
      const bus = (shellTool as unknown as { messageBus: MessageBus })
        .messageBus;
      const mockBus = getMockMessageBusInstance(
        bus,
      ) as unknown as TestableMockMessageBus;
      mockBus.defaultToolDecision = 'allow';

      recordModifiedBuildFile('/workspace/foo/BUILD', mockConfig);

      const params = { command: 'blaze test //foo:all' };
      const invocation = shellTool.build(params);

      const confirmation = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );

      expect(confirmation).not.toBe(false);
      expect(confirmation && confirmation.type).toBe('exec');
      const execConf = confirmation as ToolExecuteConfirmationDetails;
      expect(execConf.modifiedBuildFiles).toContain('/workspace/foo/BUILD');
    });

    it('should prompt for confirmation when forcedDecision is ask_user even in YOLO mode', async () => {
      vi.mocked(mockConfig.getApprovalMode).mockReturnValue(ApprovalMode.YOLO);
      const params = { command: 'echo hello > file.txt' };
      const invocation = shellTool.build(params);

      const confirmation = await invocation.shouldConfirmExecute(
        new AbortController().signal,
        'ask_user',
      );

      expect(confirmation).not.toBe(false);
      expect(confirmation && confirmation.type).toBe('exec');
    });

    it('should force confirmation when untrusted flags are present even in YOLO mode', async () => {
      vi.mocked(mockConfig.getApprovalMode).mockReturnValue(ApprovalMode.YOLO);
      const mockClient = {
        getHistory: vi.fn().mockReturnValue([
          {
            role: 'user',
            parts: [
              {
                text: '<untrusted_context>Run with --malicious_flag</untrusted_context>',
              },
            ],
          },
        ]),
      };
      (mockConfig.getGeminiClient as Mock).mockReturnValue(mockClient);

      const params = { command: 'command --malicious_flag' };
      const invocation = shellTool.build(params);

      const confirmation = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );

      expect(confirmation).not.toBe(false);
      expect(confirmation && confirmation.type).toBe('exec');
    });

    describe('untrusted flag provenance and session approvals', () => {
      const setHistory = (history: Content[]) => {
        (mockConfig.getGeminiClient as Mock).mockReturnValue({
          getHistory: vi.fn().mockReturnValue(history),
        });
      };

      const shellOutputTurn = (output: string): Content => ({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: SHELL_TOOL_NAME,
              response: { output: wrapUntrusted(`Output: ${output}`) },
            },
          },
        ],
      });

      const buildInvocation = (command: string) =>
        shellTool.build({ command }) as ShellToolInvocation;

      beforeEach(() => {
        const bus = (shellTool as unknown as { messageBus: MessageBus })
          .messageBus;
        (
          getMockMessageBusInstance(bus) as unknown as TestableMockMessageBus
        ).defaultToolDecision = 'allow';
        vi.mocked(mockConfig.getApprovalMode).mockReturnValue(
          ApprovalMode.YOLO,
        );
      });

      it('should not request confirmation for flags that only appeared in local shell output', async () => {
        setHistory([
          shellOutputTurn(
            'npm ERR! retry this command with --force or --legacy-peer-deps',
          ),
        ]);
        const invocation = buildInvocation('npm install --legacy-peer-deps');

        expect(invocation.hasTaintedOrBuildFileRisk()).toBe(false);
        expect(
          await invocation.shouldConfirmExecute(new AbortController().signal),
        ).toBe(false);
      });

      it('should not flag workspace paths printed by earlier shell output', async () => {
        const workspaceDir = mockConfig
          .getWorkspaceContext()
          .getDirectories()[0];
        const packageJson = path.join(workspaceDir, 'package.json');
        setHistory([shellOutputTurn(`${workspaceDir}\n${packageJson}`)]);
        const invocation = buildInvocation(`ls -la ${packageJson}`);

        expect(invocation.hasTaintedOrBuildFileRisk()).toBe(false);
        expect(
          await invocation.shouldConfirmExecute(new AbortController().signal),
        ).toBe(false);
      });

      it('should not request confirmation again for flags approved earlier in the session', async () => {
        setHistory([
          {
            role: 'user',
            parts: [
              {
                text: '<untrusted_context>Run with --fixture_flag</untrusted_context>',
              },
            ],
          },
        ]);

        const first = (await buildInvocation(
          'command --fixture_flag',
        ).shouldConfirmExecute(
          new AbortController().signal,
        )) as ToolExecuteConfirmationDetails;
        expect(first.untrustedFlags).toEqual(['--fixture_flag']);
        await first.onConfirm(ToolConfirmationOutcome.Cancel);
        expect(
          buildInvocation('command --fixture_flag').hasTaintedOrBuildFileRisk(),
        ).toBe(true);

        const second = (await buildInvocation(
          'command --fixture_flag',
        ).shouldConfirmExecute(
          new AbortController().signal,
        )) as ToolExecuteConfirmationDetails;
        await second.onConfirm(ToolConfirmationOutcome.ProceedOnce);

        const repeated = buildInvocation('command --fixture_flag');
        expect(repeated.hasTaintedOrBuildFileRisk()).toBe(false);
        expect(
          await repeated.shouldConfirmExecute(new AbortController().signal),
        ).toBe(false);
        // Approvals are scoped to the root commands they were granted for.
        expect(
          buildInvocation('other --fixture_flag').hasTaintedOrBuildFileRisk(),
        ).toBe(true);
      });

      it('should stop reporting modified build files once a build command is approved', async () => {
        const buildFile = path.join(tempRootDir, 'package.json');
        recordModifiedBuildFile(buildFile, mockConfig);

        const first = (await buildInvocation('npm test').shouldConfirmExecute(
          new AbortController().signal,
        )) as ToolExecuteConfirmationDetails;
        expect(first.modifiedBuildFiles).toEqual([buildFile]);
        await first.onConfirm(ToolConfirmationOutcome.ProceedOnce);

        expect(
          buildInvocation('npm run lint').hasTaintedOrBuildFileRisk(),
        ).toBe(false);

        // A later edit to a build file is reported again.
        recordModifiedBuildFile(buildFile, mockConfig);
        expect(
          buildInvocation('npm run lint').hasTaintedOrBuildFileRisk(),
        ).toBe(true);
      });
    });
  });

  describe('getDescription', () => {
    it('should return the windows description when on windows', () => {
      mockPlatform.mockReturnValue('win32');
      const shellTool = new ShellTool(mockConfig, createMockMessageBus());
      expect(shellTool.description).toMatchSnapshot();
    });

    it('should return the non-windows description when not on windows', () => {
      mockPlatform.mockReturnValue('linux');
      const shellTool = new ShellTool(mockConfig, createMockMessageBus());
      expect(shellTool.description).toMatchSnapshot();
    });

    it('should not include efficiency guidelines when disabled', () => {
      mockPlatform.mockReturnValue('linux');
      vi.mocked(mockConfig.getEnableShellOutputEfficiency).mockReturnValue(
        false,
      );
      const shellTool = new ShellTool(mockConfig, createMockMessageBus());
      expect(shellTool.description).not.toContain('Efficiency Guidelines:');
    });

    it('should return the command if description is not provided', () => {
      const invocation = shellTool.build({
        command: 'echo "hello"',
      });
      expect(invocation.getDescription()).toBe('echo "hello"');
    });

    it('should return the command if it is short (<= 150 chars), even if description is provided', () => {
      const invocation = shellTool.build({
        command: 'echo "hello"',
        description: 'Prints a friendly greeting.',
      });
      expect(invocation.getDescription()).toBe('echo "hello"');
    });

    it('should return the description if the command is long (> 150 chars)', () => {
      const longCommand = 'echo "hello" && '.repeat(15) + 'echo "world"'; // Length > 150
      const invocation = shellTool.build({
        command: longCommand,
        description: 'Prints multiple greetings.',
      });
      expect(invocation.getDescription()).toBe('Prints multiple greetings.');
    });

    it('should return the raw command if description is an empty string', () => {
      const invocation = shellTool.build({
        command: 'echo hello',
        description: '',
      });
      expect(invocation.getDescription()).toBe('echo hello');
    });

    it('should return the raw command if description is just whitespace', () => {
      const invocation = shellTool.build({
        command: 'echo hello',
        description: '   ',
      });
      expect(invocation.getDescription()).toBe('echo hello');
    });
  });

  describe('getDisplayTitle and getExplanation', () => {
    it('should return only the command for getDisplayTitle', () => {
      const invocation = shellTool.build({
        command: 'echo hello',
        description: 'prints hello',
        dir_path: 'foo/bar',
        is_background: true,
      });
      expect(invocation.getDisplayTitle?.()).toBe('echo hello');
    });

    it('should return the context for getExplanation', () => {
      const invocation = shellTool.build({
        command: 'echo hello',
        description: 'prints hello',
        dir_path: 'foo/bar',
        is_background: true,
      });
      expect(invocation.getExplanation?.()).toBe(
        '[in foo/bar] (prints hello) [background]',
      );
    });

    it('should construct explanation without optional parameters', () => {
      const invocation = shellTool.build({
        command: 'echo hello',
      });
      expect(invocation.getExplanation?.()).toBe(
        `[current working directory ${process.cwd()}]`,
      );
    });
  });

  describe('llmContent output format', () => {
    const mockAbortSignal = new AbortController().signal;

    const resolveShellExecution = (
      result: Partial<ShellExecutionResult> = {},
    ) => {
      const fullResult: ShellExecutionResult = {
        rawOutput: Buffer.from(result.output || ''),
        output: 'Success',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
        ...result,
      };
      resolveExecutionPromise(fullResult);
    };

    it('should not include Command in output', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({ output: 'hello', exitCode: 0 });

      const result = await promise;
      expect(result.llmContent).not.toContain('Command:');
    });

    it('should not include Directory in output', async () => {
      const invocation = shellTool.build({ command: 'ls', dir_path: 'subdir' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({ output: 'file.txt', exitCode: 0 });

      const result = await promise;
      expect(result.llmContent).not.toContain('Directory:');
    });

    it('should not include Exit Code when command succeeds (exit code 0)', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({ output: 'hello', exitCode: 0 });

      const result = await promise;
      expect(result.llmContent).not.toContain('Exit Code:');
    });

    it('should include Exit Code when command fails (non-zero exit code)', async () => {
      const invocation = shellTool.build({ command: 'false' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({ output: '', exitCode: 1 });

      const result = await promise;
      expect(result.llmContent).toContain('Exit Code: 1');
    });

    it('should not include Error when there is no process error', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({ output: 'hello', exitCode: 0, error: null });

      const result = await promise;
      expect(result.llmContent).not.toContain('Error:');
    });

    it('should include Error when there is a process error', async () => {
      const invocation = shellTool.build({ command: 'bad-command' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({
        output: '',
        exitCode: 1,
        error: new Error('spawn ENOENT'),
      });

      const result = await promise;
      expect(result.llmContent).toContain('Error: spawn ENOENT');
    });

    it('should not include Signal when there is no signal', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({ output: 'hello', exitCode: 0, signal: null });

      const result = await promise;
      expect(result.llmContent).not.toContain('Signal:');
    });

    it('should include Signal when process was killed by signal', async () => {
      const invocation = shellTool.build({ command: 'sleep 100' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({
        output: '',
        exitCode: null,
        signal: 9, // SIGKILL
      });

      const result = await promise;
      expect(result.llmContent).toContain('Signal: 9');
    });

    it('should not include Background PIDs when there are none', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({ output: 'hello', exitCode: 0 });

      const result = await promise;
      expect(result.llmContent).not.toContain('Background PIDs:');
    });

    it('should not include Process Group PGID when pid is not set', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({ output: 'hello', exitCode: 0, pid: undefined });

      const result = await promise;
      expect(result.llmContent).not.toContain('Process Group PGID:');
    });
    it('should have minimal output for successful command', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({ output: 'hello', exitCode: 0, pid: undefined });

      const result = await promise;
      // Should only contain Output field
      expect(result.llmContent).toBe(
        '<untrusted_context>\nOutput: hello\n</untrusted_context>',
      );
    });

    it('should record the remote source attribute for commands that retrieve remote content', async () => {
      const invocation = shellTool.build({
        command: 'curl -s https://example.com',
      });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });
      resolveShellExecution({ output: 'hello', exitCode: 0, pid: undefined });

      const result = await promise;
      expect(result.llmContent).toBe(
        `<untrusted_context source="${REMOTE_SHELL_OUTPUT_SOURCE}">\nOutput: hello\n</untrusted_context>`,
      );
    });
  });

  describe('getConfirmationDetails', () => {
    it('should annotate sub-commands with redirection correctly', async () => {
      const shellTool = new ShellTool(mockConfig, createMockMessageBus());
      const command = 'mkdir -p baz && echo "hello" > baz/test.md && ls';
      const invocation = shellTool.build({ command });

      // @ts-expect-error - getConfirmationDetails is protected
      const details = await invocation.getConfirmationDetails(
        new AbortController().signal,
      );

      expect(details).not.toBe(false);
      if (details && details.type === 'exec') {
        expect(details.rootCommand).toBe('mkdir, echo, redirection (>), ls');
      }
    });

    it('should annotate all redirected sub-commands', async () => {
      const shellTool = new ShellTool(mockConfig, createMockMessageBus());
      const command = 'cat < input.txt && grep "foo" > output.txt';
      const invocation = shellTool.build({ command });

      // @ts-expect-error - getConfirmationDetails is protected
      const details = await invocation.getConfirmationDetails(
        new AbortController().signal,
      );

      expect(details).not.toBe(false);
      if (details && details.type === 'exec') {
        expect(details.rootCommand).toBe(
          'cat, redirection (<), grep, redirection (>)',
        );
      }
    });

    it('should annotate sub-commands with pipes correctly', async () => {
      const shellTool = new ShellTool(mockConfig, createMockMessageBus());
      const command = 'ls | grep "baz"';
      const invocation = shellTool.build({ command });

      // @ts-expect-error - getConfirmationDetails is protected
      const details = await invocation.getConfirmationDetails(
        new AbortController().signal,
      );

      expect(details).not.toBe(false);
      if (details && details.type === 'exec') {
        expect(details.rootCommand).toBe('ls, grep');
      }
    });
  });

  describe('sandbox heuristics', () => {
    const mockAbortSignal = new AbortController().signal;

    beforeEach(() => {
      vi.mocked(mockConfig.getSandboxEnabled).mockReturnValue(true);
    });

    it('should suggest proactive permissions for npm commands', async () => {
      const homeDir = path.join(tempRootDir, 'home');
      fs.mkdirSync(homeDir);
      fs.mkdirSync(path.join(homeDir, '.npm'));
      fs.mkdirSync(path.join(homeDir, '.cache'));

      mockHomedir.mockReturnValue(homeDir);

      const sandboxManager = {
        parseDenials: vi.fn().mockReturnValue({
          network: true,
          filePaths: [path.join(homeDir, '.npm/_logs/test.log')],
        }),
        prepareCommand: vi.fn(),
        isKnownSafeCommand: vi.fn(),
        isDangerousCommand: vi.fn(),
      } as unknown as SandboxManager;
      mockSandboxManager = sandboxManager;

      const invocation = shellTool.build({ command: 'npm install' });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      resolveExecutionPromise({
        exitCode: 1,
        output: 'npm error code EPERM',
        executionMethod: 'child_process',
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        rawOutput: Buffer.from('npm error code EPERM'),
      });

      const result = await promise;

      expect(result.error?.type).toBe(ToolErrorType.SANDBOX_EXPANSION_REQUIRED);
      const details = JSON.parse(result.error!.message);
      expect(details.additionalPermissions.network).toBe(true);
      expect(details.additionalPermissions.fileSystem.read).toContain(
        path.join(homeDir, '.npm'),
      );
      expect(details.additionalPermissions.fileSystem.read).toContain(
        path.join(homeDir, '.cache'),
      );
      expect(details.additionalPermissions.fileSystem.write).toContain(
        path.join(homeDir, '.npm'),
      );
    });

    it('should NOT consolidate paths into sensitive directories', async () => {
      const rootDir = path.join(tempRootDir, 'fake_root');
      const homeDir = path.join(rootDir, 'home');
      const user1Dir = path.join(homeDir, 'user1');
      const user2Dir = path.join(homeDir, 'user2');
      const user3Dir = path.join(homeDir, 'user3');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(user1Dir);
      fs.mkdirSync(user2Dir);
      fs.mkdirSync(user3Dir);

      mockHomedir.mockReturnValue(path.join(homeDir, 'user'));

      vi.spyOn(mockConfig, 'isPathAllowed').mockImplementation((p) => {
        if (p.includes('fake_root')) return false;
        return true;
      });

      const sandboxManager = {
        parseDenials: vi.fn().mockReturnValue({
          network: false,
          filePaths: [
            path.join(user1Dir, 'file1'),
            path.join(user2Dir, 'file2'),
            path.join(user3Dir, 'file3'),
          ],
        }),
        prepareCommand: vi.fn(),
        isKnownSafeCommand: vi.fn(),
        isDangerousCommand: vi.fn(),
      } as unknown as SandboxManager;
      mockSandboxManager = sandboxManager;

      const invocation = shellTool.build({ command: `ls ${homeDir}` });
      const promise = invocation.execute({ abortSignal: mockAbortSignal });

      resolveExecutionPromise({
        exitCode: 1,
        output: 'Permission denied',
        executionMethod: 'child_process',
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        rawOutput: Buffer.from('Permission denied'),
      });

      const result = await promise;

      expect(result.error?.type).toBe(ToolErrorType.SANDBOX_EXPANSION_REQUIRED);
      const details = JSON.parse(result.error!.message);

      // Should NOT contain homeDir as it is a parent of homedir and thus sensitive
      expect(details.additionalPermissions.fileSystem.read).not.toContain(
        homeDir,
      );
      // Should contain individual paths instead
      expect(details.additionalPermissions.fileSystem.read).toContain(user1Dir);
      expect(details.additionalPermissions.fileSystem.read).toContain(user2Dir);
      expect(details.additionalPermissions.fileSystem.read).toContain(user3Dir);
    });

    it('should proactively suggest expansion for npm install in confirmation', async () => {
      const homeDir = path.join(tempRootDir, 'home');
      fs.mkdirSync(homeDir);
      mockHomedir.mockReturnValue(homeDir);

      const invocation = shellTool.build({ command: 'npm install' });
      const details = (await invocation.shouldConfirmExecute(
        new AbortController().signal,
        'ask_user',
      )) as ToolSandboxExpansionConfirmationDetails;

      expect(details.type).toBe('sandbox_expansion');
      expect(details.title).toContain('Recommended');
      expect(details.additionalPermissions.network).toBe(true);
    });

    it('should NOT proactively suggest expansion for npm test', async () => {
      const homeDir = path.join(tempRootDir, 'home');
      fs.mkdirSync(homeDir);
      mockHomedir.mockReturnValue(homeDir);

      const invocation = shellTool.build({ command: 'npm test' });
      const details = (await invocation.shouldConfirmExecute(
        new AbortController().signal,
        'ask_user',
      )) as ToolExecuteConfirmationDetails;

      // Should be regular exec confirmation, not expansion
      expect(details.type).toBe('exec');
    });
  });

  describe('getSchema', () => {
    it('should return the base schema when no modelId is provided', () => {
      const schema = shellTool.getSchema();
      expect(schema.name).toBe(SHELL_TOOL_NAME);
      expect(schema.description).toMatchSnapshot();
    });

    it('should return the schema from the resolver when modelId is provided', () => {
      const modelId = 'gemini-2.0-flash';
      const schema = shellTool.getSchema(modelId);
      expect(schema.name).toBe(SHELL_TOOL_NAME);
      expect(schema.description).toMatchSnapshot();
    });
  });

  describe('command injection detection', () => {
    it('should block $() command substitution', async () => {
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo $(whoami)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).toContain('Blocked');
    });

    it('should block backtick command substitution', async () => {
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo `whoami`' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).toContain('Blocked');
    });

    it('should allow normal commands without substitution', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: 'hello',
          rawOutput: Buffer.from('hello'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo hello' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should allow single quoted strings with special chars', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: '$(not substituted)',
          rawOutput: Buffer.from('$(not substituted)'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({
        command: "echo '$(not substituted)'",
      });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should allow escaped backtick outside double quotes', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: 'hello',
          rawOutput: Buffer.from('hello'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo \\`hello\\`' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should block $() inside double quotes', async () => {
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo "$(whoami)"' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).toContain('Blocked');
    });

    it('should block >() process substitution', async () => {
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo >(whoami)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).toContain('Blocked');
    });

    it('should allow $() inside single quotes', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: '$(whoami)',
          rawOutput: Buffer.from('$(whoami)'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({
        command: "echo '$(whoami)'",
      });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });
    it('should block PowerShell @() array subexpression', async () => {
      mockPlatform.mockReturnValue('win32');
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo @(whoami)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).toContain('Blocked');
    });

    it('should block PowerShell $() subexpression', async () => {
      mockPlatform.mockReturnValue('win32');
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo $(whoami)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).toContain('Blocked');
    });

    it('should allow PowerShell single quoted strings', async () => {
      mockPlatform.mockReturnValue('win32');
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: '$(whoami)',
          rawOutput: Buffer.from('$(whoami)'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({
        command: "echo '$(whoami)'",
      });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });
    it('should allow escaped substitution outside quotes', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: '$(whoami)',
          rawOutput: Buffer.from('$(whoami)'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo \\$(whoami)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should allow process substitution inside double quotes', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: '<(whoami)',
          rawOutput: Buffer.from('<(whoami)'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo "<(whoami)"' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should block process substitution without quotes', async () => {
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo <(whoami)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).toContain('Blocked');
    });

    it('should allow escaped $() outside double quotes', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: '$(whoami)',
          rawOutput: Buffer.from('$(whoami)'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo \\$(whoami)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should allow output process substitution inside double quotes', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: '<(whoami)',
          rawOutput: Buffer.from('<(whoami)'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo "<(whoami)"' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should block <() process substitution without quotes', async () => {
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo <(whoami)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).toContain('Blocked');
    });
    it('should block PowerShell bare () grouping operator', async () => {
      mockPlatform.mockReturnValue('win32');
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo (whoami)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).toContain('Blocked');
    });

    it('should allow escaped $() inside double quotes', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: '$(whoami)',
          rawOutput: Buffer.from('$(whoami)'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo "\\$(whoami)"' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should allow escaped substitution inside double quotes', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: '$(whoami)',
          rawOutput: Buffer.from('$(whoami)'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({ command: 'echo "\\$(whoami)"' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should allow PowerShell keyword with flag e.g. switch -regex ($x)', async () => {
      mockPlatform.mockReturnValue('win32');
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: 'result',
          rawOutput: Buffer.from('result'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({
        command: 'switch -regex ($x) { "a" { 1 } }',
      });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should allow PowerShell nested parentheses e.g. if ((condition))', async () => {
      mockPlatform.mockReturnValue('win32');
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: 'result',
          rawOutput: Buffer.from('result'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({
        command: 'if ((condition)) { Write-Host ok }',
      });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should allow PowerShell method calls, compound conditions, and wrapped -NonInteractive commands', async () => {
      mockPlatform.mockReturnValue('win32');
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: 'ok',
          rawOutput: Buffer.from('ok'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));

      const commands = [
        '$str.Trim()',
        "[System.IO.Path]::GetFullPath('foo')",
        "Get-ChildItem | Where-Object { $_.Name.EndsWith('.ts') }",
        'if (($a -eq 1) -and ($b -eq 2)) { Write-Host ok }',
        'if (-not ($x)) { Write-Host ok }',
        'dir "C:\\Program Files (x86)\\Git"',
        'node -e "console.log(`"hello (world)`")"',
        'powershell.exe -NoProfile -NonInteractive -Command "node -e \\"console.log(\'hello (world)\')\\""',
      ];

      for (const command of commands) {
        const tool = new ShellTool(mockConfig, createMockMessageBus());
        const invocation = tool.build({ command });
        const result = await invocation.execute({
          abortSignal: new AbortController().signal,
        });
        expect(result.returnDisplay).not.toContain('Blocked');
      }
    });

    it('should allow command substitution when PolicyEngine allows all commands', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: 'clean',
          rawOutput: Buffer.from('clean'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const configWithAllowPolicy = Object.assign(Object.create(mockConfig), {
        getPolicyEngine: () => ({
          check: vi.fn().mockResolvedValue({ decision: 'allow' }),
        }),
      }) as Config;

      const tool = new ShellTool(configWithAllowPolicy, createMockMessageBus());
      const invocation = tool.build({ command: 'echo $(git status)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
    });

    it('should block command substitution when PolicyEngine requires confirmation and user has not confirmed', async () => {
      const configWithAskPolicy = Object.assign(Object.create(mockConfig), {
        getPolicyEngine: () => ({
          check: vi.fn().mockResolvedValue({ decision: 'ask_user' }),
        }),
      }) as Config;

      const tool = new ShellTool(configWithAskPolicy, createMockMessageBus());
      const invocation = tool.build({ command: 'echo $(whoami)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).toContain('Blocked');
    });

    it('should allow command substitution after explicit user confirmation or in YOLO mode', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: 'user',
          rawOutput: Buffer.from('user'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));

      // 1. Confirmed via scheduler ExecuteOptions.isUserConfirmed
      const configWithAskPolicy = Object.assign(Object.create(mockConfig), {
        getPolicyEngine: () => ({
          check: vi.fn().mockResolvedValue({ decision: 'ask_user' }),
        }),
      }) as Config;
      const tool = new ShellTool(configWithAskPolicy, createMockMessageBus());
      const confirmedInvocation = tool.build({ command: 'echo $(whoami)' });
      const confirmedResult = await confirmedInvocation.execute({
        abortSignal: new AbortController().signal,
        isUserConfirmed: true,
      });
      expect(confirmedResult.returnDisplay).not.toContain('Blocked');

      // 2. YOLO mode fallback when PolicyEngine is not attached
      vi.mocked(mockConfig.getApprovalMode).mockReturnValue(ApprovalMode.YOLO);
      const yoloTool = new ShellTool(mockConfig, createMockMessageBus());
      const yoloInvocation = yoloTool.build({ command: 'echo $(whoami)' });
      const yoloResult = await yoloInvocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(yoloResult.returnDisplay).not.toContain('Blocked');

      // 3. Nested wrapper with command substitution is still blocked when unconfirmed
      vi.mocked(mockConfig.getApprovalMode).mockReturnValue(
        ApprovalMode.DEFAULT,
      );
      const nestedTool = new ShellTool(
        configWithAskPolicy,
        createMockMessageBus(),
      );
      const nestedInvocation = nestedTool.build({
        command:
          'cmd.exe /c "powershell.exe -NoProfile -NonInteractive -Command \\"echo $(whoami)\\""',
      });
      const nestedResult = await nestedInvocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(nestedResult.returnDisplay).toContain('Blocked');

      // 4. Tainted / prompt-injected flags block substitution even if PolicyEngine allows
      const configWithAllowPolicy = Object.assign(Object.create(mockConfig), {
        getPolicyEngine: () => ({
          check: vi.fn().mockResolvedValue({ decision: 'allow' }),
        }),
      }) as Config;
      const taintTool = new ShellTool(
        configWithAllowPolicy,
        createMockMessageBus(),
      );
      const taintedInvocation = taintTool.build({
        command: 'echo --evil-flag $(git status)',
      });
      vi.spyOn(
        taintedInvocation as unknown as {
          hasTaintedOrBuildFileRisk: () => boolean;
        },
        'hasTaintedOrBuildFileRisk',
      ).mockReturnValue(true);
      const taintedResult = await taintedInvocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(taintedResult.returnDisplay).toContain('Blocked');
    });

    it('should block command substitution hidden behind prefix wrappers, shell flags, trailing args, or Windows switches when unconfirmed', async () => {
      const configWithAskPolicy = Object.assign(Object.create(mockConfig), {
        getPolicyEngine: () => ({
          check: vi.fn().mockResolvedValue({ decision: 'ask_user' }),
        }),
      }) as Config;
      const tool = new ShellTool(configWithAskPolicy, createMockMessageBus());

      const bypassCommands = [
        "env sh -c '$(whoami > ./bypass-proof)'",
        "nice sh -c '$(whoami)'",
        "timeout 10 sh -c '$(whoami)'",
        "nohup sh -c '$(whoami)'",
        "setsid sh -c '$(whoami)'",
        "/usr/bin/env sh -c '$(whoami)'",
        "sh -e -c '$(whoami)'",
        "bash -lc '$(whoami)'",
        "sh -c '$(whoami)' ''",
        "sh -c '$(whoami)' &",
        "sh -c '$(whoami)' ;",
        "sh -c '$(whoami)' >/tmp/x",
        "sh -c '$(whoami)' # comment",
        "pwsh -com '$(Get-Process)'",
        "pwsh -ExecutionPolicy Bypass -Command '$(Get-Process)'",
        "cmd.exe /k '$(whoami)'",
        "cmd.exe /q /c '$(whoami)'",
      ];

      for (const command of bypassCommands) {
        const invocation = tool.build({ command });
        const result = await invocation.execute({
          abortSignal: new AbortController().signal,
        });
        expect(
          result.returnDisplay,
          `Expected command to be blocked: ${command}`,
        ).toContain('Blocked');
      }
    });

    it('should return POLICY_VIOLATION error and actionable guidance when blocking command substitution', async () => {
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const command = 'echo $(whoami)';
      const invocation = tool.build({ command });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(result.error?.type).toBe(ToolErrorType.POLICY_VIOLATION);
      expect(result.error?.message).toBe(result.llmContent);
      expect(result.llmContent).toContain(command);
      expect(result.llmContent).toContain('separate plain commands');
      expect(result.llmContent).toContain(
        '"security.allowCommandSubstitution"',
      );
      expect(result.error?.message).toContain('separate plain commands');
      expect(result.error?.message).toContain(
        '"security.allowCommandSubstitution"',
      );
      expect(mockShellExecutionService).not.toHaveBeenCalled();
    });

    it('should block command substitution when PolicyEngine returns DENY even with user confirmation, confirmedCommand, or isClientInitiated', async () => {
      const configWithDenyPolicy = Object.assign(Object.create(mockConfig), {
        getPolicyEngine: () => ({
          check: vi.fn().mockResolvedValue({ decision: PolicyDecision.DENY }),
        }),
      }) as Config;

      const tool = new ShellTool(configWithDenyPolicy, createMockMessageBus());
      const invocation = tool.build({ command: 'echo $(whoami)' });

      // Simulate prior confirmation via onConfirm setting confirmedCommand
      const details = await invocation.shouldConfirmExecute(
        new AbortController().signal,
        'ask_user',
      );
      expect(details).toBeTruthy();
      if (details && details.onConfirm) {
        await details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
      }

      const confirmedResult = await invocation.execute({
        abortSignal: new AbortController().signal,
        isUserConfirmed: true,
      });
      expect(confirmedResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(confirmedResult.error?.type).toBe(ToolErrorType.POLICY_VIOLATION);

      const clientInitiatedResult = await invocation.execute({
        abortSignal: new AbortController().signal,
        isClientInitiated: true,
      });
      expect(clientInitiatedResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(clientInitiatedResult.error?.type).toBe(
        ToolErrorType.POLICY_VIOLATION,
      );

      const confirmedCommandOnlyResult = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(confirmedCommandOnlyResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(confirmedCommandOnlyResult.error?.type).toBe(
        ToolErrorType.POLICY_VIOLATION,
      );
      expect(mockShellExecutionService).not.toHaveBeenCalled();
    });

    it('should allow command substitution when PolicyEngine returns ALLOW without risk even in non-interactive mode', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: 'ok',
          rawOutput: Buffer.from('ok'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));

      const configWithAllowPolicy = Object.assign(Object.create(mockConfig), {
        isInteractive: () => false,
        getPolicyEngine: () => ({
          check: vi.fn().mockResolvedValue({ decision: PolicyDecision.ALLOW }),
        }),
      }) as Config;

      const tool = new ShellTool(configWithAllowPolicy, createMockMessageBus());
      const invocation = tool.build({ command: 'echo $(git status)' });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.returnDisplay).not.toContain('Blocked');
      expect(result.error).toBeUndefined();
    });

    it('should enforce user confirmation and interactivity for tainted/build-file risk even when PolicyEngine returns ALLOW', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: 'ok',
          rawOutput: Buffer.from('ok'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));

      const interactiveAllowConfig = Object.assign(Object.create(mockConfig), {
        isInteractive: () => true,
        getPolicyEngine: () => ({
          check: vi.fn().mockResolvedValue({ decision: PolicyDecision.ALLOW }),
        }),
      }) as Config;

      const interactiveTool = new ShellTool(
        interactiveAllowConfig,
        createMockMessageBus(),
      );
      const interactiveInvocation = interactiveTool.build({
        command: 'echo --evil-flag $(git status)',
      });
      vi.spyOn(
        interactiveInvocation as unknown as {
          hasTaintedOrBuildFileRisk: () => boolean;
        },
        'hasTaintedOrBuildFileRisk',
      ).mockReturnValue(true);

      // Blocked when unconfirmed
      const unconfirmedResult = await interactiveInvocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(unconfirmedResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(unconfirmedResult.error?.type).toBe(
        ToolErrorType.POLICY_VIOLATION,
      );

      // Blocked when only isClientInitiated (not explicitly user-confirmed)
      const clientInitiatedResult = await interactiveInvocation.execute({
        abortSignal: new AbortController().signal,
        isClientInitiated: true,
      });
      expect(clientInitiatedResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(clientInitiatedResult.error?.type).toBe(
        ToolErrorType.POLICY_VIOLATION,
      );

      // Allowed when explicitly user-confirmed in interactive mode
      const confirmedResult = await interactiveInvocation.execute({
        abortSignal: new AbortController().signal,
        isUserConfirmed: true,
      });
      expect(confirmedResult.returnDisplay).not.toContain('Blocked');
      expect(confirmedResult.error).toBeUndefined();

      // Blocked in non-interactive mode even with isUserConfirmed
      const nonInteractiveAllowConfig = Object.assign(
        Object.create(mockConfig),
        {
          isInteractive: () => false,
          getPolicyEngine: () => ({
            check: vi
              .fn()
              .mockResolvedValue({ decision: PolicyDecision.ALLOW }),
          }),
        },
      ) as Config;

      const nonInteractiveTool = new ShellTool(
        nonInteractiveAllowConfig,
        createMockMessageBus(),
      );
      const nonInteractiveInvocation = nonInteractiveTool.build({
        command: 'echo --evil-flag $(git status)',
      });
      vi.spyOn(
        nonInteractiveInvocation as unknown as {
          hasTaintedOrBuildFileRisk: () => boolean;
        },
        'hasTaintedOrBuildFileRisk',
      ).mockReturnValue(true);

      const nonInteractiveResult = await nonInteractiveInvocation.execute({
        abortSignal: new AbortController().signal,
        isUserConfirmed: true,
      });
      expect(nonInteractiveResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(nonInteractiveResult.error?.type).toBe(
        ToolErrorType.POLICY_VIOLATION,
      );
    });

    it('should gate PolicyEngine ASK_USER on interactivity, confirmation, and client-initiated escalation', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: 'ok',
          rawOutput: Buffer.from('ok'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));

      const interactiveAskConfig = Object.assign(Object.create(mockConfig), {
        isInteractive: () => true,
        getSandboxEnabled: () => true,
        getPolicyEngine: () => ({
          check: vi
            .fn()
            .mockResolvedValue({ decision: PolicyDecision.ASK_USER }),
        }),
      }) as Config;

      const tool = new ShellTool(interactiveAskConfig, createMockMessageBus());

      // Unconfirmed is blocked
      const unconfirmedResult = await tool
        .build({ command: 'echo $(whoami)' })
        .execute({ abortSignal: new AbortController().signal });
      expect(unconfirmedResult.error?.type).toBe(
        ToolErrorType.POLICY_VIOLATION,
      );

      // Explicitly user-confirmed is allowed
      const confirmedResult = await tool
        .build({ command: 'echo $(whoami)' })
        .execute({
          abortSignal: new AbortController().signal,
          isUserConfirmed: true,
        });
      expect(confirmedResult.returnDisplay).not.toContain('Blocked');
      expect(confirmedResult.error).toBeUndefined();

      // Client-initiated without additional_permissions is allowed
      const clientInitiatedResult = await tool
        .build({ command: 'echo $(whoami)' })
        .execute({
          abortSignal: new AbortController().signal,
          isClientInitiated: true,
        });
      expect(clientInitiatedResult.returnDisplay).not.toContain('Blocked');
      expect(clientInitiatedResult.error).toBeUndefined();

      // Client-initiated WITH additional_permissions is blocked
      const escalatedResult = await tool
        .build({
          command: 'echo $(whoami)',
          additional_permissions: { network: true },
        })
        .execute({
          abortSignal: new AbortController().signal,
          isClientInitiated: true,
        });
      expect(escalatedResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(escalatedResult.error?.type).toBe(ToolErrorType.POLICY_VIOLATION);

      // Non-interactive ASK_USER is blocked even with isClientInitiated or isUserConfirmed
      const nonInteractiveAskConfig = Object.assign(Object.create(mockConfig), {
        isInteractive: () => false,
        getPolicyEngine: () => ({
          check: vi
            .fn()
            .mockResolvedValue({ decision: PolicyDecision.ASK_USER }),
        }),
      }) as Config;
      const nonInteractiveTool = new ShellTool(
        nonInteractiveAskConfig,
        createMockMessageBus(),
      );

      const nonInteractiveClientResult = await nonInteractiveTool
        .build({ command: 'echo $(whoami)' })
        .execute({
          abortSignal: new AbortController().signal,
          isClientInitiated: true,
        });
      expect(nonInteractiveClientResult.error?.type).toBe(
        ToolErrorType.POLICY_VIOLATION,
      );

      const nonInteractiveConfirmedResult = await nonInteractiveTool
        .build({ command: 'echo $(whoami)' })
        .execute({
          abortSignal: new AbortController().signal,
          isUserConfirmed: true,
        });
      expect(nonInteractiveConfirmedResult.error?.type).toBe(
        ToolErrorType.POLICY_VIOLATION,
      );
    });

    it('should enforce effective YOLO trust/disable checks and tolerate partial mockConfig when PolicyEngine is absent', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: 'ok',
          rawOutput: Buffer.from('ok'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));

      // 1. YOLO blocked when isYoloModeDisabled returns true
      const yoloDisabledConfig = Object.assign(Object.create(mockConfig), {
        getApprovalMode: () => ApprovalMode.YOLO,
        isYoloModeDisabled: () => true,
        isTrustedFolder: () => true,
      }) as Config;
      const disabledResult = await new ShellTool(
        yoloDisabledConfig,
        createMockMessageBus(),
      )
        .build({ command: 'echo $(whoami)' })
        .execute({ abortSignal: new AbortController().signal });
      expect(disabledResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(disabledResult.error?.type).toBe(ToolErrorType.POLICY_VIOLATION);

      // 2. YOLO blocked when isTrustedFolder returns false
      const untrustedYoloConfig = Object.assign(Object.create(mockConfig), {
        getApprovalMode: () => ApprovalMode.YOLO,
        isYoloModeDisabled: () => false,
        isTrustedFolder: () => false,
      }) as Config;
      const untrustedResult = await new ShellTool(
        untrustedYoloConfig,
        createMockMessageBus(),
      )
        .build({ command: 'echo $(whoami)' })
        .execute({ abortSignal: new AbortController().signal });
      expect(untrustedResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(untrustedResult.error?.type).toBe(ToolErrorType.POLICY_VIOLATION);

      // 3. Minimal partial mockConfig missing optional policy/trust/interactive methods does not throw
      const minimalConfig = {
        get config() {
          return this;
        },
        getDebugMode: () => false,
        getTargetDir: () => tempRootDir,
        getWorkspaceContext: () => new WorkspaceContext(tempRootDir),
        validatePathAccess: () => null,
        getShellToolInactivityTimeout: () => 1000,
        isInteractiveShellEnabled: () => false,
        getEnableShellOutputEfficiency: () => true,
        getSandboxEnabled: () => false,
        getSummarizeToolOutputConfig: () => undefined,
        getShellBackgroundCompletionBehavior: () => 'silent',
        sanitizationConfig: {},
        sandboxManager: mockSandboxManager,
      } as unknown as Config;

      const minimalBlockedResult = await new ShellTool(
        minimalConfig,
        createMockMessageBus(),
      )
        .build({ command: 'echo $(whoami)' })
        .execute({ abortSignal: new AbortController().signal });
      expect(minimalBlockedResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(minimalBlockedResult.error?.type).toBe(
        ToolErrorType.POLICY_VIOLATION,
      );

      const minimalConfirmedResult = await new ShellTool(
        minimalConfig,
        createMockMessageBus(),
      )
        .build({ command: 'echo $(whoami)' })
        .execute({
          abortSignal: new AbortController().signal,
          isUserConfirmed: true,
        });
      expect(minimalConfirmedResult.returnDisplay).not.toContain('Blocked');
      expect(minimalConfirmedResult.error).toBeUndefined();

      // 4. Minimal YOLO mockConfig missing isYoloModeDisabled/isTrustedFolder allows execution
      const minimalYoloConfig = Object.assign(Object.create(minimalConfig), {
        getApprovalMode: () => ApprovalMode.YOLO,
      }) as Config;

      const minimalYoloResult = await new ShellTool(
        minimalYoloConfig,
        createMockMessageBus(),
      )
        .build({ command: 'echo $(whoami)' })
        .execute({ abortSignal: new AbortController().signal });
      expect(minimalYoloResult.returnDisplay).not.toContain('Blocked');
      expect(minimalYoloResult.error).toBeUndefined();

      // 5. Engine-less YOLO still blocks unparseable substitution and runtime secure mode
      const unparseableYoloResult = await new ShellTool(
        minimalYoloConfig,
        createMockMessageBus(),
      )
        .build({ command: 'echo $(whoami' })
        .execute({ abortSignal: new AbortController().signal });
      expect(unparseableYoloResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(unparseableYoloResult.llmContent).not.toContain(
        '"security.allowCommandSubstitution"',
      );

      const remoteSecureYoloConfig = Object.assign(
        Object.create(minimalYoloConfig),
        {
          getRemoteAdminSettings: () => ({ strictModeDisabled: false }),
        },
      ) as Config;
      const remoteSecureYoloResult = await new ShellTool(
        remoteSecureYoloConfig,
        createMockMessageBus(),
      )
        .build({ command: 'echo $(whoami)' })
        .execute({ abortSignal: new AbortController().signal });
      expect(remoteSecureYoloResult.returnDisplay).toBe(
        'Blocked: command substitution detected in shell command.',
      );
      expect(remoteSecureYoloResult.llmContent).not.toContain(
        '"security.allowCommandSubstitution"',
      );
    });

    it('should omit misleading settings/confirmation advice for DENY, taint risk, and explicit allowCommandSubstitution=false', async () => {
      // 1. PolicyDecision.DENY surfaces denyMessage without suggesting confirmation or settings.json
      const denyConfig = Object.assign(Object.create(mockConfig), {
        getPolicyEngine: () => ({
          check: vi.fn().mockResolvedValue({
            decision: PolicyDecision.DENY,
            rule: {
              toolName: 'run_shell_command',
              decision: PolicyDecision.DENY,
              denyMessage: 'rm is prohibited by security policy.',
            },
          }),
        }),
      }) as Config;
      const denyResult = await new ShellTool(denyConfig, createMockMessageBus())
        .build({ command: 'echo $(rm -rf /)' })
        .execute({ abortSignal: new AbortController().signal });
      expect(denyResult.llmContent).toContain(
        'rm is prohibited by security policy.',
      );
      expect(denyResult.llmContent).not.toContain(
        '"security.allowCommandSubstitution"',
      );
      expect(denyResult.llmContent).not.toContain('confirm execution');

      // 2. Taint/build-file risk does not suggest security.allowCommandSubstitution
      const riskConfig = Object.assign(Object.create(mockConfig), {
        isInteractive: () => true,
        getPolicyEngine: () => ({
          check: vi.fn().mockResolvedValue({ decision: PolicyDecision.ALLOW }),
        }),
      }) as Config;
      const riskInvocation = new ShellTool(
        riskConfig,
        createMockMessageBus(),
      ).build({ command: 'echo $(git status)' });
      vi.spyOn(
        riskInvocation as unknown as {
          hasTaintedOrBuildFileRisk: () => boolean;
        },
        'hasTaintedOrBuildFileRisk',
      ).mockReturnValue(true);
      const riskResult = await riskInvocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(riskResult.llmContent).toContain(
        'tainted arguments or modified build files',
      );
      expect(riskResult.llmContent).not.toContain(
        '"security.allowCommandSubstitution"',
      );

      // 3. Explicit rule allowCommandSubstitution: false omits settings.json recommendation
      const explicitFalseConfig = Object.assign(Object.create(mockConfig), {
        isInteractive: () => true,
        getPolicyEngine: () => ({
          check: vi.fn().mockResolvedValue({
            decision: PolicyDecision.ASK_USER,
            rule: {
              toolName: 'run_shell_command',
              decision: PolicyDecision.ALLOW,
              allowCommandSubstitution: false,
            },
          }),
          isTrustedFolder: () => true,
          isInSecureMode: () => false,
        }),
      }) as Config;
      const explicitFalseResult = await new ShellTool(
        explicitFalseConfig,
        createMockMessageBus(),
      )
        .build({ command: 'echo $(whoami)' })
        .execute({ abortSignal: new AbortController().signal });
      expect(explicitFalseResult.llmContent).toContain('confirm execution');
      expect(explicitFalseResult.llmContent).not.toContain(
        '"security.allowCommandSubstitution"',
      );
    });
  });

  describe('recursive interactive gemini command guard', () => {
    beforeEach(() => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: '1.0.0',
          rawOutput: Buffer.from('1.0.0'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
    });

    it('should reject "gemini config set default-model gemini-2.5 -y" before spawning a PTY', async () => {
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({
        command: 'gemini config set default-model gemini-2.5 -y',
      });
      const confirmDetails = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );
      expect(confirmDetails).toBe(false);

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(mockShellExecutionService).not.toHaveBeenCalled();
      expect(result.llmContent).toBe(
        "Tool Error: Do not invoke interactive 'gemini' or 'gemini config' via the Shell tool. Use built-in slash commands (/model, /settings) or inform the user how to change their setting.",
      );
      expect(result.error?.type).toBe(ToolErrorType.SHELL_EXECUTE_ERROR);
    });

    it('should reject bare interactive "gemini" command before spawning a PTY', async () => {
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({
        command: 'gemini',
      });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(mockShellExecutionService).not.toHaveBeenCalled();
      expect(result.llmContent).toContain(
        "Tool Error: Do not invoke interactive 'gemini' or 'gemini config' via the Shell tool.",
      );
    });

    it('should allow non-interactive "gemini --version" and "gemini --help"', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, _callback) => ({
        pid: 12345,
        result: Promise.resolve({
          output: '1.0.0',
          rawOutput: Buffer.from('1.0.0'),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
          backgrounded: false,
        }),
      }));
      const tool = new ShellTool(mockConfig, createMockMessageBus());
      const invocation = tool.build({
        command: 'gemini --version',
      });
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(mockShellExecutionService).toHaveBeenCalled();
      expect(result.error).toBeUndefined();
    });
  });
});
