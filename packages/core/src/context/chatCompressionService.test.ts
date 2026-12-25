/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ChatCompressionService,
  calculateHistoryByteSize,
  findCompressSplitPoint,
  modelStringToModelConfigAlias,
  collapseOlderFunctionResponses,
  RECENT_TURNS_PROTECTED,
} from './chatCompressionService.js';
import type { Content, GenerateContentResponse, Part } from '@google/genai';
import { CompressionStatus } from '../core/turn.js';
import type { BaseLlmClient } from '../core/baseLlmClient.js';
import type { GeminiChat } from '../core/geminiChat.js';
import type { Config } from '../config/config.js';
import * as fileUtils from '../utils/fileUtils.js';
import { getInitialChatHistory } from '../utils/environmentContext.js';

const { TOOL_OUTPUTS_DIR } = fileUtils;
import * as tokenCalculation from '../utils/tokenCalculation.js';
import { tokenLimit } from '../core/tokenLimits.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

vi.mock('../telemetry/loggers.js');
vi.mock('../utils/environmentContext.js');
vi.mock('../core/tokenLimits.js');

describe('findCompressSplitPoint', () => {
  it('should throw an error for non-positive numbers', () => {
    expect(() => findCompressSplitPoint([], 0)).toThrow(
      'Fraction must be between 0 and 1',
    );
  });

  it('should throw an error for a fraction greater than or equal to 1', () => {
    expect(() => findCompressSplitPoint([], 1)).toThrow(
      'Fraction must be between 0 and 1',
    );
  });

  it('should handle an empty history', () => {
    expect(findCompressSplitPoint([], 0.5)).toBe(0);
  });

  it('should handle a fraction in the middle', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'This is the first message.' }] }, // JSON length: 66 (19%)
      { role: 'model', parts: [{ text: 'This is the second message.' }] }, // JSON length: 68 (40%)
      { role: 'user', parts: [{ text: 'This is the third message.' }] }, // JSON length: 66 (60%)
      { role: 'model', parts: [{ text: 'This is the fourth message.' }] }, // JSON length: 68 (80%)
      { role: 'user', parts: [{ text: 'This is the fifth message.' }] }, // JSON length: 65 (100%)
    ];
    expect(findCompressSplitPoint(history, 0.5)).toBe(4);
  });

  it('should handle a fraction of last index', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'This is the first message.' }] }, // JSON length: 66 (19%)
      { role: 'model', parts: [{ text: 'This is the second message.' }] }, // JSON length: 68 (40%)
      { role: 'user', parts: [{ text: 'This is the third message.' }] }, // JSON length: 66 (60%)
      { role: 'model', parts: [{ text: 'This is the fourth message.' }] }, // JSON length: 68 (80%)
      { role: 'user', parts: [{ text: 'This is the fifth message.' }] }, // JSON length: 65 (100%)
    ];
    expect(findCompressSplitPoint(history, 0.9)).toBe(4);
  });

  it('should handle a fraction of after last index', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'This is the first message.' }] }, // JSON length: 66 (24%)
      { role: 'model', parts: [{ text: 'This is the second message.' }] }, // JSON length: 68 (50%)
      { role: 'user', parts: [{ text: 'This is the third message.' }] }, // JSON length: 66 (74%)
      { role: 'model', parts: [{ text: 'This is the fourth message.' }] }, // JSON length: 68 (100%)
    ];
    expect(findCompressSplitPoint(history, 0.8)).toBe(4);
  });

  it('should return earlier splitpoint if no valid ones are after threshold', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'This is the first message.' }] },
      { role: 'model', parts: [{ text: 'This is the second message.' }] },
      { role: 'user', parts: [{ text: 'This is the third message.' }] },
      { role: 'model', parts: [{ functionCall: { name: 'foo', args: {} } }] },
    ];
    // Can't return 4 because the previous item has a function call.
    expect(findCompressSplitPoint(history, 0.99)).toBe(2);
  });

  it('should handle a history with only one item', () => {
    const historyWithEmptyParts: Content[] = [
      { role: 'user', parts: [{ text: 'Message 1' }] },
    ];
    expect(findCompressSplitPoint(historyWithEmptyParts, 0.5)).toBe(0);
  });

  it('should handle history with weird parts', () => {
    const historyWithEmptyParts: Content[] = [
      { role: 'user', parts: [{ text: 'Message 1' }] },
      {
        role: 'model',
        parts: [{ fileData: { fileUri: 'derp', mimeType: 'text/plain' } }],
      },
      { role: 'user', parts: [{ text: 'Message 2' }] },
    ];
    expect(findCompressSplitPoint(historyWithEmptyParts, 0.5)).toBe(2);
  });

  it('should split on a model(functionCall) boundary after a functionResponse in a single-user-turn tool loop', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'Refactor the repository.' }] },
    ];
    for (let i = 1; i <= 5; i++) {
      history.push({
        role: 'model',
        parts: [
          {
            functionCall: {
              id: `call_${i}`,
              name: 'run_shell_command',
              args: { cmd: `step ${i}` },
            },
          },
        ],
      });
      history.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: `call_${i}`,
              name: 'run_shell_command',
              response: { output: 'ok'.repeat(50) },
            },
          },
        ],
      });
    }

    const splitPoint = findCompressSplitPoint(history, 0.7);
    expect(splitPoint).toBeGreaterThan(0);
    expect(history[splitPoint].role).toBe('model');
    expect(
      history[splitPoint].parts?.some((part) => !!part.functionCall),
    ).toBe(true);
    expect(history[splitPoint - 1].role).toBe('user');
    expect(
      history[splitPoint - 1].parts?.some((part) => !!part.functionResponse),
    ).toBe(true);
  });

  it('should return 0 for a single-user-turn loop with only one call/response pair', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'Run one tool.' }] },
      {
        role: 'model',
        parts: [{ functionCall: { name: 'foo', args: {} } }],
      },
      {
        role: 'user',
        parts: [{ functionResponse: { name: 'foo', response: { ok: true } } }],
      },
    ];
    expect(findCompressSplitPoint(history, 0.7)).toBe(0);
  });
});

describe('modelStringToModelConfigAlias', () => {
  it('should return the default model for unexpected aliases', () => {
    expect(modelStringToModelConfigAlias('gemini-flash-flash')).toBe(
      'chat-compression-default',
    );
  });

  it('should handle valid names', () => {
    expect(modelStringToModelConfigAlias('gemini-3-pro-preview')).toBe(
      'chat-compression-3-pro',
    );
    expect(modelStringToModelConfigAlias('gemini-2.5-pro')).toBe(
      'chat-compression-2.5-pro',
    );
    expect(modelStringToModelConfigAlias('gemini-2.5-flash')).toBe(
      'chat-compression-2.5-flash',
    );
    expect(modelStringToModelConfigAlias('gemini-2.5-flash-lite')).toBe(
      'chat-compression-2.5-flash-lite',
    );
    expect(modelStringToModelConfigAlias('gemini-3.5-flash')).toBe(
      'chat-compression-3-flash',
    );
    expect(modelStringToModelConfigAlias('gemini-3.8-flash')).toBe(
      'chat-compression-3-flash',
    );
    expect(modelStringToModelConfigAlias('gemini-3-flash')).toBe(
      'chat-compression-3-flash',
    );
    expect(modelStringToModelConfigAlias('gemini-3.1-flash-lite')).toBe(
      'chat-compression-3.1-flash-lite',
    );
    expect(modelStringToModelConfigAlias('gemini-3.5-flash-lite')).toBe(
      'chat-compression-3.1-flash-lite',
    );
  });
});

describe('ChatCompressionService', () => {
  let service: ChatCompressionService;
  let mockChat: GeminiChat;
  let mockConfig: Config;
  let testTempDir: string;
  const mockModel = 'gemini-2.5-pro';
  const mockPromptId = 'test-prompt-id';

  beforeEach(() => {
    testTempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'chat-compression-test-'),
    );
    service = new ChatCompressionService();
    mockChat = {
      getHistory: vi.fn(),
      getLastPromptTokenCount: vi.fn().mockReturnValue(500),
    } as unknown as GeminiChat;

    const mockGenerateContent = vi
      .fn()
      .mockResolvedValueOnce({
        candidates: [
          {
            content: {
              parts: [{ text: 'Initial Summary' }],
            },
          },
        ],
      } as unknown as GenerateContentResponse)
      .mockResolvedValueOnce({
        candidates: [
          {
            content: {
              parts: [{ text: 'Verified Summary' }],
            },
          },
        ],
      } as unknown as GenerateContentResponse);

    mockConfig = {
      get config() {
        return this;
      },
      getCompressionThreshold: vi.fn(),
      getBaseLlmClient: vi.fn().mockReturnValue({
        generateContent: mockGenerateContent,
      }),
      isInteractive: vi.fn().mockReturnValue(false),
      getActiveModel: vi.fn().mockReturnValue(mockModel),
      getContentGenerator: vi.fn().mockReturnValue({
        countTokens: vi.fn().mockResolvedValue({ totalTokens: 100 }),
      }),
      getEnableHooks: vi.fn().mockReturnValue(false),
      getMessageBus: vi.fn().mockReturnValue(undefined),
      getHookSystem: () => undefined,
      getNextCompressionTruncationId: vi.fn().mockReturnValue(1),
      getTruncateToolOutputThreshold: vi.fn().mockReturnValue(40000),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue(testTempDir),
      },
      getApprovedPlanPath: vi.fn().mockReturnValue('/path/to/plan.md'),
    } as unknown as Config;

    vi.mocked(getInitialChatHistory).mockImplementation(
      async (_config, extraHistory) => (extraHistory ? [...extraHistory] : []),
    );
    vi.mocked(tokenLimit).mockReturnValue(1_000_000);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (fs.existsSync(testTempDir)) {
      fs.rmSync(testTempDir, { recursive: true, force: true });
    }
  });

  it('should return NOOP if history is empty', async () => {
    vi.mocked(mockChat.getHistory).mockReturnValue([]);
    const result = await service.compress(
      mockChat,
      mockPromptId,
      false,
      mockModel,
      mockConfig,
      false,
    );
    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(result.newHistory).toBeNull();
  });

  it('should return NOOP if previously failed and not forced', async () => {
    vi.mocked(mockChat.getHistory).mockReturnValue([
      { role: 'user', parts: [{ text: 'hi' }] },
    ]);
    const result = await service.compress(
      mockChat,
      mockPromptId,
      false,
      mockModel,
      mockConfig,
      false,
    );
    // It should now attempt compression even if previously failed (logic removed)
    // But since history is small, it will be NOOP due to threshold
    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(result.newHistory).toBeNull();
  });

  it('should return NOOP if under token threshold and not forced', async () => {
    vi.mocked(mockChat.getHistory).mockReturnValue([
      { role: 'user', parts: [{ text: 'hi' }] },
    ]);
    vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(600);
    vi.mocked(tokenLimit).mockReturnValue(1000);
    // Threshold is 0.5 * 1000 = 500. 600 > 500, so it SHOULD compress.
    // Wait, the default threshold is 0.5.
    // Let's set it explicitly.
    vi.mocked(mockConfig.getCompressionThreshold).mockResolvedValue(0.7);
    // 600 < 700, so NOOP.

    const result = await service.compress(
      mockChat,
      mockPromptId,
      false,
      mockModel,
      mockConfig,
      false,
    );
    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(result.newHistory).toBeNull();
  });

  it('should compress a single-user-turn multi-tool loop while preserving strict user/model alternation', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'Refactor the entire repository.' }] },
    ];
    for (let i = 1; i <= 5; i++) {
      history.push({
        role: 'model',
        parts: [
          {
            functionCall: {
              id: `call_${i}`,
              name: 'run_shell_command',
              args: { cmd: `step ${i}` },
            },
          },
        ],
      });
      history.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: `call_${i}`,
              name: 'run_shell_command',
              response: { output: `output_${i}` },
            },
          },
        ],
      });
    }

    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(800);
    vi.mocked(tokenLimit).mockReturnValue(1000);
    vi.mocked(mockConfig.getCompressionThreshold).mockResolvedValue(0.5);

    const result = await service.compress(
      mockChat,
      mockPromptId,
      false,
      mockModel,
      mockConfig,
      false,
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory).not.toBeNull();
    const newHistory = result.newHistory!;
    expect(newHistory[0].role).toBe('user');
    expect(newHistory[0].parts?.[0].text).toBe('Verified Summary');
    expect(newHistory[1].role).toBe('model');
    expect(newHistory[1].parts?.some((p) => !!p.functionCall)).toBe(true);
    for (let i = 1; i < newHistory.length; i++) {
      expect(newHistory[i].role).not.toBe(newHistory[i - 1].role);
    }
  });

  it('should return CONTENT_TRUNCATED instead of NOOP when splitPoint is 0 and truncation reduced tokens', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'Run one tool.' }] },
      {
        role: 'model',
        parts: [{ functionCall: { id: 'call_1', name: 'shell', args: {} } }],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call_1',
              name: 'shell',
              response: { output: 'ok' },
            },
          },
        ],
      },
    ];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(10_000);
    vi.mocked(tokenLimit).mockReturnValue(1_000_000);

    const result = await service.compress(
      mockChat,
      mockPromptId,
      true,
      mockModel,
      mockConfig,
      false,
    );

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.CONTENT_TRUNCATED,
    );
    expect(result.newHistory).not.toBeNull();
    expect(result.info.newTokenCount).toBeLessThan(
      result.info.originalTokenCount,
    );
  });

  it('should compress if over token threshold with verification turn', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'msg1' }] },
      { role: 'model', parts: [{ text: 'msg2' }] },
      { role: 'user', parts: [{ text: 'msg3' }] },
      { role: 'model', parts: [{ text: 'msg4' }] },
    ];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(600000);
    // 600k > 500k (0.5 * 1M), so should compress.

    const result = await service.compress(
      mockChat,
      mockPromptId,
      false,
      mockModel,
      mockConfig,
      false,
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory).not.toBeNull();
    // It should contain the final verified summary
    expect(result.newHistory![0].parts![0].text).toBe('Verified Summary');
    expect(mockConfig.getBaseLlmClient().generateContent).toHaveBeenCalledTimes(
      2,
    );
  });

  it('should fall back to initial summary if verification response is empty', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'msg1' }] },
      { role: 'model', parts: [{ text: 'msg2' }] },
    ];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(600000);

    // Completely override the LLM client for this test to avoid conflicting with beforeEach mocks
    const mockLlmClient = {
      generateContent: vi
        .fn()
        .mockResolvedValueOnce({
          candidates: [{ content: { parts: [{ text: 'Initial Summary' }] } }],
        } as unknown as GenerateContentResponse)
        .mockResolvedValueOnce({
          candidates: [{ content: { parts: [{ text: '   ' }] } }],
        } as unknown as GenerateContentResponse),
    };
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue(
      mockLlmClient as unknown as BaseLlmClient,
    );

    const result = await service.compress(
      mockChat,
      mockPromptId,
      false,
      mockModel,
      mockConfig,
      false,
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory![0].parts![0].text).toBe('Initial Summary');
  });

  it('should use anchored instruction when a previous snapshot is present', async () => {
    const history: Content[] = [
      {
        role: 'user',
        parts: [{ text: '<state_snapshot>old</state_snapshot>' }],
      },
      { role: 'model', parts: [{ text: 'msg2' }] },
      { role: 'user', parts: [{ text: 'msg3' }] },
      { role: 'model', parts: [{ text: 'msg4' }] },
    ];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(800);
    vi.mocked(tokenLimit).mockReturnValue(1000);

    await service.compress(
      mockChat,
      mockPromptId,
      false,
      mockModel,
      mockConfig,
      false,
    );

    const firstCall = vi.mocked(mockConfig.getBaseLlmClient().generateContent)
      .mock.calls[0][0];
    const lastContent = firstCall.contents?.[firstCall.contents.length - 1];
    expect(lastContent?.parts?.[0].text).toContain(
      'A previous <state_snapshot> exists',
    );
  });

  it('should include the approved plan path in the system instruction', async () => {
    const planPath = '/custom/plan/path.md';
    vi.mocked(mockConfig.getApprovedPlanPath).mockReturnValue(planPath);
    vi.mocked(mockConfig.getActiveModel).mockReturnValue(
      'gemini-3.1-pro-preview',
    );

    const history: Content[] = [
      { role: 'user', parts: [{ text: 'msg1' }] },
      { role: 'model', parts: [{ text: 'msg2' }] },
    ];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(600000);

    await service.compress(
      mockChat,
      mockPromptId,
      false,
      mockModel,
      mockConfig,
      false,
    );

    const firstCallText = (
      vi.mocked(mockConfig.getBaseLlmClient().generateContent).mock.calls[0][0]
        .systemInstruction as Part
    ).text;
    expect(firstCallText).toContain('### APPROVED PLAN PRESERVATION');
    expect(firstCallText).toContain(planPath);
  });

  it('should not include the approved plan section if no approved plan path exists', async () => {
    vi.mocked(mockConfig.getApprovedPlanPath).mockReturnValue(undefined);

    const history: Content[] = [
      { role: 'user', parts: [{ text: 'msg1' }] },
      { role: 'model', parts: [{ text: 'msg2' }] },
    ];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(600000);

    await service.compress(
      mockChat,
      mockPromptId,
      false,
      mockModel,
      mockConfig,
      false,
    );

    const firstCallText = (
      vi.mocked(mockConfig.getBaseLlmClient().generateContent).mock.calls[0][0]
        .systemInstruction as Part
    ).text;
    expect(firstCallText).not.toContain('### APPROVED PLAN PRESERVATION');
  });

  it('should force compress even if under threshold', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'msg1' }] },
      { role: 'model', parts: [{ text: 'msg2' }] },
      { role: 'user', parts: [{ text: 'msg3' }] },
      { role: 'model', parts: [{ text: 'msg4' }] },
    ];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(100);

    const result = await service.compress(
      mockChat,
      mockPromptId,
      true, // forced
      mockModel,
      mockConfig,
      false,
    );

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory).not.toBeNull();
  });

  it('should return FAILED if new token count is inflated', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'msg1' }] },
      { role: 'model', parts: [{ text: 'msg2' }] },
    ];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(100);

    const longSummary = 'a'.repeat(1000); // Long summary to inflate token count
    vi.mocked(mockConfig.getBaseLlmClient().generateContent).mockResolvedValue({
      candidates: [
        {
          content: {
            parts: [{ text: longSummary }],
          },
        },
      ],
    } as unknown as GenerateContentResponse);

    // Inflate the token count by spying on calculateRequestTokenCount
    vi.spyOn(tokenCalculation, 'calculateRequestTokenCount').mockResolvedValue(
      10000,
    );

    const result = await service.compress(
      mockChat,
      mockPromptId,
      true,
      mockModel,
      mockConfig,
      false,
    );

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
    );
    expect(result.newHistory).toBeNull();
  });

  it('should return COMPRESSION_FAILED_EMPTY_SUMMARY if summary is empty', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'msg1' }] },
      { role: 'model', parts: [{ text: 'msg2' }] },
    ];
    vi.mocked(mockChat.getHistory).mockReturnValue(history);
    vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(800);
    vi.mocked(tokenLimit).mockReturnValue(1000);

    // Completely override the LLM client for this test
    const mockLlmClient = {
      generateContent: vi.fn().mockResolvedValue({
        candidates: [
          {
            content: {
              parts: [{ text: '   ' }],
            },
          },
        ],
      } as unknown as GenerateContentResponse),
    };
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue(
      mockLlmClient as unknown as BaseLlmClient,
    );

    const result = await service.compress(
      mockChat,
      mockPromptId,
      false,
      mockModel,
      mockConfig,
      false,
    );

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
    expect(result.newHistory).toBeNull();
  });

  describe('Reverse Token Budget Truncation', () => {
    it('should truncate older function responses when budget is exceeded', async () => {
      vi.mocked(mockConfig.getCompressionThreshold).mockResolvedValue(0.5);
      vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(600000);

      // Large response part that exceeds budget (40k tokens).
      // Heuristic is roughly chars / 4, so 170k chars should exceed it.
      const largeResponse = 'a'.repeat(170000);

      const history: Content[] = [
        { role: 'user', parts: [{ text: 'old msg' }] },
        { role: 'model', parts: [{ text: 'old resp' }] },
        // History to keep
        { role: 'user', parts: [{ text: 'msg 1' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'grep',
                response: { content: largeResponse },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'resp 2' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'grep',
                response: { content: largeResponse },
              },
            },
          ],
        },
      ];

      vi.mocked(mockChat.getHistory).mockReturnValue(history);

      const result = await service.compress(
        mockChat,
        mockPromptId,
        true,
        mockModel,
        mockConfig,
        false,
      );

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);

      // Verify the new history contains the truncated message
      const keptHistory = result.newHistory!.slice(2); // After summary and 'Got it'
      const truncatedPart = keptHistory[1].parts![0].functionResponse;
      expect(truncatedPart?.response?.['output']).toContain(
        'Output too large.',
      );

      // Verify a file was actually created in the tool_output subdirectory
      const toolOutputDir = path.join(testTempDir, TOOL_OUTPUTS_DIR);
      const files = fs.readdirSync(toolOutputDir);
      expect(files.length).toBeGreaterThan(0);
      expect(files[0]).toMatch(/grep_.*\.txt/);
    });

    it('should correctly handle massive single-line strings inside JSON by using multi-line Elephant Line logic', async () => {
      vi.mocked(mockConfig.getCompressionThreshold).mockResolvedValue(0.5);
      vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(600000);

      // 170,000 chars on a single line to exceed budget
      const massiveSingleLine = 'a'.repeat(170000);

      const history: Content[] = [
        { role: 'user', parts: [{ text: 'old msg 1' }] },
        { role: 'model', parts: [{ text: 'old resp 1' }] },
        { role: 'user', parts: [{ text: 'old msg 2' }] },
        { role: 'model', parts: [{ text: 'old resp 2' }] },
        { role: 'user', parts: [{ text: 'old msg 3' }] },
        { role: 'model', parts: [{ text: 'old resp 3' }] },
        { role: 'user', parts: [{ text: 'msg 1' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'shell',
                response: { output: massiveSingleLine },
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'shell',
                response: { output: massiveSingleLine },
              },
            },
          ],
        },
      ];

      vi.mocked(mockChat.getHistory).mockReturnValue(history);

      const result = await service.compress(
        mockChat,
        mockPromptId,
        true,
        mockModel,
        mockConfig,
        false,
      );

      // Verify it compressed
      expect(result.newHistory).not.toBeNull();
      // Find the shell response in the kept history (the older one was truncated)
      const keptHistory = result.newHistory!.slice(2); // after summary and 'Got it'
      const shellResponse = keptHistory.find(
        (h) =>
          h.parts?.some((p) => p.functionResponse?.name === 'shell') &&
          (h.parts?.[0].functionResponse?.response?.['output'] as string)
            ?.length < 100000,
      );
      const truncatedPart = shellResponse!.parts![0].functionResponse;
      const content = truncatedPart?.response?.['output'] as string;

      // DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD = 40000 -> head=8000 (20%), tail=32000 (80%)
      expect(content).toContain(
        'Showing first 8,000 and last 32,000 characters',
      );
    });

    it('should use character-based truncation for massive single-line raw strings', async () => {
      vi.mocked(mockConfig.getCompressionThreshold).mockResolvedValue(0.5);
      vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(600000);

      const massiveRawString = 'c'.repeat(170000);

      const history: Content[] = [
        { role: 'user', parts: [{ text: 'old msg 1' }] },
        { role: 'model', parts: [{ text: 'old resp 1' }] },
        { role: 'user', parts: [{ text: 'old msg 2' }] },
        { role: 'model', parts: [{ text: 'old resp 2' }] },
        { role: 'user', parts: [{ text: 'msg 1' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'raw_tool',
                response: { content: massiveRawString },
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'raw_tool',
                response: { content: massiveRawString },
              },
            },
          ],
        },
      ];

      vi.mocked(mockChat.getHistory).mockReturnValue(history);

      const result = await service.compress(
        mockChat,
        mockPromptId,
        true,
        mockModel,
        mockConfig,
        false,
      );

      expect(result.newHistory).not.toBeNull();
      const keptHistory = result.newHistory!.slice(2);
      const rawResponse = keptHistory.find(
        (h) =>
          h.parts?.some((p) => p.functionResponse?.name === 'raw_tool') &&
          (h.parts?.[0].functionResponse?.response?.['output'] as string)
            ?.length < 100000,
      );
      const truncatedPart = rawResponse!.parts![0].functionResponse;
      const content = truncatedPart?.response?.['output'] as string;

      // DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD = 40000 -> head=8000 (20%), tail=32000 (80%)
      expect(content).toContain(
        'Showing first 8,000 and last 32,000 characters',
      );
    });

    it('should fallback to original content and still update budget if truncation fails', async () => {
      vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(600000);

      const largeResponse = 'd'.repeat(170000);
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'old msg 1' }] },
        { role: 'model', parts: [{ text: 'old resp 1' }] },
        { role: 'user', parts: [{ text: 'old msg 2' }] },
        { role: 'model', parts: [{ text: 'old resp 2' }] },
        { role: 'user', parts: [{ text: 'msg 1' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'grep',
                response: { content: largeResponse },
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'grep',
                response: { content: largeResponse },
              },
            },
          ],
        },
      ];

      vi.mocked(mockChat.getHistory).mockReturnValue(history);

      // Simulate failure in saving the truncated output
      vi.spyOn(fileUtils, 'saveTruncatedToolOutput').mockRejectedValue(
        new Error('Disk Full'),
      );

      const result = await service.compress(
        mockChat,
        mockPromptId,
        true,
        mockModel,
        mockConfig,
        false,
      );

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);

      // Verify the new history contains the ORIGINAL message (not truncated)
      const keptHistory = result.newHistory!.slice(2);
      const toolResponseTurn = keptHistory.find((h) =>
        h.parts?.some((p) => p.functionResponse?.name === 'grep'),
      );
      const preservedPart = toolResponseTurn!.parts![0].functionResponse;
      expect(preservedPart?.response).toEqual({ content: largeResponse });
    });

    it('should use high-fidelity original history for summarization when under the limit, but truncated version for active window', async () => {
      // Large response in the "to compress" section (first message)
      // 300,000 chars is ~75k tokens, well under the 1,000,000 summarizer limit.
      const massiveText = 'a'.repeat(300000);
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'grep',
                response: { content: massiveText },
              },
            },
          ],
        },
        // More history to ensure the first message is in the "to compress" group
        { role: 'user', parts: [{ text: 'msg 2' }] },
        { role: 'model', parts: [{ text: 'resp 2' }] },
        { role: 'user', parts: [{ text: 'preserved msg' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'massive_preserved',
                response: { content: massiveText },
              },
            },
          ],
        },
      ];

      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(mockChat.getLastPromptTokenCount).mockReturnValue(600000);
      vi.mocked(tokenLimit).mockReturnValue(1_000_000);

      const result = await service.compress(
        mockChat,
        mockPromptId,
        true,
        mockModel,
        mockConfig,
        false,
      );

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);

      // 1. Verify that the summary was generated from the ORIGINAL high-fidelity history
      const generateContentCall = vi.mocked(
        mockConfig.getBaseLlmClient().generateContent,
      ).mock.calls[0][0];
      const historySentToSummarizer = generateContentCall.contents;

      const summarizerGrepResponse =
        historySentToSummarizer[0].parts![0].functionResponse;
      // Should be original content because total tokens < 1M
      expect(summarizerGrepResponse?.response).toEqual({
        content: massiveText,
      });

      // 2. Verify that the PRESERVED history (the active window) IS truncated
      const keptHistory = result.newHistory!.slice(2); // Skip summary + ack
      const preservedToolTurn = keptHistory.find((h) =>
        h.parts?.some((p) => p.functionResponse?.name === 'massive_preserved'),
      );
      const preservedPart = preservedToolTurn!.parts![0].functionResponse;
      expect(preservedPart?.response?.['output']).toContain(
        'Output too large.',
      );
    });

    it('should fall back to truncated history for summarization when original is massive (>1M tokens)', async () => {
      // 5,000,000 chars is ~1.25M tokens, exceeding the 1M limit.
      const superMassiveText = 'a'.repeat(5000000);
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'grep',
                response: { content: superMassiveText },
              },
            },
          ],
        },
        { role: 'user', parts: [{ text: 'msg 2' }] },
        { role: 'model', parts: [{ text: 'resp 2' }] },
      ];

      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(tokenLimit).mockReturnValue(1_000_000);

      const result = await service.compress(
        mockChat,
        mockPromptId,
        true,
        mockModel,
        mockConfig,
        false,
      );

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);

      // Verify that the summary was generated from the TRUNCATED history
      const generateContentCall = vi.mocked(
        mockConfig.getBaseLlmClient().generateContent,
      ).mock.calls[0][0];
      const historySentToSummarizer = generateContentCall.contents;

      const summarizerGrepResponse =
        historySentToSummarizer[0].parts![0].functionResponse;
      // Should be truncated because original > 1M tokens
      expect(summarizerGrepResponse?.response?.['output']).toContain(
        'Output too large.',
      );
    });
  });

  describe('collapseOlderFunctionResponses', () => {
    const createRecentToolTurns = (
      count = RECENT_TURNS_PROTECTED,
    ): Content[] => {
      const turns: Content[] = [];
      for (let i = 1; i <= count; i++) {
        turns.push(
          {
            role: 'model',
            parts: [{ text: `Intermediate model response ${i}` }],
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'shell',
                  response: { output: `Recent tool response ${i}` },
                },
              },
            ],
          },
        );
      }
      return turns;
    };

    const olderTurn = (
      output: string,
      parts: NonNullable<Content['parts']> = [],
    ): Content => ({
      role: 'user',
      parts: [
        { functionResponse: { name: 'shell', response: { output } } },
        ...parts,
      ],
    });

    const marker = (bytes: number) =>
      `\n... [Tool output collapsed from previous turn: ${bytes} bytes omitted to conserve memory] ...`;
    const outputOf = (turn: Content) =>
      String(turn.parts?.[0]?.functionResponse?.response?.['output']);

    it.each([
      ['default budget', 'a'.repeat(10826), undefined],
      ['custom budget', 'a'.repeat(10000), 512],
      ['UTF-8 emoji', '🔥'.repeat(3000), 512],
      [
        'large output ending in marker text',
        'a'.repeat(10240) + marker(123),
        undefined,
      ],
    ] as const)(
      'issue #30537 keeps collapsed output stable for %s',
      (_label, output, budget) => {
        const history = [olderTurn(output), ...createRecentToolTurns()];
        const h1 = collapseOlderFunctionResponses(history, budget);
        const h2 = collapseOlderFunctionResponses(h1, budget);
        expect(h1).not.toBe(history);
        expect(h2).toBe(h1);
        expect(Buffer.byteLength(outputOf(h1[0]), 'utf8')).toBeLessThanOrEqual(
          budget ?? 2048,
        );
      },
    );

    it('issue #30537 preserves an existing legacy preview', () => {
      const history = [
        olderTurn('a'.repeat(2048) + marker(8778)),
        ...createRecentToolTurns(),
      ];
      const result = collapseOlderFunctionResponses(history);
      expect(result).toBe(history);
    });

    it('issue #30537 collapses a near-budget output ending with a zero-byte marker', () => {
      const history = [
        olderTurn('a'.repeat(2048) + marker(0)),
        ...createRecentToolTurns(),
      ];
      const h1 = collapseOlderFunctionResponses(history);
      const h2 = collapseOlderFunctionResponses(h1);
      expect(h1).not.toBe(history);
      expect(h2).toBe(h1);
      expect(Buffer.byteLength(outputOf(h1[0]), 'utf8')).toBeLessThanOrEqual(
        2048,
      );
    });

    it.each([0, 32])(
      'issue #30537 keeps marker-only collapse stable and avoids growing short outputs at budget %i',
      (budget) => {
        const longHistory = [
          olderTurn('a'.repeat(10000)),
          ...createRecentToolTurns(),
        ];
        const h1 = collapseOlderFunctionResponses(longHistory, budget);
        expect(outputOf(h1[0])).toBe(marker(10000));
        expect(collapseOlderFunctionResponses(h1, budget)).toBe(h1);

        const shortHistory = [
          olderTurn('a'.repeat(40)),
          ...createRecentToolTurns(),
        ];
        expect(collapseOlderFunctionResponses(shortHistory, budget)).toBe(
          shortHistory,
        );
      },
    );

    const batchOptions = { minReclaimableBytes: 128 * 1024 };

    it('issue #30537 batches eligible turns once enough bytes can be reclaimed', () => {
      const small = olderTurn('a'.repeat(4096));
      const recent = createRecentToolTurns();
      const below = [small, ...recent];
      const unchanged = collapseOlderFunctionResponses(below, batchOptions);
      expect(unchanged).toBe(below);

      const large = olderTurn(
        'b'.repeat(batchOptions.minReclaimableBytes + 2048),
      );
      const waiting = olderTurn('c'.repeat(4096));
      const history = [small, large, waiting, ...createRecentToolTurns(2)];
      const batch = collapseOlderFunctionResponses(history, batchOptions);
      expect(batch).not.toBe(history);
      expect(batch[0]).not.toBe(small);
      expect(batch[1]).not.toBe(large);
      expect(batch[2]).toBe(waiting);

      const next = [...batch, ...createRecentToolTurns(1)];
      const stable = collapseOlderFunctionResponses(next, batchOptions);
      expect(stable).toBe(next);
    });

    const omittedBinaryBytes = Buffer.byteLength(
      '[Binary content omitted from previous turn to conserve memory]',
      'utf8',
    );

    it.each([
      { location: 'sibling', expectedReclaimed: 4096 - omittedBinaryBytes },
      { location: 'nested', expectedReclaimed: 4096 },
      { location: 'exempt nested', expectedReclaimed: 4096 },
    ] as const)(
      'issue #30537 counts $location binary data toward the batch',
      ({ location, expectedReclaimed }) => {
        const inlineData = { mimeType: 'image/png', data: 'A'.repeat(4096) };
        const turn =
          location === 'sibling'
            ? olderTurn('small', [{ inlineData }])
            : {
                role: 'user',
                parts: [
                  {
                    functionResponse: {
                      name:
                        location === 'exempt nested' ? 'read_file' : 'shell',
                      response: { output: 'small' },
                      parts: [{ inlineData }],
                    },
                  },
                ],
              };
        const history = [turn, ...createRecentToolTurns()];
        expect(
          collapseOlderFunctionResponses(history, {
            minReclaimableBytes: expectedReclaimed + 1,
          }),
        ).toBe(history);

        const batch = collapseOlderFunctionResponses(history, {
          minReclaimableBytes: expectedReclaimed,
        });
        expect(batch).not.toBe(history);
        expect(batch[0].parts?.[1]?.inlineData).toBeUndefined();
        expect(batch[0].parts?.[0]?.functionResponse?.parts).toBeUndefined();
        expect(outputOf(batch[0])).toBe('small');
      },
    );

    it('issue #30537 accounts for net signed delta when a tiny inlineData grows on replacement', () => {
      const history = [
        olderTurn('small', [
          { inlineData: { mimeType: 'image/png', data: 'A' } },
        ]),
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'shell',
                response: { output: 'small' },
                parts: [
                  {
                    inlineData: {
                      mimeType: 'image/png',
                      data: 'B'.repeat(4096),
                    },
                  },
                ],
              },
            },
          ],
        },
        ...createRecentToolTurns(),
      ];
      // 4096 reclaimed from nested parts - (omittedBinaryBytes - 1) bytes growth from 1-byte sibling
      const expectedNet = 4096 - (omittedBinaryBytes - 1);
      expect(
        collapseOlderFunctionResponses(history, {
          minReclaimableBytes: expectedNet + 1,
        }),
      ).toBe(history);
      expect(
        collapseOlderFunctionResponses(history, {
          minReclaimableBytes: expectedNet,
        }),
      ).not.toBe(history);
    });

    it.each(['read_file', 'shell'])(
      'issue #30537 strips and counts nested parts for %s even when functionResponse.response is absent',
      (toolName) => {
        const history: Content[] = [
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: toolName,
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'image/png',
                        data: 'C'.repeat(4096),
                      },
                    },
                  ],
                },
              },
            ],
          },
          ...createRecentToolTurns(),
        ];
        expect(
          collapseOlderFunctionResponses(history, {
            minReclaimableBytes: 4097,
          }),
        ).toBe(history);
        const collapsed = collapseOlderFunctionResponses(history, {
          minReclaimableBytes: 4096,
        });
        expect(collapsed).not.toBe(history);
        expect(
          collapsed[0].parts?.[0]?.functionResponse?.parts,
        ).toBeUndefined();
      },
    );

    it('issue #30537 gates string-only batches by exact calculateHistoryByteSize delta', () => {
      const quoted = '"line"\n'.repeat(1000);
      const history = [olderTurn(quoted), ...createRecentToolTurns()];
      const collapsedImmediate = collapseOlderFunctionResponses(history);
      const exactDelta =
        calculateHistoryByteSize(history) -
        calculateHistoryByteSize(collapsedImmediate);
      expect(
        collapseOlderFunctionResponses(history, {
          minReclaimableBytes: exactDelta + 1,
        }),
      ).toBe(history);
      expect(
        collapseOlderFunctionResponses(history, {
          minReclaimableBytes: exactDelta,
        }),
      ).not.toBe(history);
    });

    it('truncates older responses on valid grapheme boundaries with multi-byte characters and emojis', () => {
      // 🔥 is a 4-byte emoji (\uD83D\uDD25)
      // Romanian diacritics: ă (2 bytes), î (2 bytes), ș (2 bytes), ț (2 bytes), â (2 bytes)
      const diacritics = 'ăîșțâ';
      const emojis = '🔥'.repeat(300);
      const multiBytePayload = `${diacritics} ${emojis} `.repeat(10); // > 12 KB

      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'shell',
                response: { output: multiBytePayload },
              },
            },
          ],
        },
        ...createRecentToolTurns(3),
      ];

      const collapsedHistory = collapseOlderFunctionResponses(history);
      const oldResponse = collapsedHistory[0].parts?.[0]?.functionResponse
        ?.response as {
        output: string;
      };
      expect(oldResponse).toBeDefined();
      expect(oldResponse.output).toContain(
        '[Tool output collapsed from previous turn:',
      );

      // Extract the preview portion before the collapse indicator
      const preview = oldResponse.output.split(
        '\n... [Tool output collapsed',
      )[0];

      // Assert preview does not contain replacement character (\uFFFD)
      expect(preview.includes('\uFFFD')).toBe(false);

      // Assert preview contains no corrupt/unpaired surrogate halves (\uD800–\uDFFF)
      const hasLoneSurrogates =
        /(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(
          preview,
        );
      expect(hasLoneSurrogates).toBe(false);

      // Assert preview is valid UTF-8 roundtrip
      expect(Buffer.from(preview, 'utf8').toString('utf8')).toBe(preview);

      // Assert latest tool turn is preserved untouched
      const latestResponse = collapsedHistory[collapsedHistory.length - 1]
        .parts?.[0]?.functionResponse?.response as {
        output: string;
      };
      expect(latestResponse.output).toBe('Recent tool response 3');
    });

    it('supports custom segmenter and functions identically with reused default segmenter', () => {
      const customSegmenter = new Intl.Segmenter(undefined, {
        granularity: 'grapheme',
      });
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'shell',
                response: { output: 'ABC '.repeat(2000) },
              },
            },
          ],
        },
        ...createRecentToolTurns(3),
      ];

      const resWithCustom = collapseOlderFunctionResponses(
        history,
        2048,
        customSegmenter,
      );
      const resWithDefault = collapseOlderFunctionResponses(history, 2048);

      expect(resWithCustom[0].parts?.[0]?.functionResponse?.response).toEqual(
        resWithDefault[0].parts?.[0]?.functionResponse?.response,
      );
    });

    it('preserves primitive string response type when collapsing older responses', () => {
      const longString = 'output line '.repeat(1000);
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'rawTool',
                response: longString as unknown as Record<string, unknown>,
              },
            },
          ],
        },
        ...createRecentToolTurns(3),
      ];

      const collapsed = collapseOlderFunctionResponses(history, 512);
      const resp = collapsed[0].parts?.[0]?.functionResponse?.response;
      expect(typeof resp).toBe('string');
      expect(
        (resp as unknown as string).includes(
          '[Tool output collapsed from previous turn:',
        ),
      ).toBe(true);
    });

    it('recursively collapses custom keys (stdout, stderr, logs, nested objects) in older responses while leaving latest turn intact', () => {
      const largeStdout = 'stdout line\n'.repeat(500);
      const largeStderr = 'stderr error\n'.repeat(500);
      const largeLog = 'log trace\n'.repeat(500);
      const largeNested = 'nested deep detail\n'.repeat(500);

      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'customTool',
                response: {
                  stdout: largeStdout,
                  stderr: largeStderr,
                  exitCode: 1,
                  logs: [largeLog, 'small log'],
                  meta: {
                    details: {
                      deepMessage: largeNested,
                      timestamp: 123456789,
                    },
                  },
                },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'acknowledged' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'customTool',
                response: { output: 'recent 1' },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'acknowledged 2' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'customTool',
                response: { output: 'recent 2' },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'acknowledged 3' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'customTool',
                response: {
                  stdout: largeStdout,
                  meta: { deepMessage: largeNested },
                },
              },
            },
          ],
        },
      ];

      const collapsed = collapseOlderFunctionResponses(history, 512);

      // Verify older turn (index 0) was collapsed recursively
      const oldResp = collapsed[0].parts?.[0]?.functionResponse?.response as {
        stdout: string;
        stderr: string;
        exitCode: number;
        logs: string[];
        meta: {
          details: {
            deepMessage: string;
            timestamp: number;
          };
        };
      };

      expect(oldResp).toBeDefined();
      expect(oldResp.stdout).toContain(
        '[Tool output collapsed from previous turn:',
      );
      expect(oldResp.stderr).toContain(
        '[Tool output collapsed from previous turn:',
      );
      expect(oldResp.logs[0]).toContain(
        '[Tool output collapsed from previous turn:',
      );
      expect(oldResp.logs[1]).toBe('small log');
      expect(oldResp.exitCode).toBe(1);
      expect(oldResp.meta.details.deepMessage).toContain(
        '[Tool output collapsed from previous turn:',
      );
      expect(oldResp.meta.details.timestamp).toBe(123456789);

      // Verify latest turn (index 6) was preserved intact
      const latestResp = collapsed[6].parts?.[0]?.functionResponse
        ?.response as {
        stdout: string;
        meta: { deepMessage: string };
      };
      expect(latestResp.stdout).toBe(largeStdout);
      expect(latestResp.meta.deepMessage).toBe(largeNested);
    });

    it('preserves object references when no properties in older responses exceed maxBytesPerOldResponse', () => {
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'customTool',
                response: {
                  stdout: 'short',
                  meta: { message: 'also short' },
                },
              },
            },
          ],
        },
        ...createRecentToolTurns(3),
      ];

      const collapsed = collapseOlderFunctionResponses(history, 2048);
      expect(collapsed).toBe(history);
      expect(collapsed[0]).toBe(history[0]);
    });

    it('preserves all tool responses intact when total tool turns <= RECENT_TURNS_PROTECTED (3)', () => {
      const largePayload = 'lots of tool output data '.repeat(200); // ~5 KB
      // 3 tool turns
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'shell',
                response: { output: largePayload },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'step 1 done' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'shell',
                response: { output: largePayload },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'step 2 done' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'shell',
                response: { output: largePayload },
              },
            },
          ],
        },
      ];

      const result = collapseOlderFunctionResponses(history);
      // All 3 turns should remain completely unmodified
      expect(result).toBe(history);
      expect(
        (result[0].parts![0].functionResponse!.response as { output: string })
          .output,
      ).toBe(largePayload);
      expect(
        (result[2].parts![0].functionResponse!.response as { output: string })
          .output,
      ).toBe(largePayload);
      expect(
        (result[4].parts![0].functionResponse!.response as { output: string })
          .output,
      ).toBe(largePayload);
    });

    it('exempts retrieval tools (read_file, read_many_files, grep, glob) from collapsing even in older turns', () => {
      const largeFileContent = 'const x = 1;\n'.repeat(500); // ~6.5 KB
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                response: { content: largeFileContent },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'read file A' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'grep',
                response: { output: largeFileContent },
              },
            },
          ],
        },
        ...createRecentToolTurns(3),
      ];

      const collapsed = collapseOlderFunctionResponses(history);
      // read_file and grep in older turns are exempt from collapse
      const readFileResp = collapsed[0].parts![0].functionResponse
        ?.response as { content: string };
      expect(readFileResp.content).toBe(largeFileContent);

      const grepResp = collapsed[2].parts![0].functionResponse?.response as {
        output: string;
      };
      expect(grepResp.output).toBe(largeFileContent);
    });

    it('preserves multi-turn context retention across file reading workflows', () => {
      // Turn 1: read_file('fileA.ts') 15 KB
      const fileA = 'export const A = "value";\n'.repeat(600); // ~15 KB
      // Turn 2: read_file('fileB.ts') 15 KB
      const fileB = 'export const B = "value";\n'.repeat(600); // ~15 KB

      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                response: { content: fileA },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'Inspected fileA.ts' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                response: { content: fileB },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'Inspected fileB.ts' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'shell',
                response: { output: 'build succeeded' },
              },
            },
          ],
        },
      ];

      // Even when collapsed is called, both read_file turns are retained at full fidelity
      const collapsed = collapseOlderFunctionResponses(history);
      const turn1Content = (
        collapsed[0].parts![0].functionResponse!.response as {
          content: string;
        }
      ).content;
      const turn2Content = (
        collapsed[2].parts![0].functionResponse!.response as {
          content: string;
        }
      ).content;

      expect(turn1Content).toBe(fileA);
      expect(turn2Content).toBe(fileB);
      expect(turn1Content).not.toContain('[Tool output collapsed');
      expect(turn2Content).not.toContain('[Tool output collapsed');
    });
  });
});
