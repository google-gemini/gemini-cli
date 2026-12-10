/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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
    expect(sub.toolCalls.byStatus).toEqual({ success: 1, error: 1 });
    expect(sub.toolCalls.byName).toEqual({ read_file: 2 });
    expect(sub.toolCalls.failed).toHaveLength(1);
    expect(sub.toolCalls.failed[0].id).toBe('sub-call-2');
    expect(sub.toolCalls.failed[0].error).not.toContain('mysecrettoken12345');
    expect(sub.toolCalls.failed[0].error).toContain('[REDACTED]');

    // Relative project path preserved; .pem path redacted
    expect(sub.touchedPaths).toContain('packages/cli/src/bug.ts');
    expect(sub.touchedPaths).not.toContain('certs/prod.pem');

    // Transcript tail sanitized
    const geminiEntry = sub.transcriptTail.find((e) => e.type === 'gemini');
    expect(geminiEntry?.thoughts?.[0].subject).toContain('[REDACTED]');
    expect(geminiEntry?.thoughts?.[0].description).toContain('[REDACTED]');
    expect(
      (geminiEntry?.toolCalls?.[0].args as Record<string, unknown>)['api_key'],
    ).toBe('[REDACTED]');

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
    expect(sub.toolCalls.failed).toHaveLength(1);
    expect(
      (sub.toolCalls.failed[0].args as Record<string, unknown>)['secret'],
    ).toBe('[REDACTED]');
    expect(sub.touchedPaths).toEqual(['src/app.ts']);
    expect(sub.summary).toContain('[REDACTED]');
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

  it('safely ignores invalid or traversal session IDs', async () => {
    const result = await collectSubagentBugReportContext({
      tempDir,
      sessionIds: ['..', '.', ''],
      projectRoot,
    });

    expect(result).toBeNull();
  });
});
