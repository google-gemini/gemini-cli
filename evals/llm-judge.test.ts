/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { BaseLlmClient } from '@google/gemini-cli-core';
import { LLMJudge } from './llm-judge.js';

function createMockLlmClient(responses: Array<string | Error>): BaseLlmClient {
  let callIndex = 0;
  return {
    generateContent: vi.fn(async () => {
      const next = responses[callIndex] ?? responses[responses.length - 1];
      callIndex++;
      if (next instanceof Error) {
        throw next;
      }
      return {
        candidates: [{ content: { parts: [{ text: next }] } }],
      };
    }),
  } as unknown as BaseLlmClient;
}

describe('LLMJudge', () => {
  it('parses direct YES and NO responses with optional punctuation', async () => {
    const yesJudge = new LLMJudge(createMockLlmClient(['YES.']));
    await expect(yesJudge.judgeYesNo('Did it pass?')).resolves.toMatchObject({
      verdict: true,
      votes: { yes: 1, no: 0, other: 0 },
    });

    const noJudge = new LLMJudge(createMockLlmClient(['no!']));
    await expect(noJudge.judgeYesNo('Did it pass?')).resolves.toMatchObject({
      verdict: false,
      votes: { yes: 0, no: 1, other: 0 },
    });
  });

  it('does not misclassify negated or conflicting suffix responses as YES', async () => {
    const judge = new LLMJudge(
      createMockLlmClient(['NO, the answer is not YES']),
    );
    await expect(judge.judgeYesNo('Did it pass?')).resolves.toMatchObject({
      verdict: false,
      votes: { yes: 0, no: 1, other: 0 },
    });
  });

  it('treats standalone "NOT YES" and "NOT NO" responses as OTHER', async () => {
    const notYesJudge = new LLMJudge(
      createMockLlmClient(['The answer is not YES']),
    );
    await expect(notYesJudge.judgeYesNo('Did it pass?')).resolves.toMatchObject(
      {
        verdict: false,
        votes: { yes: 0, no: 0, other: 1 },
      },
    );

    const notNoJudge = new LLMJudge(
      createMockLlmClient(['The answer is not NO']),
    );
    await expect(notNoJudge.judgeYesNo('Did it pass?')).resolves.toMatchObject({
      verdict: false,
      votes: { yes: 0, no: 0, other: 1 },
    });
  });

  it('treats API error responses containing "NO" as OTHER instead of a NO vote', async () => {
    const judge = new LLMJudge(
      createMockLlmClient([new Error('NO candidates returned')]),
    );
    await expect(judge.judgeYesNo('Did it pass?')).resolves.toMatchObject({
      verdict: false,
      votes: { yes: 0, no: 0, other: 1 },
    });
  });

  it('treats empty model responses as OTHER instead of a NO vote', async () => {
    const judge = new LLMJudge(createMockLlmClient(['']));
    await expect(judge.judgeYesNo('Did it pass?')).resolves.toMatchObject({
      verdict: false,
      votes: { yes: 0, no: 0, other: 1 },
    });
  });

  it('computes majority vote across selfConsistencyRuns without letting errors count as NO', async () => {
    const judge = new LLMJudge(
      createMockLlmClient([
        'YES',
        new Error('no quota remaining'),
        'The answer is YES.',
      ]),
    );
    await expect(
      judge.judgeYesNo('Did it pass?', { selfConsistencyRuns: 3 }),
    ).resolves.toMatchObject({
      verdict: true,
      votes: { yes: 2, no: 0, other: 1 },
    });
  });
});
