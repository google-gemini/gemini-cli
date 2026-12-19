/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CoreToolCallStatus,
  Storage,
  type Content,
  type ConversationRecord,
} from '@google/gemini-cli-core';
import { GeminiCliAgent } from './agent.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Set this to true locally when you need to update snapshots
const RECORD_MODE = process.env['RECORD_NEW_RESPONSES'] === 'true';

const getGoldenPath = (name: string) =>
  path.resolve(__dirname, '../test-data', `${name}.json`);

describe('GeminiCliAgent Integration', () => {
  beforeEach(() => {
    vi.stubEnv('GEMINI_API_KEY', 'test-api-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it('handles static instructions', async () => {
    const goldenFile = getGoldenPath('agent-static-instructions');

    const agent = new GeminiCliAgent({
      instructions: 'You are a pirate. Respond in pirate speak.',
      model: 'gemini-2.0-flash',
      recordResponses: RECORD_MODE ? goldenFile : undefined,
      fakeResponses: RECORD_MODE ? undefined : goldenFile,
    });

    const session = agent.session();
    expect(session.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    const events = [];
    const stream = session.sendStream('Say hello.');

    for await (const event of stream) {
      events.push(event);
    }

    const textEvents = events.filter((e) => e.type === 'content');
    const responseText = textEvents
      .map((e) => ('value' in e && typeof e.value === 'string' ? e.value : ''))
      .join('');

    // Expect pirate speak
    expect(responseText.toLowerCase()).toMatch(/ahoy|matey|arrr/);
  }, 30000);

  it('handles dynamic instructions', async () => {
    const goldenFile = getGoldenPath('agent-dynamic-instructions');

    let callCount = 0;
    const agent = new GeminiCliAgent({
      instructions: (_ctx) => {
        callCount++;
        return `You are a helpful assistant. The secret number is ${callCount}. Always mention the secret number when asked.`;
      },
      model: 'gemini-2.0-flash',
      recordResponses: RECORD_MODE ? goldenFile : undefined,
      fakeResponses: RECORD_MODE ? undefined : goldenFile,
    });

    const session = agent.session();

    // First turn
    const events1 = [];
    const stream1 = session.sendStream('What is the secret number?');
    for await (const event of stream1) {
      events1.push(event);
    }
    const responseText1 = events1
      .filter((e) => e.type === 'content')
      .map((e) => ('value' in e && typeof e.value === 'string' ? e.value : ''))
      .join('');

    expect(responseText1).toContain('1');

    // Second turn
    const events2 = [];
    const stream2 = session.sendStream('What is the secret number now?');
    for await (const event of stream2) {
      events2.push(event);
    }
    const responseText2 = events2
      .filter((e) => e.type === 'content')
      .map((e) => ('value' in e && typeof e.value === 'string' ? e.value : ''))
      .join('');

    expect(responseText2).toContain('2');
  }, 30000);

  it('resumes a session', async () => {
    const goldenFile = getGoldenPath('agent-resume-session');

    // Create initial session
    const agent = new GeminiCliAgent({
      instructions: 'You are a memory test. Remember the word "BANANA".',
      model: 'gemini-2.0-flash',
      recordResponses: RECORD_MODE ? goldenFile : undefined,
      fakeResponses: RECORD_MODE ? undefined : goldenFile,
    });

    const session1 = agent.session({ sessionId: 'resume-test-fixed-id' });
    const sessionId = session1.id;
    const stream1 = session1.sendStream('What is the word?');
    for await (const _ of stream1) {
      // consume stream
    }

    // Resume session
    // Allow some time for async writes if any
    await new Promise((resolve) => setTimeout(resolve, 500));

    const session2 = await agent.resumeSession(sessionId);
    expect(session2.id).toBe(sessionId);

    const events2 = [];
    const stream2 = session2.sendStream('What is the word again?');
    for await (const event of stream2) {
      events2.push(event);
    }

    const responseText = events2
      .filter((e) => e.type === 'content')
      .map((e) => ('value' in e && typeof e.value === 'string' ? e.value : ''))
      .join('');

    expect(responseText).toContain('BANANA');
  }, 30000);

  it('throws on invalid instructions', () => {
    // Missing instructions should be fine
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => new GeminiCliAgent({} as any).session()).not.toThrow();

    expect(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      new GeminiCliAgent({ instructions: 123 as any }).session(),
    ).toThrow('Instructions must be a string or a function.');
  });

  it('propagates errors from dynamic instructions', async () => {
    const goldenFile = getGoldenPath('agent-static-instructions');
    const agent = new GeminiCliAgent({
      instructions: () => {
        throw new Error('Dynamic instruction failure');
      },
      model: 'gemini-2.0-flash',
      recordResponses: RECORD_MODE ? goldenFile : undefined,
      fakeResponses: RECORD_MODE ? undefined : goldenFile,
    });

    const session = agent.session();
    const stream = session.sendStream('Say hello.');

    await expect(async () => {
      for await (const _event of stream) {
        // Just consume the stream
      }
    }).rejects.toThrow('Dynamic instruction failure');
  }, 30000);

  async function withRecordedSession(
    buildConversation: (projectHash: string) => ConversationRecord,
    run: (options: {
      cwd: string;
      sessionId: string;
      captureTranscript: () => Promise<readonly Content[]>;
    }) => Promise<void>,
  ): Promise<void> {
    const tmpRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'gemini-sdk-resume-'),
    );
    const tmpHome = path.join(tmpRoot, 'home');
    const tmpCwd = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(tmpHome, { recursive: true });
    fs.mkdirSync(tmpCwd, { recursive: true });
    vi.stubEnv('GEMINI_CLI_HOME', tmpHome);

    try {
      const storage = new Storage(tmpCwd);
      await storage.initialize();
      const chatsDir = path.join(storage.getProjectTempDir(), 'chats');
      fs.mkdirSync(chatsDir, { recursive: true });

      const conversation = buildConversation('test-project-hash');
      const shortId = conversation.sessionId.slice(0, 8);
      const sessionFile = path.join(
        chatsDir,
        `session-2026-01-01T00-00-${shortId}.json`,
      );
      fs.writeFileSync(sessionFile, JSON.stringify(conversation, null, 2));

      const captureTranscript = async (): Promise<readonly Content[]> => {
        let observedTranscript: readonly Content[] = [];
        const agent = new GeminiCliAgent({
          cwd: tmpCwd,
          instructions: (ctx) => {
            observedTranscript = ctx.transcript;
            return 'You are a helpful assistant.';
          },
          model: 'gemini-2.0-flash',
          fakeResponses: getGoldenPath('agent-static-instructions'),
        });

        const resumed = await agent.resumeSession(conversation.sessionId);
        for await (const _event of resumed.sendStream('Follow up')) {
          // consume stream
        }
        return observedTranscript;
      };

      await run({
        cwd: tmpCwd,
        sessionId: conversation.sessionId,
        captureTranscript,
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  function countToolParts(transcript: readonly Content[]) {
    const calls = new Map<string, number>();
    const responses = new Map<string, number>();
    for (const turn of transcript) {
      for (const part of turn.parts ?? []) {
        if (part.functionCall?.id) {
          calls.set(
            part.functionCall.id,
            (calls.get(part.functionCall.id) ?? 0) + 1,
          );
        }
        if (part.functionResponse?.id) {
          responses.set(
            part.functionResponse.id,
            (responses.get(part.functionResponse.id) ?? 0) + 1,
          );
        }
      }
    }
    return { calls, responses };
  }

  function extractConversationTexts(
    transcript: readonly Content[],
  ): string[][] {
    return transcript.map((turn) =>
      (turn.parts ?? [])
        .filter(
          (p): p is { text: string } =>
            typeof p.text === 'string' &&
            !p.text.startsWith('<session_context>'),
        )
        .map((p) => p.text),
    );
  }

  it('preserves legacy metadata tool calls and responses on disk resume', async () => {
    const sessionId = 'legacy-toolcalls-session-id';
    await withRecordedSession(
      (projectHash) => ({
        sessionId,
        projectHash,
        startTime: '2026-01-01T00:00:00.000Z',
        lastUpdated: '2026-01-01T00:02:00.000Z',
        messages: [
          {
            id: 'msg-1',
            type: 'user',
            timestamp: '2026-01-01T00:00:00.000Z',
            content: 'Look up sky and grass colors.',
          },
          {
            id: 'msg-2',
            type: 'gemini',
            timestamp: '2026-01-01T00:00:10.000Z',
            content: 'Checking both colors now.',
            toolCalls: [
              {
                id: 'call-1',
                name: 'lookup_color',
                args: { key: 'sky' },
                status: CoreToolCallStatus.Success,
                timestamp: '2026-01-01T00:00:11.000Z',
                result: [
                  {
                    functionResponse: {
                      id: 'call-1',
                      name: 'lookup_color',
                      response: { output: 'blue' },
                    },
                  },
                ],
              },
              {
                id: 'call-2',
                name: 'lookup_color',
                args: { key: 'grass' },
                status: CoreToolCallStatus.Success,
                timestamp: '2026-01-01T00:00:12.000Z',
                result: [
                  {
                    functionResponse: {
                      id: 'call-2',
                      name: 'lookup_color',
                      response: { output: 'green' },
                    },
                  },
                ],
              },
            ],
          },
          {
            id: 'msg-3',
            type: 'gemini',
            timestamp: '2026-01-01T00:01:00.000Z',
            content: 'Sky is blue and grass is green.',
          },
        ],
      }),
      async ({ captureTranscript }) => {
        const transcript = await captureTranscript();
        const { calls, responses } = countToolParts(transcript);

        expect(calls.get('call-1')).toBe(1);
        expect(calls.get('call-2')).toBe(1);
        expect(responses.get('call-1')).toBe(1);
        expect(responses.get('call-2')).toBe(1);

        expect(transcript.map((turn) => turn.role)).toEqual([
          'user',
          'model',
          'user',
          'model',
        ]);
        expect(extractConversationTexts(transcript)).toEqual([
          ['Look up sky and grass colors.'],
          ['Checking both colors now.'],
          [],
          ['Sky is blue and grass is green.'],
        ]);
      },
    );
  }, 30000);

  it('preserves inline tool parts from modern recordings without duplication', async () => {
    const sessionId = 'modern-inline-session-id';
    await withRecordedSession(
      (projectHash) => ({
        sessionId,
        projectHash,
        startTime: '2026-01-01T00:00:00.000Z',
        lastUpdated: '2026-01-01T00:02:00.000Z',
        messages: [
          {
            id: 'msg-1',
            type: 'user',
            timestamp: '2026-01-01T00:00:00.000Z',
            content: 'Look up ocean color.',
          },
          {
            id: 'msg-2',
            type: 'gemini',
            timestamp: '2026-01-01T00:00:10.000Z',
            content: [
              { text: 'Checking ocean.' },
              {
                functionCall: {
                  id: 'modern-1',
                  name: 'lookup_color',
                  args: { key: 'ocean' },
                },
              },
            ],
            toolCalls: [
              {
                id: 'modern-1',
                name: 'lookup_color',
                args: { key: 'ocean' },
                status: CoreToolCallStatus.Success,
                timestamp: '2026-01-01T00:00:11.000Z',
                result: [
                  {
                    functionResponse: {
                      id: 'modern-1',
                      name: 'lookup_color',
                      response: { output: 'teal' },
                    },
                  },
                ],
              },
            ],
          },
          {
            id: 'msg-3',
            type: 'user',
            timestamp: '2026-01-01T00:00:12.000Z',
            content: [
              {
                functionResponse: {
                  id: 'modern-1',
                  name: 'lookup_color',
                  response: { output: 'teal' },
                },
              },
            ],
          },
          {
            id: 'msg-4',
            type: 'gemini',
            timestamp: '2026-01-01T00:01:00.000Z',
            content: 'Ocean is teal.',
          },
        ],
      }),
      async ({ captureTranscript }) => {
        const transcript = await captureTranscript();
        const { calls, responses } = countToolParts(transcript);

        expect(calls.get('modern-1')).toBe(1);
        expect(responses.get('modern-1')).toBe(1);
        expect(transcript.map((turn) => turn.role)).toEqual([
          'user',
          'model',
          'user',
          'model',
        ]);
        expect(extractConversationTexts(transcript)).toEqual([
          ['Look up ocean color.'],
          ['Checking ocean.'],
          [],
          ['Ocean is teal.'],
        ]);
      },
    );
  }, 30000);

  it('preserves text-only recordings in order on disk resume', async () => {
    const sessionId = 'text-only-session-id';
    await withRecordedSession(
      (projectHash) => ({
        sessionId,
        projectHash,
        startTime: '2026-01-01T00:00:00.000Z',
        lastUpdated: '2026-01-01T00:02:00.000Z',
        messages: [
          {
            id: 'msg-1',
            type: 'user',
            timestamp: '2026-01-01T00:00:00.000Z',
            content: 'First prompt',
          },
          {
            id: 'msg-2',
            type: 'gemini',
            timestamp: '2026-01-01T00:00:10.000Z',
            content: 'First reply',
          },
          {
            id: 'msg-3',
            type: 'user',
            timestamp: '2026-01-01T00:01:00.000Z',
            content: 'Second prompt',
          },
          {
            id: 'msg-4',
            type: 'gemini',
            timestamp: '2026-01-01T00:01:10.000Z',
            content: 'Second reply',
          },
        ],
      }),
      async ({ captureTranscript }) => {
        const transcript = await captureTranscript();
        const { calls, responses } = countToolParts(transcript);

        expect(calls.size).toBe(0);
        expect(responses.size).toBe(0);
        expect(transcript.map((turn) => turn.role)).toEqual([
          'user',
          'model',
          'user',
          'model',
        ]);
        expect(extractConversationTexts(transcript)).toEqual([
          ['First prompt'],
          ['First reply'],
          ['Second prompt'],
          ['Second reply'],
        ]);
      },
    );
  }, 30000);
});
