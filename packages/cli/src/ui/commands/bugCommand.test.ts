/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import open from 'open';
import path from 'node:path';
import { bugCommand } from './bugCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import {
  AgentTerminateMode,
  CoreToolCallStatus,
  debugLogger,
  getVersion,
  collectSubagentBugReportContext,
  writeSubagentBugReportFile,
  type BugReportSubagentArtifact,
  type Config,
} from '@google/gemini-cli-core';
import { GIT_COMMIT_INFO } from '../../generated/git-commit.js';
import { formatBytes } from '../utils/formatters.js';
import { MessageType } from '../types.js';
import { captureHeapSnapshot } from '../utils/memorySnapshot.js';

const { memoryUsageMock } = vi.hoisted(() => ({
  memoryUsageMock: vi.fn(() => ({
    rss: 0,
    heapTotal: 0,
    heapUsed: 0,
    external: 0,
    arrayBuffers: 0,
  })),
}));

// Mock dependencies
vi.mock('open');
vi.mock('../utils/formatters.js');
vi.mock('../utils/memorySnapshot.js', () => ({
  captureHeapSnapshot: vi.fn(),
  MEMORY_SNAPSHOT_AUTO_THRESHOLD_BYTES: 2 * 1024 * 1024 * 1024,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: vi.fn().mockResolvedValue({ size: 4096 }),
  };
});
vi.mock('../utils/historyExportUtils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/historyExportUtils.js')>();
  return {
    ...actual,
    exportHistoryToFile: vi.fn(),
  };
});
import { exportHistoryToFile } from '../utils/historyExportUtils.js';

vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    IdeClient: {
      getInstance: () => ({
        getDetectedIdeDisplayName: vi.fn().mockReturnValue('VSCode'),
      }),
    },
    sessionId: 'test-session-id',
    getVersion: vi.fn(),
    INITIAL_HISTORY_LENGTH: 1,
    collectSubagentBugReportContext: vi.fn().mockResolvedValue(null),
    writeSubagentBugReportFile: vi.fn().mockResolvedValue(undefined),
    debugLogger: {
      error: vi.fn(),
      log: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
    },
  };
});
vi.mock('node:process', () => ({
  default: {
    platform: 'test-platform',
    version: 'v20.0.0',
    // Keep other necessary process properties if needed by other parts of the code
    env: process.env,
    memoryUsage: memoryUsageMock,
  },
}));

vi.mock('../utils/terminalCapabilityManager.js', () => ({
  terminalCapabilityManager: {
    getTerminalName: vi.fn().mockReturnValue('Test Terminal'),
    getTerminalBackgroundColor: vi.fn().mockReturnValue('#000000'),
    isKittyProtocolEnabled: vi.fn().mockReturnValue(true),
  },
}));

describe('bugCommand', () => {
  beforeEach(() => {
    vi.mocked(getVersion).mockResolvedValue('0.1.0');
    vi.mocked(collectSubagentBugReportContext).mockResolvedValue(null);
    vi.mocked(writeSubagentBugReportFile).mockResolvedValue(undefined);
    vi.mocked(formatBytes).mockReturnValue('100 MB');
    memoryUsageMock.mockReturnValue({
      rss: 0,
      heapTotal: 0,
      heapUsed: 0,
      external: 0,
      arrayBuffers: 0,
    });
    vi.stubEnv('SANDBOX', 'gemini-test');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T00:00:00Z'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('should generate the default GitHub issue URL', async () => {
    const mockContext = createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getModel: () => 'gemini-pro',
            getBugCommand: () => undefined,
            getIdeMode: () => true,
            getContentGeneratorConfig: () => ({ authType: 'oauth-personal' }),
            getSessionId: vi.fn().mockReturnValue('test-session-id'),
          } as unknown as Config,
          geminiClient: {
            getChat: () => ({
              getHistory: () => [],
            }),
          },
        },
      },
    });

    if (!bugCommand.action) throw new Error('Action is not defined');
    await bugCommand.action(mockContext, 'A test bug');

    const expectedInfo = `
* **CLI Version:** 0.1.0
* **Git Commit:** ${GIT_COMMIT_INFO}
* **Session ID:** test-session-id
* **Operating System:** test-platform v20.0.0
* **Sandbox Environment:** test
* **Model Version:** gemini-pro
* **Auth Type:** oauth-personal
* **Memory Usage:** 100 MB
* **Terminal Name:** Test Terminal
* **Terminal Background:** #000000
* **Kitty Keyboard Protocol:** Supported
* **IDE Client:** VSCode
`;
    const expectedUrl = `https://github.com/google-gemini/gemini-cli/issues/new?template=bug_report.yml&title=A%20test%20bug&info=${encodeURIComponent(expectedInfo)}&problem=A%20test%20bug`;

    expect(open).toHaveBeenCalledWith(expectedUrl);
  });

  it('should export chat history if available', async () => {
    const history = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'hi' }] },
    ];
    const mockContext = createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getModel: () => 'gemini-pro',
            getBugCommand: () => undefined,
            getIdeMode: () => true,
            getContentGeneratorConfig: () => ({ authType: 'vertex-ai' }),
            storage: {
              getProjectTempDir: () => '/tmp/gemini',
            },
            getSessionId: vi.fn().mockReturnValue('test-session-id'),
          } as unknown as Config,
          geminiClient: {
            getChat: () => ({
              getHistory: () => history,
            }),
          },
        },
      },
    });

    if (!bugCommand.action) throw new Error('Action is not defined');
    await bugCommand.action(mockContext, 'Bug with history');

    const expectedPath = path.join(
      '/tmp/gemini',
      'bug-report-history-1704067200000.json',
    );
    expect(exportHistoryToFile).toHaveBeenCalledWith({
      history,
      filePath: expectedPath,
    });

    const addItemCall = vi.mocked(mockContext.ui.addItem).mock.calls[0];
    const messageText = addItemCall[0].text;
    expect(messageText).toContain(expectedPath);
    expect(messageText).toContain('📄 **Chat History Exported**');
    expect(messageText).toContain('Privacy Disclaimer:');
    expect(messageText).not.toContain('additional-context=');
    expect(messageText).toContain('problem=');
    const reminder =
      '\n\n[ACTION REQUIRED] 📎 PLEASE ATTACH THE EXPORTED CHAT HISTORY JSON FILE TO THIS ISSUE IF YOU FEEL COMFORTABLE SHARING IT.';
    expect(messageText).toContain(encodeURIComponent(reminder));
  });

  it('should use a custom URL template from config if provided', async () => {
    const customTemplate =
      'https://internal.bug-tracker.com/new?desc={title}&details={info}';
    const mockContext = createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getModel: () => 'gemini-pro',
            getBugCommand: () => ({ urlTemplate: customTemplate }),
            getIdeMode: () => true,
            getContentGeneratorConfig: () => ({ authType: 'vertex-ai' }),
            getSessionId: vi.fn().mockReturnValue('test-session-id'),
          } as unknown as Config,
          geminiClient: {
            getChat: () => ({
              getHistory: () => [],
            }),
          },
        },
      },
    });

    if (!bugCommand.action) throw new Error('Action is not defined');
    await bugCommand.action(mockContext, 'A custom bug');

    const expectedInfo = `
* **CLI Version:** 0.1.0
* **Git Commit:** ${GIT_COMMIT_INFO}
* **Session ID:** test-session-id
* **Operating System:** test-platform v20.0.0
* **Sandbox Environment:** test
* **Model Version:** gemini-pro
* **Auth Type:** vertex-ai
* **Memory Usage:** 100 MB
* **Terminal Name:** Test Terminal
* **Terminal Background:** #000000
* **Kitty Keyboard Protocol:** Supported
* **IDE Client:** VSCode
`;
    const expectedUrl = customTemplate
      .replace('{title}', encodeURIComponent('A custom bug'))
      .replace('{info}', encodeURIComponent(expectedInfo));

    expect(open).toHaveBeenCalledWith(expectedUrl);
  });

  const buildHighMemoryContext = (tempDir: string | undefined) =>
    createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getModel: () => 'gemini-pro',
            getBugCommand: () => undefined,
            getIdeMode: () => false,
            getContentGeneratorConfig: () => ({ authType: 'oauth-personal' }),
            storage: tempDir ? { getProjectTempDir: () => tempDir } : undefined,
            getSessionId: vi.fn().mockReturnValue('test-session-id'),
          } as unknown as Config,
          geminiClient: { getChat: () => ({ getHistory: () => [] }) },
        },
      },
    });

  it('captures a heap snapshot AFTER opening the bug URL when RSS exceeds 2 GB', async () => {
    memoryUsageMock.mockReturnValue({
      rss: 3 * 1024 * 1024 * 1024,
      heapTotal: 0,
      heapUsed: 0,
      external: 0,
      arrayBuffers: 0,
    });
    vi.mocked(captureHeapSnapshot).mockResolvedValueOnce(undefined);

    const tempDir = path.join('/tmp', 'gemini-test');
    const context = buildHighMemoryContext(tempDir);

    if (!bugCommand.action) throw new Error('Action is not defined');
    await bugCommand.action(context, 'A memory bug');

    const now = new Date('2024-01-01T00:00:00Z').getTime();
    const expectedSnapshotPath = path.join(
      tempDir,
      `bug-memory-${now}.heapsnapshot`,
    );
    expect(captureHeapSnapshot).toHaveBeenCalledWith(expectedSnapshotPath);

    const addItem = vi.mocked(context.ui.addItem);
    const callOrder = addItem.mock.invocationCallOrder;
    const openOrder = vi.mocked(open).mock.invocationCallOrder[0];
    // The URL message must precede the "capturing" message so the user sees
    // the URL before the 20+ second snapshot starts.
    expect(callOrder[0]).toBeLessThan(openOrder);
    expect(callOrder[1]).toBeGreaterThan(openOrder);
    expect(addItem.mock.calls[1][0].text).toContain('High memory usage');
    expect(addItem.mock.calls[2][0].text).toContain('Heap snapshot saved');
    expect(addItem.mock.calls[2][0].text).toContain(expectedSnapshotPath);
    expect(addItem.mock.calls[2][0].type).toBe(MessageType.INFO);
  });

  it('skips auto-capture when RSS is below the 2 GB threshold', async () => {
    memoryUsageMock.mockReturnValue({
      rss: 1 * 1024 * 1024 * 1024,
      heapTotal: 0,
      heapUsed: 0,
      external: 0,
      arrayBuffers: 0,
    });
    const context = buildHighMemoryContext('/tmp/gemini-test');

    if (!bugCommand.action) throw new Error('Action is not defined');
    await bugCommand.action(context, 'A light bug');

    expect(captureHeapSnapshot).not.toHaveBeenCalled();
  });

  it('reports an error if the auto-capture fails but does not throw', async () => {
    memoryUsageMock.mockReturnValue({
      rss: 3 * 1024 * 1024 * 1024,
      heapTotal: 0,
      heapUsed: 0,
      external: 0,
      arrayBuffers: 0,
    });
    vi.mocked(captureHeapSnapshot).mockRejectedValueOnce(
      new Error('inspector failure'),
    );
    const context = buildHighMemoryContext('/tmp/gemini-test');

    if (!bugCommand.action) throw new Error('Action is not defined');
    await expect(
      bugCommand.action(context, 'A memory bug'),
    ).resolves.toBeUndefined();

    const addItem = vi.mocked(context.ui.addItem).mock.calls;
    const lastCall = addItem[addItem.length - 1][0];
    expect(lastCall.type).toBe(MessageType.ERROR);
    expect(lastCall.text).toContain('inspector failure');
  });

  it('wraps Windows file paths containing \\.gemini in backticks to prevent Markdown backslash escaping', async () => {
    memoryUsageMock.mockReturnValue({
      rss: 3 * 1024 * 1024 * 1024,
      heapTotal: 0,
      heapUsed: 0,
      external: 0,
      arrayBuffers: 0,
    });
    vi.mocked(captureHeapSnapshot).mockResolvedValueOnce(undefined);
    vi.mocked(exportHistoryToFile).mockResolvedValueOnce(undefined);

    const windowsTempDir = 'C:\\Users\\ASUS\\.gemini\\tmp\\aicode';
    const mockContext = createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getModel: () => 'gemini-pro',
            getBugCommand: () => undefined,
            getIdeMode: () => false,
            getContentGeneratorConfig: () => ({ authType: 'oauth-personal' }),
            storage: { getProjectTempDir: () => windowsTempDir },
            getSessionId: vi.fn().mockReturnValue('test-session-id'),
          } as unknown as Config,
          geminiClient: {
            getChat: () => ({
              getHistory: () => [
                { role: 'user', parts: [{ text: 'hello' }] },
                { role: 'model', parts: [{ text: 'hi' }] },
              ],
            }),
          },
        },
      },
    });

    if (!bugCommand.action) throw new Error('Action is not defined');
    await bugCommand.action(mockContext, 'Windows path bug');

    const now = new Date('2024-01-01T00:00:00Z').getTime();
    const expectedHistoryPath = path.join(
      windowsTempDir,
      `bug-report-history-${now}.json`,
    );
    const expectedSnapshotPath = path.join(
      windowsTempDir,
      `bug-memory-${now}.heapsnapshot`,
    );

    const addItemCalls = vi.mocked(mockContext.ui.addItem).mock.calls;
    expect(addItemCalls[0][0].text).toContain(`\`${expectedHistoryPath}\``);
    expect(addItemCalls[1][0].text).toContain(`\`${expectedSnapshotPath}\``);
    expect(addItemCalls[2][0].text).toContain(`\`${expectedSnapshotPath}\``);
  });

  it('exports bounded subagent context artifact and includes summary in bug URL when subagents ran', async () => {
    const history = [
      { role: 'user', parts: [{ text: 'analyze repo' }] },
      { role: 'model', parts: [{ text: 'done' }] },
    ];
    const mockParentConversation = {
      sessionId: 'original-session-id',
      projectHash: 'hash',
      startTime: '2024-01-01T00:00:00.000Z',
      lastUpdated: '2024-01-01T00:00:05.000Z',
      messages: [],
    };
    const mockArtifact: BugReportSubagentArtifact = {
      schemaVersion: 1,
      exportedAt: '2024-01-01T00:00:00.000Z',
      parentSessionId: 'original-session-id',
      parentSessionIds: ['original-session-id', 'rotated-session-id'],
      totalSubagentsFound: 1,
      omittedSubagents: 0,
      subagents: [
        {
          parentSessionId: 'original-session-id',
          parentCallId: 'invoke_agent__call_1',
          parentToolStatus: CoreToolCallStatus.Success,
          agentId: '5d84471f-6ab8-44e1-ba7b-0f720efbf2ad',
          agentName: 'codebase_investigator',
          kind: 'local',
          objective: 'Analyze /bug',
          model: 'gemini-3-flash-preview',
          terminateReason: AgentTerminateMode.GOAL,
          turnCount: 3,
          toolCalls: {
            total: 4,
            failedTotal: 1,
            byStatus: { success: 3, error: 1 },
            byName: { read_file: 4 },
            failed: [
              {
                id: 'sub-call-4',
                name: 'read_file',
                status: CoreToolCallStatus.Error,
                error: 'ENOENT',
              },
            ],
          },
          touchedPaths: ['packages/cli/src/ui/commands/bugCommand.ts'],
          transcriptTail: [],
          redaction: {
            sanitized: true,
            fullTranscriptOmitted: false,
            totalMessages: 4,
            includedMessages: 4,
            omittedMessages: 0,
            truncatedFields: 0,
            sourceRecordingAvailable: true,
          },
        },
      ],
    };
    vi.mocked(collectSubagentBugReportContext).mockResolvedValueOnce(
      mockArtifact,
    );

    const mockContext = createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getModel: () => 'gemini-pro',
            getBugCommand: () => undefined,
            getIdeMode: () => false,
            getContentGeneratorConfig: () => ({ authType: 'oauth-personal' }),
            storage: {
              getProjectTempDir: () => '/tmp/gemini',
            },
            getSessionId: vi.fn().mockReturnValue('rotated-session-id'),
            getAllSessionIds: vi
              .fn()
              .mockReturnValue(['original-session-id', 'rotated-session-id']),
            getProjectRoot: vi.fn().mockReturnValue('/repo'),
          } as unknown as Config,
          geminiClient: {
            getChat: () => ({
              getHistory: () => history,
              getChatRecordingService: () => ({
                getConversationAsync: vi
                  .fn()
                  .mockResolvedValue(mockParentConversation),
              }),
            }),
          },
        },
      },
    });

    if (!bugCommand.action) throw new Error('Action is not defined');
    await bugCommand.action(mockContext, 'Subagent failure');

    expect(collectSubagentBugReportContext).toHaveBeenCalledWith(
      expect.objectContaining({
        tempDir: '/tmp/gemini',
        sessionIds: ['original-session-id', 'rotated-session-id'],
        parentConversation: mockParentConversation,
        projectRoot: '/repo',
      }),
    );

    const expectedSubagentPath = path.join(
      '/tmp/gemini',
      'bug-report-subagents-1704067200000.json',
    );
    expect(writeSubagentBugReportFile).toHaveBeenCalledWith(
      mockArtifact,
      expectedSubagentPath,
    );

    const addItemCall = vi.mocked(mockContext.ui.addItem).mock.calls[0];
    const messageText = addItemCall[0].text;
    expect(messageText).toContain('🤖 **Subagent Context Exported**');
    expect(messageText).toContain('best-effort redacted subagent context');
    expect(messageText).toContain(`\`${expectedSubagentPath}\``);
    expect(messageText).toContain(encodeURIComponent('* **Subagents Run:** 1'));
    expect(messageText).toContain(
      encodeURIComponent(
        'codebase_investigator (id: 5d84471f, model: gemini-3-flash-preview, reason: GOAL, tools: 4, failed: 1)',
      ),
    );
    expect(messageText).toContain(
      encodeURIComponent(
        'PLEASE ATTACH THE EXPORTED CHAT HISTORY AND SUBAGENT CONTEXT JSON FILES',
      ),
    );
  });

  it('exports subagent context only when main chat history is too short to export', async () => {
    const mockArtifact: BugReportSubagentArtifact = {
      schemaVersion: 1,
      exportedAt: '2024-01-01T00:00:00.000Z',
      parentSessionId: 'session-only-subagent',
      parentSessionIds: ['session-only-subagent'],
      totalSubagentsFound: 1,
      omittedSubagents: 0,
      subagents: [
        {
          parentSessionId: 'session-only-subagent',
          agentId: 'abcdef12-0000-0000-0000-000000000000',
          agentName: 'generalist',
          kind: 'local',
          terminateReason: AgentTerminateMode.GOAL,
          toolCalls: {
            total: 1,
            failedTotal: 0,
            byStatus: { success: 1 },
            byName: { ls: 1 },
            failed: [],
          },
          touchedPaths: [],
          transcriptTail: [],
          redaction: {
            sanitized: true,
            fullTranscriptOmitted: false,
            totalMessages: 1,
            includedMessages: 1,
            omittedMessages: 0,
            truncatedFields: 0,
            sourceRecordingAvailable: true,
          },
        },
      ],
    };
    vi.mocked(collectSubagentBugReportContext).mockResolvedValueOnce(
      mockArtifact,
    );

    const mockContext = createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getModel: () => 'gemini-pro',
            getBugCommand: () => undefined,
            getIdeMode: () => false,
            getContentGeneratorConfig: () => ({ authType: 'oauth-personal' }),
            storage: { getProjectTempDir: () => '/tmp/gemini' },
            getSessionId: vi.fn().mockReturnValue('session-only-subagent'),
          } as unknown as Config,
          geminiClient: {
            getChat: () => ({
              // Length <= INITIAL_HISTORY_LENGTH (1), so history is not exported
              getHistory: () => [{ role: 'user', parts: [{ text: 'hi' }] }],
            }),
          },
        },
      },
    });

    if (!bugCommand.action) throw new Error('Action is not defined');
    await bugCommand.action(mockContext, 'Subagent only bug');

    expect(exportHistoryToFile).not.toHaveBeenCalled();
    expect(writeSubagentBugReportFile).toHaveBeenCalledTimes(1);

    const messageText = vi.mocked(mockContext.ui.addItem).mock.calls[0][0].text;
    expect(messageText).not.toContain('📄 **Chat History Exported**');
    expect(messageText).toContain('🤖 **Subagent Context Exported**');
    expect(messageText).toContain('best-effort redacted subagent context');
    expect(messageText).toContain(
      encodeURIComponent(
        'PLEASE ATTACH THE EXPORTED SUBAGENT CONTEXT JSON FILE TO THIS ISSUE',
      ),
    );
  });

  it('does not append subagent summary to GitHub URL when writeSubagentBugReportFile fails', async () => {
    const history = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'hi' }] },
    ];
    const mockArtifact: BugReportSubagentArtifact = {
      schemaVersion: 1,
      exportedAt: '2024-01-01T00:00:00.000Z',
      parentSessionId: 'write-fail-session',
      parentSessionIds: ['write-fail-session'],
      totalSubagentsFound: 1,
      omittedSubagents: 0,
      subagents: [
        {
          parentSessionId: 'write-fail-session',
          agentId: 'deadbeef-0000-0000-0000-000000000000',
          agentName: 'generalist',
          kind: 'local',
          terminateReason: AgentTerminateMode.ERROR,
          toolCalls: {
            total: 1,
            failedTotal: 1,
            byStatus: { error: 1 },
            byName: { read_file: 1 },
            failed: [],
          },
          touchedPaths: [],
          transcriptTail: [],
          redaction: {
            sanitized: true,
            fullTranscriptOmitted: false,
            totalMessages: 1,
            includedMessages: 1,
            omittedMessages: 0,
            truncatedFields: 0,
            sourceRecordingAvailable: true,
          },
        },
      ],
    };
    const writeErr = new Error('EACCES: permission denied');
    vi.mocked(collectSubagentBugReportContext).mockResolvedValueOnce(
      mockArtifact,
    );
    vi.mocked(writeSubagentBugReportFile).mockRejectedValueOnce(writeErr);

    const mockContext = createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getModel: () => 'gemini-pro',
            getBugCommand: () => undefined,
            getIdeMode: () => false,
            getContentGeneratorConfig: () => ({ authType: 'oauth-personal' }),
            storage: { getProjectTempDir: () => '/tmp/gemini' },
            getSessionId: vi.fn().mockReturnValue('write-fail-session'),
          } as unknown as Config,
          geminiClient: {
            getChat: () => ({
              getHistory: () => history,
            }),
          },
        },
      },
    });

    if (!bugCommand.action) throw new Error('Action is not defined');
    await bugCommand.action(mockContext, 'Write fail bug');

    expect(debugLogger.error).toHaveBeenCalledWith(
      'Failed to write subagent context for bug report:',
      writeErr,
    );
    const messageText = vi.mocked(mockContext.ui.addItem).mock.calls[0][0].text;
    expect(messageText).not.toContain('🤖 **Subagent Context Exported**');
    expect(messageText).not.toContain(
      encodeURIComponent('* **Subagents Run:**'),
    );
    expect(messageText).not.toContain(
      encodeURIComponent('see subagent report artifact'),
    );
    expect(open).toHaveBeenCalled();
  });

  it('still opens the bug URL and exports main history if subagent context collection fails', async () => {
    const history = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'hi' }] },
    ];
    const collectErr = new Error('disk error');
    vi.mocked(collectSubagentBugReportContext).mockRejectedValueOnce(
      collectErr,
    );

    const mockContext = createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getModel: () => 'gemini-pro',
            getBugCommand: () => undefined,
            getIdeMode: () => false,
            getContentGeneratorConfig: () => ({ authType: 'oauth-personal' }),
            storage: {
              getProjectTempDir: () => '/tmp/gemini',
            },
            getSessionId: vi.fn().mockReturnValue('test-session-id'),
          } as unknown as Config,
          geminiClient: {
            getChat: () => ({
              getHistory: () => history,
            }),
          },
        },
      },
    });

    if (!bugCommand.action) throw new Error('Action is not defined');
    await expect(
      bugCommand.action(mockContext, 'Resilient bug'),
    ).resolves.toBeUndefined();

    expect(collectSubagentBugReportContext).toHaveBeenCalledTimes(1);
    expect(debugLogger.error).toHaveBeenCalledWith(
      'Failed to collect subagent context for bug report:',
      collectErr,
    );
    expect(exportHistoryToFile).toHaveBeenCalled();
    expect(writeSubagentBugReportFile).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalled();
  });
});
