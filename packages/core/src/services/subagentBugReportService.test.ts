/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import path from 'node:path';
import {
  collectSubagentBugReportContext,
  formatSubagentSummaryForBugInfo,
  writeSubagentBugReportFile,
  BUG_REPORT_SUBAGENT_SCHEMA_VERSION,
  MAX_BUG_REPORT_SUBAGENTS,
  MAX_BUG_REPORT_TRANSCRIPT_MESSAGES,
  MAX_BUG_REPORT_TEXT_LENGTH,
} from './subagentBugReportService.js';
import type { ConversationRecord } from './chatRecordingTypes.js';
import { CoreToolCallStatus } from '../scheduler/types.js';
import { AgentTerminateMode, SubagentState } from '../agents/types.js';

async function writeJsonl(filePath: string, records: unknown[]): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const content = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  await fs.writeFile(filePath, content, 'utf-8');
}

describe('subagentBugReportService', () => {
  let tempDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'subagent-bug-report-test-'),
    );
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('returns null when no subagents ran in the session', async () => {
    const parentConversation: ConversationRecord = {
      sessionId: 'parent-session-1',
      projectHash: 'hash',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:01:00.000Z',
      kind: 'main',
      messages: [
        {
          id: 'm1',
          timestamp: '2026-01-01T00:00:01.000Z',
          type: 'user',
          content: [{ text: 'hello' }],
        },
        {
          id: 'm2',
          timestamp: '2026-01-01T00:00:02.000Z',
          type: 'gemini',
          content: 'hi',
          toolCalls: [
            {
              id: 'call-read-1',
              name: 'read_file',
              args: { file_path: path.join(projectRoot, 'README.md') },
              status: CoreToolCallStatus.Success,
              timestamp: '2026-01-01T00:00:02.000Z',
            },
          ],
        },
      ],
    };

    const result = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: ['parent-session-1'],
      parentConversation,
      projectRoot,
    });

    expect(result).toBeNull();
  });

  it('collects linked local subagent recordings with tool counts, failed calls, touched paths, and sanitized transcript tail', async () => {
    const parentSessionId = 'parent-session-abc';
    const agentId = 'child-agent-uuid-1234';
    const parentCallId = 'invoke_agent__call_1';
    const targetFile = path.join(projectRoot, 'packages/cli/src/bug.ts');
    const secretKeyFile = path.join(projectRoot, 'certs/prod.pem');

    const childFile = path.join(
      tempDir,
      'chats',
      parentSessionId,
      `${agentId}.jsonl`,
    );
    await writeJsonl(childFile, [
      {
        sessionId: agentId,
        projectHash: 'hash',
        startTime: '2026-01-01T00:00:10.000Z',
        lastUpdated: '2026-01-01T00:00:25.000Z',
        kind: 'subagent',
        directories: [projectRoot],
      },
      {
        $set: {
          subagentMetadata: {
            agentName: 'codebase_investigator',
            parentSessionId,
            parentCallId,
            model: 'gemini-3-flash-preview',
            objective: 'Inspect bug.ts using api_key=supersecret123456',
            terminateReason: AgentTerminateMode.GOAL,
            turnCount: 2,
            durationMs: 15000,
          },
        },
      },
      {
        id: 'c-msg-1',
        timestamp: '2026-01-01T00:00:11.000Z',
        type: 'user',
        content: [{ text: 'Inspect bug.ts using api_key=supersecret123456' }],
      },
      {
        id: 'c-msg-2',
        timestamp: '2026-01-01T00:00:15.000Z',
        type: 'gemini',
        model: 'gemini-3-flash-preview',
        content: '',
        thoughts: [
          {
            subject: 'Check auth token=secretvalue999',
            description: 'Reading file with password=mysecretpass',
            timestamp: '2026-01-01T00:00:14.000Z',
          },
        ],
        toolCalls: [
          {
            id: 'sub-call-1',
            name: 'read_file',
            args: { file_path: targetFile, api_key: 'top-secret' },
            status: CoreToolCallStatus.Success,
            timestamp: '2026-01-01T00:00:15.000Z',
            result: [{ text: 'file contents' }],
          },
          {
            id: 'sub-call-2',
            name: 'read_file',
            args: { file_path: secretKeyFile },
            status: CoreToolCallStatus.Error,
            timestamp: '2026-01-01T00:00:16.000Z',
            result: [
              {
                functionResponse: {
                  id: 'sub-call-2',
                  name: 'read_file',
                  response: {
                    error:
                      'Permission denied reading bearer mysecrettoken12345',
                  },
                },
              },
            ],
          },
        ],
      },
      {
        $set: {
          summary: 'Found issue in bug.ts',
        },
      },
    ]);

    const parentConversation: ConversationRecord = {
      sessionId: parentSessionId,
      projectHash: 'hash',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:30.000Z',
      kind: 'main',
      messages: [
        {
          id: 'p-msg-1',
          timestamp: '2026-01-01T00:00:05.000Z',
          type: 'gemini',
          content: '',
          toolCalls: [
            {
              id: parentCallId,
              name: 'invoke_agent',
              args: {
                agent_name: 'codebase_investigator',
                prompt: 'Inspect bug.ts',
              },
              status: CoreToolCallStatus.Success,
              timestamp: '2026-01-01T00:00:25.000Z',
              agentId,
            },
          ],
        },
      ],
    };

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      parentConversation,
      projectRoot,
      getAgentKind: () => 'local',
    });

    expect(artifact).not.toBeNull();
    expect(artifact!.schemaVersion).toBe(BUG_REPORT_SUBAGENT_SCHEMA_VERSION);
    expect(artifact!.parentSessionId).toBe(parentSessionId);
    expect(artifact!.totalSubagentsFound).toBe(1);
    expect(artifact!.omittedSubagents).toBe(0);

    const sub = artifact!.subagents[0];
    expect(sub.parentSessionId).toBe(parentSessionId);
    expect(sub.parentCallId).toBe(parentCallId);
    expect(sub.parentToolStatus).toBe(CoreToolCallStatus.Success);
    expect(sub.agentId).toBe(agentId);
    expect(sub.agentName).toBe('codebase_investigator');
    expect(sub.kind).toBe('local');
    expect(sub.model).toBe('gemini-3-flash-preview');
    expect(sub.terminateReason).toBe(AgentTerminateMode.GOAL);
    expect(sub.turnCount).toBe(2);
    expect(sub.durationMs).toBe(15000);
    expect(sub.summary).toBe('Found issue in bug.ts');

    // Secret redaction in objective, thoughts, tool args, and errors
    expect(sub.objective).not.toContain('supersecret123456');
    expect(sub.objective).toContain('[REDACTED]');

    expect(sub.toolCalls.total).toBe(2);
    expect(sub.toolCalls.failedTotal).toBe(1);
    expect(sub.toolCalls.byStatus).toEqual({ success: 1, error: 1 });
    expect(sub.toolCalls.byName).toEqual({ read_file: 2 });
    expect(sub.toolCalls.failed).toHaveLength(1);
    expect(sub.toolCalls.failed[0].id).toBe('sub-call-2');
    expect(sub.toolCalls.failed[0].error).not.toContain('mysecrettoken12345');
    expect(sub.toolCalls.failed[0].error).toContain('[REDACTED]');

    // Relative project path preserved; .pem path omitted cleanly (not mangled)
    expect(sub.touchedPaths).toEqual(['packages/cli/src/bug.ts']);

    // Transcript tail sanitized and raw read_file output omitted on success
    const geminiEntry = sub.transcriptTail.find((e) => e.type === 'gemini');
    expect(geminiEntry?.thoughts?.[0].subject).toContain('[REDACTED]');
    expect(geminiEntry?.thoughts?.[0].description).toContain('[REDACTED]');
    expect(
      (geminiEntry?.toolCalls?.[0].args as Record<string, unknown>)['api_key'],
    ).toBe('[REDACTED]');
    expect(geminiEntry?.toolCalls?.[0].resultPreview).toBeUndefined();

    expect(sub.redaction.sanitized).toBe(true);
    expect(sub.redaction.sourceRecordingAvailable).toBe(true);
    expect(sub.redaction.fullTranscriptOmitted).toBe(false);

    const summaryText = formatSubagentSummaryForBugInfo(artifact!);
    expect(summaryText).toContain('* **Subagents Run:** 1');
    expect(summaryText).toContain('codebase_investigator');
    expect(summaryText).toContain('child-ag');
    expect(summaryText).toContain('failed: 1');
  });

  it('links aborted subagent recording via subagentMetadata.parentCallId even when parent ToolCallRecord lacks agentId', async () => {
    const parentSessionId = 'parent-abort-session';
    const agentId = 'aborted-agent-9999';
    const parentCallId = 'invoke_agent__call_abort';

    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, `${agentId}.jsonl`),
      [
        {
          sessionId: agentId,
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:10.000Z',
          lastUpdated: '2026-01-01T00:00:12.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'generalist',
            parentSessionId,
            parentCallId,
            terminateReason: AgentTerminateMode.ABORTED,
            turnCount: 1,
          },
        },
        {
          id: 'c1',
          timestamp: '2026-01-01T00:00:11.000Z',
          type: 'user',
          content: [{ text: 'Refactor everything' }],
        },
      ],
    );

    const parentConversation: ConversationRecord = {
      sessionId: parentSessionId,
      projectHash: 'hash',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:15.000Z',
      kind: 'main',
      messages: [
        {
          id: 'p1',
          timestamp: '2026-01-01T00:00:12.000Z',
          type: 'gemini',
          content: '',
          toolCalls: [
            {
              id: parentCallId,
              name: 'invoke_agent',
              args: { agent_name: 'generalist', prompt: 'Refactor everything' },
              status: CoreToolCallStatus.Cancelled,
              timestamp: '2026-01-01T00:00:12.000Z',
              // agentId intentionally omitted (abort path)
            },
          ],
        },
      ],
    };

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      parentConversation,
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    expect(artifact!.subagents).toHaveLength(1);
    expect(artifact!.subagents[0].agentId).toBe(agentId);
    expect(artifact!.subagents[0].parentCallId).toBe(parentCallId);
    expect(artifact!.subagents[0].parentToolStatus).toBe(
      CoreToolCallStatus.Cancelled,
    );
    expect(artifact!.subagents[0].terminateReason).toBe(
      AgentTerminateMode.ABORTED,
    );
  });

  it('discovers subagent recordings across rotated parent session IDs', async () => {
    const oldSessionId = 'session-before-rotation';
    const newSessionId = 'session-after-rotation';

    await writeJsonl(
      path.join(tempDir, 'chats', oldSessionId, 'agent-old.jsonl'),
      [
        {
          sessionId: 'agent-old',
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:01.000Z',
          lastUpdated: '2026-01-01T00:00:02.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'codebase_investigator',
            parentSessionId: oldSessionId,
          },
        },
      ],
    );
    await writeJsonl(
      path.join(tempDir, 'chats', newSessionId, 'agent-new.jsonl'),
      [
        {
          sessionId: 'agent-new',
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:10.000Z',
          lastUpdated: '2026-01-01T00:00:12.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'generalist',
            parentSessionId: newSessionId,
          },
        },
      ],
    );

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [oldSessionId, newSessionId],
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    expect(artifact!.parentSessionIds).toEqual([oldSessionId, newSessionId]);
    expect(artifact!.subagents.map((s) => s.agentId)).toEqual([
      'agent-old',
      'agent-new',
    ]);
  });

  it('captures parent-only subagent context (e.g. remote A2A agents) when no child JSONL exists', async () => {
    const parentSessionId = 'parent-remote-session';
    const parentConversation: ConversationRecord = {
      sessionId: parentSessionId,
      projectHash: 'hash',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:10.000Z',
      kind: 'main',
      messages: [
        {
          id: 'p1',
          timestamp: '2026-01-01T00:00:05.000Z',
          type: 'gemini',
          content: '',
          toolCalls: [
            {
              id: 'call-remote-1',
              name: 'invoke_agent',
              args: { agent_name: 'remote_helper', prompt: 'Check status' },
              description: 'Calling remote agent Remote Helper',
              status: CoreToolCallStatus.Success,
              timestamp: '2026-01-01T00:00:05.000Z',
              resultDisplay: {
                isSubagentProgress: true,
                agentName: 'remote_helper',
                state: SubagentState.ERROR,
                result: 'Remote call failed with token=secret123456',
                recentActivity: [
                  {
                    id: 'act-1',
                    type: 'tool_call',
                    content: 'remote_lookup',
                    args: JSON.stringify({
                      path: path.join(projectRoot, 'src/app.ts'),
                      secret: 'hide-me',
                    }),
                    status: SubagentState.ERROR,
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      parentConversation,
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    expect(artifact!.subagents).toHaveLength(1);
    const sub = artifact!.subagents[0];
    expect(sub.kind).toBe('remote');
    expect(sub.agentName).toBe('remote_helper');
    expect(sub.parentCallId).toBe('call-remote-1');
    expect(sub.toolCalls.total).toBe(1);
    expect(sub.toolCalls.failedTotal).toBe(1);
    expect(sub.toolCalls.failed).toHaveLength(1);
    expect(
      (sub.toolCalls.failed[0].args as Record<string, unknown>)['secret'],
    ).toBe('[REDACTED]');
    expect(sub.touchedPaths).toEqual(['src/app.ts']);
    expect(sub.summary).toContain('[REDACTED]');
    // tool_call activity entry must not shadow the real fatal error message
    expect(sub.error).toBe('Remote call failed with token=[REDACTED]');
    expect(sub.error).not.toBe('remote_lookup');
    expect(sub.redaction.sourceRecordingAvailable).toBe(false);
    expect(sub.redaction.fullTranscriptOmitted).toBe(true);
    expect(sub.redaction.omissionNotice).toContain(
      'Full child session recording was unavailable',
    );
  });

  it('bounds transcript tail length, truncates oversized text, and prioritizes failed subagents when capping count', async () => {
    const parentSessionId = 'parent-bounded';
    const totalMessages = MAX_BUG_REPORT_TRANSCRIPT_MESSAGES + 5;
    const manyMessages = Array.from({ length: totalMessages }, (_, idx) => ({
      id: `msg-${idx}`,
      timestamp: `2026-01-01T00:00:${String(idx).padStart(2, '0')}.000Z`,
      type: idx % 2 === 0 ? 'user' : 'gemini',
      content:
        idx === totalMessages - 1
          ? 'X'.repeat(MAX_BUG_REPORT_TEXT_LENGTH + 250)
          : `message ${idx}`,
    }));

    // Create MAX_BUG_REPORT_SUBAGENTS + 3 subagents, with the very oldest one failing.
    const totalSubagents = MAX_BUG_REPORT_SUBAGENTS + 3;
    for (let i = 0; i < totalSubagents; i++) {
      const id = `agent-${String(i).padStart(2, '0')}`;
      await writeJsonl(
        path.join(tempDir, 'chats', parentSessionId, `${id}.jsonl`),
        [
          {
            sessionId: id,
            projectHash: 'hash',
            startTime: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
            lastUpdated: `2026-01-01T00:${String(i).padStart(2, '0')}:10.000Z`,
            kind: 'subagent',
            subagentMetadata: {
              agentName: `agent_${i}`,
              parentSessionId,
              ...(i === 1
                ? { error: 'Fatal stream failure without terminateReason' }
                : {
                    terminateReason:
                      i === 0
                        ? AgentTerminateMode.ERROR
                        : AgentTerminateMode.GOAL,
                  }),
            },
          },
          ...(i === 0 ? manyMessages : []),
        ],
      );
    }

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    expect(artifact!.totalSubagentsFound).toBe(totalSubagents);
    expect(artifact!.omittedSubagents).toBe(3);
    expect(artifact!.subagents).toHaveLength(MAX_BUG_REPORT_SUBAGENTS);

    // Oldest failing subagents (by terminateReason and by error-only) were prioritized and retained.
    const failedSub = artifact!.subagents.find((s) => s.agentId === 'agent-00');
    expect(failedSub).toBeDefined();
    const errorOnlySub = artifact!.subagents.find(
      (s) => s.agentId === 'agent-01',
    );
    expect(errorOnlySub).toBeDefined();
    expect(errorOnlySub!.error).toBe(
      'Fatal stream failure without terminateReason',
    );
    expect(failedSub!.transcriptTail).toHaveLength(
      MAX_BUG_REPORT_TRANSCRIPT_MESSAGES,
    );
    expect(failedSub!.redaction.fullTranscriptOmitted).toBe(true);
    expect(failedSub!.redaction.omittedMessages).toBe(5);
    expect(failedSub!.redaction.truncatedFields).toBeGreaterThan(0);
    expect(failedSub!.redaction.omissionNotice).toContain(
      '5 earlier message(s) omitted',
    );
    expect(
      failedSub!.transcriptTail[failedSub!.transcriptTail.length - 1].content,
    ).toContain('[TRUNCATED: 250 chars omitted]');

    // Summary caps entries and notes remaining count.
    const summaryText = formatSubagentSummaryForBugInfo(artifact!);
    expect(summaryText).toContain(`* **Subagents Run:** ${totalSubagents}`);
    expect(summaryText).toContain('... and 18 more');

    // writeSubagentBugReportFile writes valid JSON.
    const outPath = path.join(tempDir, 'nested', 'bug-report-subagents.json');
    await writeSubagentBugReportFile(artifact!, outPath);
    const written = JSON.parse(await fs.readFile(outPath, 'utf-8')) as {
      schemaVersion: number;
      totalSubagentsFound: number;
    };
    expect(written.schemaVersion).toBe(1);
    expect(written.totalSubagentsFound).toBe(totalSubagents);
  });

  it('captures fatal subagent runtime error from subagentMetadata.error or parent SubagentProgress fallback', async () => {
    const parentSessionId = 'parent-stream-error';
    const agentFromMeta = 'agent-with-meta-error';
    const agentFromFallback = 'agent-with-progress-error';

    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, `${agentFromMeta}.jsonl`),
      [
        {
          sessionId: agentFromMeta,
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:01.000Z',
          lastUpdated: '2026-01-01T00:00:02.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'codebase_investigator',
            parentSessionId,
            parentCallId: 'call-meta-err',
            terminateReason: AgentTerminateMode.ERROR,
            error:
              'InvalidStreamError: Model stream ended with malformed function call. (token=secret999)',
          },
        },
      ],
    );

    await writeJsonl(
      path.join(
        tempDir,
        'chats',
        parentSessionId,
        `${agentFromFallback}.jsonl`,
      ),
      [
        {
          sessionId: agentFromFallback,
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:05.000Z',
          lastUpdated: '2026-01-01T00:00:06.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'codebase_investigator',
            parentSessionId,
            parentCallId: 'call-progress-err',
            terminateReason: AgentTerminateMode.ERROR,
          },
        },
      ],
    );

    const parentConversation: ConversationRecord = {
      sessionId: parentSessionId,
      projectHash: 'hash',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:10.000Z',
      kind: 'main',
      messages: [
        {
          id: 'p1',
          timestamp: '2026-01-01T00:00:06.000Z',
          type: 'gemini',
          content: '',
          toolCalls: [
            {
              id: 'call-progress-err',
              name: 'invoke_agent',
              args: { agent_name: 'codebase_investigator', prompt: 'Analyze' },
              status: CoreToolCallStatus.Success,
              timestamp: '2026-01-01T00:00:06.000Z',
              agentId: agentFromFallback,
              resultDisplay: {
                isSubagentProgress: true,
                agentName: 'codebase_investigator',
                state: SubagentState.ERROR,
                recentActivity: [
                  {
                    id: 'a1',
                    type: 'thought',
                    content:
                      'Error: InvalidStreamError: Model stream ended with malformed function call.',
                    status: SubagentState.ERROR,
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      parentConversation,
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    const metaSub = artifact!.subagents.find(
      (s) => s.agentId === agentFromMeta,
    );
    expect(metaSub?.error).toContain('malformed function call');
    expect(metaSub?.error).toContain('[REDACTED]');
    expect(metaSub?.error).not.toContain('secret999');

    const fallbackSub = artifact!.subagents.find(
      (s) => s.agentId === agentFromFallback,
    );
    expect(fallbackSub?.error).toContain(
      'InvalidStreamError: Model stream ended with malformed function call.',
    );
  });

  it('safely ignores invalid or traversal session IDs even when decoy recordings exist in parent directories', async () => {
    // Plant decoy subagent JSONL files at tempDir/ ("..") and tempDir/chats/ (".")
    await writeJsonl(path.join(tempDir, 'decoy-parent.jsonl'), [
      {
        sessionId: 'decoy-parent',
        projectHash: 'hash',
        startTime: '2026-01-01T00:00:01.000Z',
        lastUpdated: '2026-01-01T00:00:02.000Z',
        kind: 'subagent',
        subagentMetadata: { agentName: 'should_not_load' },
      },
    ]);
    await writeJsonl(path.join(tempDir, 'chats', 'decoy-chats.jsonl'), [
      {
        sessionId: 'decoy-chats',
        projectHash: 'hash',
        startTime: '2026-01-01T00:00:01.000Z',
        lastUpdated: '2026-01-01T00:00:02.000Z',
        kind: 'subagent',
        subagentMetadata: { agentName: 'should_not_load' },
      },
    ]);

    const result = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: ['..', '.', ''],
      projectRoot,
    });

    expect(result).toBeNull();
  });

  it('strips prepended GEMINI.md memory from turn-0 transcriptTail and sanitizes structured functionResponse objects', async () => {
    const parentSessionId = 'parent-privacy-guards';
    const agentId = 'agent-privacy-1';
    const fakeGoogleKey = 'AIza' + 'SyA1234567890abcdefghijkLMNOPQRSTU';

    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, `${agentId}.jsonl`),
      [
        {
          sessionId: agentId,
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:01.000Z',
          lastUpdated: '2026-01-01T00:00:05.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'codebase_investigator',
            parentSessionId,
            terminateReason: AgentTerminateMode.GOAL,
          },
        },
        {
          id: 'u1',
          timestamp: '2026-01-01T00:00:02.000Z',
          type: 'user',
          content: [
            {
              text: '--- Context from: GEMINI.md ---\nPRIVATE ORG INSTRUCTIONS DO NOT LEAK',
            },
            { text: 'Investigate bugCommand.ts' },
          ],
        },
        {
          id: 'g1',
          timestamp: '2026-01-01T00:00:03.000Z',
          type: 'gemini',
          content: '',
          toolCalls: [
            {
              id: 'tc-structured',
              name: 'custom_api_tool',
              args: {},
              status: CoreToolCallStatus.Success,
              timestamp: '2026-01-01T00:00:03.000Z',
              result: [
                {
                  functionResponse: {
                    id: 'tc-structured',
                    name: 'custom_api_tool',
                    response: {
                      api_key: 'top-secret-key',
                      nested: {
                        token: fakeGoogleKey,
                        url: 'postgres://alice:myPass99@db.local/app',
                      },
                      ok: true,
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    );

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    const sub = artifact!.subagents[0];
    expect(sub.transcriptTail[0].content).toBe('Investigate bugCommand.ts');
    expect(sub.transcriptTail[0].content).not.toContain(
      'PRIVATE ORG INSTRUCTIONS',
    );

    const preview = sub.transcriptTail[1].toolCalls?.[0].resultPreview ?? '';
    expect(preview).not.toContain('top-secret-key');
    expect(preview).not.toContain(fakeGoogleKey);
    expect(preview).not.toContain('myPass99');
    expect(preview).toContain('[REDACTED]');
    expect(preview).toContain('"ok":true');
  });

  it('filters sensitive touchedPaths, avoids substring key false positives, and relativizes projectRoot to "."', async () => {
    const parentSessionId = 'parent-touched-paths';
    const agentId = 'agent-paths-1';

    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, `${agentId}.jsonl`),
      [
        {
          sessionId: agentId,
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:01.000Z',
          lastUpdated: '2026-01-01T00:00:05.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'codebase_investigator',
            parentSessionId,
            terminateReason: AgentTerminateMode.GOAL,
          },
        },
        {
          id: 'g1',
          timestamp: '2026-01-01T00:00:02.000Z',
          type: 'gemini',
          content: '',
          toolCalls: [
            {
              id: 'tc-1',
              name: 'read_file',
              status: CoreToolCallStatus.Success,
              timestamp: '2026-01-01T00:00:02.000Z',
              args: {
                dir_path: projectRoot,
                file_path: path.join(projectRoot, 'src/index.ts'),
                secret_file: path.join(projectRoot, 'secrets/internal.txt'),
                file_content: path.join(projectRoot, 'src/ignored-content.ts'),
                root_cause: path.join(projectRoot, 'src/ignored-cause.ts'),
                redirect_url: 'https://example.com/callback/path',
                profile: '/tmp/user-profile.json',
                paths: [
                  path.join(projectRoot, 'certs/api.prod.pem'),
                  'prod.pem',
                  path.join(projectRoot, '.env'),
                  '/Users/alice/.ssh/id_rsa',
                  path.join(projectRoot, '.aws/./credentials'),
                  path.join(projectRoot, '.kube/sub/../config'),
                  '../outside-secret.ts',
                  'src\\..\\..\\outside-win.ts',
                  'src/index.ts\0.txt',
                  '/etc/hosts',
                  'src/sub/../index.ts',
                  path.join(projectRoot, 'credentials.json'),
                  path.join(projectRoot, '.env.example'),
                ],
              },
            },
          ],
        },
      ],
    );

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    const touched = artifact!.subagents[0].touchedPaths;
    expect(touched).toEqual(['.', 'src/index.ts', '.env.example']);
  });

  it('redacts GEMINI_CLI_HOME case-insensitively without prefix collisions on sibling home directories', async () => {
    vi.stubEnv('GEMINI_CLI_HOME', '/home/al');
    const parentSessionId = 'parent-homedir';
    const agentId = 'agent-homedir-1';

    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, `${agentId}.jsonl`),
      [
        {
          sessionId: agentId,
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:01.000Z',
          lastUpdated: '2026-01-01T00:00:02.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'generalist',
            parentSessionId,
            objective:
              'Compare /home/al/repo/a.ts, /HOME/AL/docs/b.md, and /home/alice/repo/c.ts',
            terminateReason: AgentTerminateMode.GOAL,
          },
        },
      ],
    );

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    const objective = artifact!.subagents[0].objective;
    expect(objective).toContain('~/repo/a.ts');
    expect(objective).toContain('~/docs/b.md');
    expect(objective).toContain('/home/alice/repo/c.ts');
  });

  it('does not populate sub.error from recovered tool_call errors when subagent finishes with GOAL', async () => {
    const parentSessionId = 'parent-recovered-goal';
    const agentId = 'agent-goal-1';
    const parentCallId = 'call-goal-1';

    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, `${agentId}.jsonl`),
      [
        {
          sessionId: agentId,
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:01.000Z',
          lastUpdated: '2026-01-01T00:00:05.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'codebase_investigator',
            parentSessionId,
            parentCallId,
            terminateReason: AgentTerminateMode.GOAL,
          },
        },
      ],
    );

    const parentConversation: ConversationRecord = {
      sessionId: parentSessionId,
      projectHash: 'hash',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:06.000Z',
      kind: 'main',
      messages: [
        {
          id: 'p1',
          timestamp: '2026-01-01T00:00:05.000Z',
          type: 'gemini',
          content: '',
          toolCalls: [
            {
              id: parentCallId,
              name: 'invoke_agent',
              args: { agent_name: 'codebase_investigator', prompt: 'Check' },
              status: CoreToolCallStatus.Success,
              timestamp: '2026-01-01T00:00:05.000Z',
              agentId,
              resultDisplay: {
                isSubagentProgress: true,
                agentName: 'codebase_investigator',
                state: SubagentState.COMPLETED,
                terminateReason: AgentTerminateMode.GOAL,
                recentActivity: [
                  {
                    id: 'a1',
                    type: 'tool_call',
                    content: 'read_file',
                    status: SubagentState.ERROR,
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      parentConversation,
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    expect(artifact!.subagents[0].terminateReason).toBe(
      AgentTerminateMode.GOAL,
    );
    expect(artifact!.subagents[0].error).toBeUndefined();
  });

  it('prioritizes failing and most-recent subagents in formatSubagentSummaryForBugInfo and sanitizes inline labels', async () => {
    const parentSessionId = 'parent-summary-priority';
    // Place the failing subagent at the OLDEST index (i === 1) so it only
    // appears in the 5-item summary if failure prioritization is working.
    for (let i = 1; i <= 15; i++) {
      const id = `agent-${String(i).padStart(2, '0')}`;
      await writeJsonl(
        path.join(tempDir, 'chats', parentSessionId, `${id}.jsonl`),
        [
          {
            sessionId: id,
            projectHash: 'hash',
            startTime: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
            lastUpdated: `2026-01-01T00:${String(i).padStart(2, '0')}:10.000Z`,
            kind: 'subagent',
            subagentMetadata: {
              agentName:
                i === 1
                  ? 'failing_agent api_key=leak123456\ninjected'
                  : `goal_agent_${i}`,
              model:
                i === 1
                  ? 'gemini-3-flash token=modelsecret99'
                  : 'gemini-3-flash',
              parentSessionId,
              terminateReason:
                i === 1 ? AgentTerminateMode.ERROR : AgentTerminateMode.GOAL,
            },
          },
        ],
      );
    }

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    const summaryText = formatSubagentSummaryForBugInfo(artifact!);
    const summaryLines = summaryText.split('\n');
    expect(summaryLines).toContain('* **Subagents Run:** 15');
    expect(summaryLines).toContain(
      '  * failing_agent api_key=[REDACTED] injected (id: agent-01, model: gemini-3-flash token=[REDACTED], reason: ERROR, tools: 0)',
    );
    expect(summaryText).toContain('goal_agent_15');
    expect(summaryText).toContain('goal_agent_12');
    expect(summaryText).not.toContain('goal_agent_2 ');
    expect(summaryText).not.toContain('leak123456');
    expect(summaryText).not.toContain('modelsecret99');
    expect(summaryText).toContain('... and 10 more');
  });

  it('handles prototype-key tool names safely, prefers exact agentId matching, keeps latest 20 failed tool calls, and reports total failed count', async () => {
    const parentSessionId = 'parent-proto-and-matching';
    const failedToolCalls = Array.from({ length: 25 }, (_, idx) => ({
      id: `fail-${idx}`,
      name:
        idx === 0
          ? 'toString'
          : idx === 1
            ? 'constructor'
            : idx === 2
              ? '__proto__'
              : 'read_file',
      args: { file_path: path.join(projectRoot, `f${idx}.ts`) },
      status: CoreToolCallStatus.Error,
      timestamp: `2026-01-01T00:00:${String(idx).padStart(2, '0')}.000Z`,
      result: [{ text: `err ${idx}` }],
    }));

    // Two children share parentCallId in metadata, but child-2 has an exact agentId match.
    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, 'child-1.jsonl'),
      [
        {
          sessionId: 'child-1',
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:01.000Z',
          lastUpdated: '2026-01-01T00:00:02.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'agent_one',
            parentSessionId,
            parentCallId: 'shared-call',
            terminateReason: AgentTerminateMode.GOAL,
          },
        },
        {
          id: 'g1',
          timestamp: '2026-01-01T00:00:02.000Z',
          type: 'gemini',
          content: '',
          toolCalls: failedToolCalls,
        },
      ],
    );

    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, 'child-2.jsonl'),
      [
        {
          sessionId: 'child-2',
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:03.000Z',
          lastUpdated: '2026-01-01T00:00:04.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'agent_two',
            parentSessionId,
            parentCallId: 'shared-call',
            terminateReason: AgentTerminateMode.GOAL,
          },
        },
      ],
    );

    const parentConversation: ConversationRecord = {
      sessionId: parentSessionId,
      projectHash: 'hash',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:10.000Z',
      kind: 'main',
      messages: [
        {
          id: 'p1',
          timestamp: '2026-01-01T00:00:04.000Z',
          type: 'gemini',
          content: '',
          toolCalls: [
            {
              id: 'shared-call',
              name: 'invoke_agent',
              args: { agent_name: 'agent_two' },
              status: CoreToolCallStatus.Success,
              timestamp: '2026-01-01T00:00:04.000Z',
              agentId: 'child-2',
            },
          ],
        },
      ],
    };

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      parentConversation,
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    const sub1 = artifact!.subagents.find((s) => s.agentId === 'child-1')!;
    const sub2 = artifact!.subagents.find((s) => s.agentId === 'child-2')!;

    // Exact agentId matched child-2, and child-1 did not steal the already-matched parentCallId link
    expect(sub2.parentToolStatus).toBe(CoreToolCallStatus.Success);
    expect(sub1.parentToolStatus).toBeUndefined();

    // Prototype keys counted safely as own numeric properties
    expect(sub1.toolCalls.byName['toString']).toBe(1);
    expect(sub1.toolCalls.byName['constructor']).toBe(1);
    expect(
      Object.getOwnPropertyDescriptor(sub1.toolCalls.byName, '__proto__')
        ?.value,
    ).toBe(1);

    // Keeps latest 20 failed tool calls (fail-5..fail-24) and reports full failedTotal=25
    expect(sub1.toolCalls.failedTotal).toBe(25);
    expect(sub1.toolCalls.failed).toHaveLength(20);
    expect(sub1.toolCalls.failed[0].id).toBe('fail-5');
    expect(sub1.toolCalls.failed[19].id).toBe('fail-24');

    const summaryText = formatSubagentSummaryForBugInfo(artifact!);
    expect(summaryText).toContain('failed: 25');
  });

  it('caps object keys, message sub-arrays, total artifact byte size, and writes files with mode 0o600', async () => {
    const parentSessionId = 'parent-hard-bounds';
    const manyKeys: Record<string, string> = {};
    for (let k = 0; k < 45; k++) {
      manyKeys[`key_${k}`] = `val_${k}`;
    }
    const manyThoughts = Array.from({ length: 15 }, (_, idx) => ({
      subject: `Thought ${idx}`,
      description: 'T'.repeat(1500),
      timestamp: `2026-01-01T00:00:${String(idx).padStart(2, '0')}.000Z`,
    }));

    // Create 18 subagents with large transcripts so total serialized size exceeds 512 KB before budget enforcement
    for (let i = 0; i < 18; i++) {
      const id = `heavy-agent-${String(i).padStart(2, '0')}`;
      const msgs = Array.from({ length: 20 }, (_, mIdx) => ({
        id: `m-${mIdx}`,
        timestamp: `2026-01-01T00:${String(i).padStart(2, '0')}:${String(mIdx).padStart(2, '0')}.000Z`,
        type: 'gemini',
        content: 'A'.repeat(1900),
        ...(i === 0 && mIdx === 19
          ? {
              thoughts: manyThoughts,
              toolCalls: [
                {
                  id: 'tc-many-keys',
                  name: 'custom_tool',
                  args: manyKeys,
                  status: CoreToolCallStatus.Success,
                  timestamp: '2026-01-01T00:00:19.000Z',
                },
              ],
            }
          : {}),
      }));
      await writeJsonl(
        path.join(tempDir, 'chats', parentSessionId, `${id}.jsonl`),
        [
          {
            sessionId: id,
            projectHash: 'hash',
            startTime: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
            lastUpdated: `2026-01-01T00:${String(i).padStart(2, '0')}:30.000Z`,
            kind: 'subagent',
            subagentMetadata: {
              agentName: `heavy_${i}`,
              parentSessionId,
              terminateReason:
                i === 0 ? AgentTerminateMode.ERROR : AgentTerminateMode.GOAL,
            },
          },
          ...msgs,
        ],
      );
    }

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    const serialized = JSON.stringify(artifact);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(
      512 * 1024,
    );

    const failingSub = artifact!.subagents.find(
      (s) => s.agentId === 'heavy-agent-00',
    )!;
    expect(failingSub).toBeDefined();
    const lastEntry =
      failingSub.transcriptTail[failingSub.transcriptTail.length - 1];
    expect(lastEntry.thoughts).toHaveLength(10);
    const argsObj = lastEntry.toolCalls?.[0].args as Record<string, unknown>;
    expect(argsObj['__truncatedKeys']).toContain('15 keys omitted');

    const outPath = path.join(tempDir, 'secure-subagents.json');
    await writeSubagentBugReportFile(artifact!, outPath);
    const writtenContent = await fs.readFile(outPath, 'utf-8');
    expect(Buffer.byteLength(writtenContent, 'utf8')).toBeLessThanOrEqual(
      512 * 1024,
    );
    if (process.platform !== 'win32') {
      const stats = await fs.stat(outPath);
      expect(stats.mode & 0o777).toBe(0o600);
    }
  });

  it('omits content-reading functionResponse outputs in user messages while keeping errors, and never falls back to GEMINI.md on empty turn-0 query', async () => {
    const parentSessionId = 'parent-content-response-and-turn0';
    const agentId = 'agent-content-1';

    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, `${agentId}.jsonl`),
      [
        {
          sessionId: agentId,
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:01.000Z',
          lastUpdated: '2026-01-01T00:00:05.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'codebase_investigator',
            parentSessionId,
            terminateReason: AgentTerminateMode.GOAL,
          },
        },
        {
          id: 'u0',
          timestamp: '2026-01-01T00:00:01.000Z',
          type: 'user',
          content: [
            { text: 'PRIVATE GEMINI.md ENVIRONMENT MEMORY' },
            { text: '   \n  ' },
          ],
        },
        {
          id: 'u1',
          timestamp: '2026-01-01T00:00:02.000Z',
          type: 'user',
          content: [
            {
              functionResponse: {
                id: 'call-read-ok',
                name: 'read_file',
                response: {
                  output: 'CONFIDENTIAL SOURCE CODE BODY',
                },
              },
            },
            {
              functionResponse: {
                id: 'call-read-err',
                name: 'read_file',
                response: {
                  error: 'ENOENT: missing file',
                },
              },
            },
          ],
        },
      ],
    );

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    const sub = artifact!.subagents[0];
    // Turn-0 whitespace query must NOT fall back to content[0] (GEMINI.md)
    expect(sub.objective).toBeUndefined();
    expect(sub.transcriptTail[0].content).toBeUndefined();

    // User functionResponse omits successful read_file output while keeping error
    const u1Content = sub.transcriptTail[1].content ?? '';
    expect(u1Content).not.toContain('CONFIDENTIAL SOURCE CODE BODY');
    expect(u1Content).toContain(
      '[functionResponse: read_file (output omitted)]',
    );
    expect(u1Content).toContain('ENOENT: missing file');
  });

  it('caps per-value argument nodes and trims a single oversized subagent below 512 KB on disk', async () => {
    const parentSessionId = 'parent-single-subagent-budget';
    const agentId = 'agent-huge-single';

    // Build a wide nested object (30 keys x 20 items = 600+ nodes) to verify node cap
    const wideNestedArgs: Record<string, unknown> = {};
    for (let k = 0; k < 25; k++) {
      wideNestedArgs[`group_${k}`] = Array.from(
        { length: 20 },
        (_, i) => `item_${k}_${i}_${'x'.repeat(200)}`,
      );
    }

    // Create 15,000 distinct tool names (forcing an oversized byName map > 512 KB)
    // plus 20 failed calls with wide args so Phase 3 single-subagent fallback must run.
    const toolCalls = Array.from({ length: 15000 }, (_, idx) => ({
      id: `tc-${idx}`,
      name: `dynamic_mcp_tool_with_very_long_name_${String(idx).padStart(5, '0')}`,
      args: idx < 20 ? wideNestedArgs : {},
      status: idx < 20 ? CoreToolCallStatus.Error : CoreToolCallStatus.Success,
      timestamp: '2026-01-01T00:00:02.000Z',
      ...(idx < 20
        ? { result: [{ text: `failure ${idx}: ${'E'.repeat(1500)}` }] }
        : {}),
    }));

    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, `${agentId}.jsonl`),
      [
        {
          sessionId: agentId,
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:01.000Z',
          lastUpdated: '2026-01-01T00:00:10.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'heavy_single_agent',
            parentSessionId,
            terminateReason: AgentTerminateMode.ERROR,
          },
        },
        {
          id: 'g1',
          timestamp: '2026-01-01T00:00:02.000Z',
          type: 'gemini',
          content: 'done',
          toolCalls,
        },
      ],
    );

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    expect(artifact!.subagents).toHaveLength(1);
    const outPath = path.join(tempDir, 'single-huge-subagent.json');
    await writeSubagentBugReportFile(artifact!, outPath);
    const writtenContent = await fs.readFile(outPath, 'utf-8');
    expect(Buffer.byteLength(writtenContent, 'utf8')).toBeLessThanOrEqual(
      512 * 1024,
    );

    const sub = artifact!.subagents[0];
    // Phase 3 stripped args from failed tool calls and compacted byName
    expect(sub.toolCalls.failed.every((tc) => tc.args === undefined)).toBe(
      true,
    );
    expect(Object.keys(sub.toolCalls.byName).length).toBeLessThanOrEqual(21);
    expect(sub.redaction.omissionNotice).toContain(
      'trimmed oversized subagent fields',
    );
  });

  it('enforces per-value total node cap on wide nested tool arguments', async () => {
    const parentSessionId = 'parent-node-cap';
    const agentId = 'agent-node-cap-1';

    // 25 keys x 20 items = 500+ nodes (each dimension is below its individual
    // 30-key / 20-item limit, so only the 200-node per-value cap truncates it).
    const wideArgs: Record<string, string[]> = {};
    for (let k = 0; k < 25; k++) {
      wideArgs[`group_${k}`] = Array.from({ length: 20 }, (_, i) => `v${i}`);
    }

    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, `${agentId}.jsonl`),
      [
        {
          sessionId: agentId,
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:01.000Z',
          lastUpdated: '2026-01-01T00:00:02.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'node_cap_agent',
            parentSessionId,
            terminateReason: AgentTerminateMode.GOAL,
          },
        },
        {
          id: 'g1',
          timestamp: '2026-01-01T00:00:02.000Z',
          type: 'gemini',
          content: 'done',
          toolCalls: [
            {
              id: 'tc-wide',
              name: 'custom_tool',
              args: wideArgs,
              status: CoreToolCallStatus.Success,
              timestamp: '2026-01-01T00:00:02.000Z',
            },
          ],
        },
      ],
    );

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    const argsObj = artifact!.subagents[0].transcriptTail[0].toolCalls?.[0]
      .args as Record<string, unknown>;
    expect(argsObj['__truncatedKeys']).toMatch(/keys omitted/);
    // Fewer than 25 group_* keys survived because the 200-node budget ran out
    const survivedGroups = Object.keys(argsObj).filter((k) =>
      k.startsWith('group_'),
    );
    expect(survivedGroups.length).toBeLessThan(25);
  });

  it('does not match a parent link with a different agentId during Pass-2 parentCallId fallback', async () => {
    const parentSessionId = 'parent-pass2-agentid-guard';
    const childId = 'child-actual';

    await writeJsonl(
      path.join(tempDir, 'chats', parentSessionId, `${childId}.jsonl`),
      [
        {
          sessionId: childId,
          projectHash: 'hash',
          startTime: '2026-01-01T00:00:01.000Z',
          lastUpdated: '2026-01-01T00:00:02.000Z',
          kind: 'subagent',
          subagentMetadata: {
            agentName: 'agent_actual',
            parentSessionId,
            parentCallId: 'shared-call',
            terminateReason: AgentTerminateMode.GOAL,
          },
        },
      ],
    );

    const parentConversation: ConversationRecord = {
      sessionId: parentSessionId,
      projectHash: 'hash',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:05.000Z',
      kind: 'main',
      messages: [
        {
          id: 'p1',
          timestamp: '2026-01-01T00:00:04.000Z',
          type: 'gemini',
          content: '',
          toolCalls: [
            {
              id: 'shared-call',
              name: 'invoke_agent',
              args: { agent_name: 'agent_other' },
              status: CoreToolCallStatus.Error,
              timestamp: '2026-01-01T00:00:04.000Z',
              agentId: 'missing-other-child',
            },
          ],
        },
      ],
    };

    const artifact = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: [parentSessionId],
      parentConversation,
      projectRoot,
    });

    expect(artifact).not.toBeNull();
    const actualSub = artifact!.subagents.find((s) => s.agentId === childId)!;
    const otherSub = artifact!.subagents.find(
      (s) => s.agentId === 'missing-other-child',
    )!;
    expect(actualSub.parentToolStatus).toBeUndefined();
    expect(otherSub.parentToolStatus).toBe(CoreToolCallStatus.Error);
  });
});
