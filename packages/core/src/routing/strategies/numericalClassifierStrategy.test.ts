/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  NumericalClassifierStrategy,
  HISTORY_TURNS_FOR_CONTEXT,
} from './numericalClassifierStrategy.js';
import type { RoutingContext } from '../routingStrategy.js';
import type { Config } from '../../config/config.js';
import type { BaseLlmClient } from '../../core/baseLlmClient.js';
import {
  PREVIEW_GEMINI_FLASH_MODEL,
  PREVIEW_GEMINI_MODEL,
  PREVIEW_GEMINI_3_1_MODEL,
  PREVIEW_GEMINI_3_1_CUSTOM_TOOLS_MODEL,
  PREVIEW_GEMINI_MODEL_AUTO,
  DEFAULT_GEMINI_MODEL_AUTO,
  DEFAULT_GEMINI_MODEL,
  LATEST_GEMINI_FLASH_MODEL,
  GEMINI_MODEL_ALIAS_AUTO,
  GEMMA_4_26B_A4B_IT_MODEL,
} from '../../config/models.js';
import { promptIdContext } from '../../utils/promptIdContext.js';
import type { Content } from '@google/genai';
import type { ResolvedModelConfig } from '../../services/modelConfigService.js';
import { debugLogger } from '../../utils/debugLogger.js';
import type { LocalLiteRtLmClient } from '../../core/localLiteRtLmClient.js';
import { AuthType } from '../../core/contentGenerator.js';
import { ModelAvailabilityService } from '../../availability/modelAvailabilityService.js';

vi.mock('../../core/baseLlmClient.js');

describe('NumericalClassifierStrategy', () => {
  let strategy: NumericalClassifierStrategy;
  let mockContext: RoutingContext;
  let mockConfig: Config;
  let mockBaseLlmClient: BaseLlmClient;
  let mockLocalLiteRtLmClient: LocalLiteRtLmClient;
  let mockResolvedConfig: ResolvedModelConfig;

  beforeEach(() => {
    vi.clearAllMocks();

    strategy = new NumericalClassifierStrategy();
    mockContext = {
      history: [],
      request: [{ text: 'simple task' }],
      signal: new AbortController().signal,
    };

    mockResolvedConfig = {
      model: 'classifier',
      generateContentConfig: {},
    } as unknown as ResolvedModelConfig;
    mockConfig = {
      modelConfigService: {
        getResolvedConfig: vi.fn().mockReturnValue(mockResolvedConfig),
        getNumericalRoutingRules: vi.fn().mockReturnValue([]),
        hasAlias: vi.fn().mockReturnValue(false),
      },
      getModel: vi.fn().mockReturnValue(PREVIEW_GEMINI_MODEL_AUTO),
      getSessionId: vi.fn().mockReturnValue('control-group-id'), // Default to Control Group (Hash 71 >= 50)
      getNumericalRoutingEnabled: vi.fn().mockResolvedValue(true),
      getResolvedClassifierThreshold: vi.fn().mockResolvedValue(90),
      getClassifierThreshold: vi.fn().mockResolvedValue(undefined),
      getGemini31Launched: vi.fn().mockResolvedValue(false),
      getGemini31LaunchedSync: vi.fn().mockReturnValue(false),
      getUseCustomToolModel: vi.fn().mockImplementation(async () => {
        const launched = await mockConfig.getGemini31Launched();
        const authType = mockConfig.getContentGeneratorConfig().authType;
        return launched && authType === AuthType.USE_GEMINI;
      }),
      getUseCustomToolModelSync: vi.fn().mockReturnValue(false),
      getHasAccessToPreviewModel: vi.fn().mockReturnValue(true),
      getGemmaModelRouterSettings: vi.fn().mockReturnValue({ enabled: false }),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        authType: AuthType.LOGIN_WITH_GOOGLE,
      }),
      getModelAvailabilityService: vi
        .fn()
        .mockReturnValue(new ModelAvailabilityService()),
    } as unknown as Config;
    mockBaseLlmClient = {
      generateJson: vi.fn(),
    } as unknown as BaseLlmClient;
    mockLocalLiteRtLmClient = {
      generateJson: vi.fn(),
    } as unknown as LocalLiteRtLmClient;

    vi.spyOn(promptIdContext, 'getStore').mockReturnValue('test-prompt-id');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should return null if numerical routing is disabled', async () => {
    vi.mocked(mockConfig.getNumericalRoutingEnabled).mockResolvedValue(false);

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
    expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
  });

  it('should return null if the model is not a Gemini 3 model', async () => {
    vi.mocked(mockConfig.getModel).mockReturnValue(DEFAULT_GEMINI_MODEL_AUTO);

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
    expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
  });

  it('should return null if the model is explicitly a Gemini 2 model', async () => {
    vi.mocked(mockConfig.getModel).mockReturnValue(DEFAULT_GEMINI_MODEL);

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
    expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
  });

  it('should call generateJson with the correct parameters and wrapped user content', async () => {
    const mockApiResponse = {
      complexity_reasoning: 'Simple task',
      complexity_score: 10,
    };
    vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
      mockApiResponse,
    );

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    const generateJsonCall = vi.mocked(mockBaseLlmClient.generateJson).mock
      .calls[0][0];

    expect(generateJsonCall).toMatchObject({
      modelConfigKey: { model: mockResolvedConfig.model },
      promptId: 'test-prompt-id',
      abortSignal: mockContext.signal,
      maxAttempts: 2,
    });

    // Verify user content parts
    const userContent =
      generateJsonCall.contents[generateJsonCall.contents.length - 1];
    const textPart = userContent.parts?.[0];
    expect(textPart?.text).toBe('simple task');
  });

  describe('Default Logic', () => {
    it('should route to FLASH when score is below 90', async () => {
      const mockApiResponse = {
        complexity_reasoning: 'Standard task',
        complexity_score: 80,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: PREVIEW_GEMINI_FLASH_MODEL,
        metadata: {
          source: 'NumericalClassifier (Default)',
          latencyMs: expect.any(Number),
          reasoning: expect.stringContaining('Score: 80 / Threshold: 90'),
        },
      });
    });

    it('should route to PRO when score is 90 or above', async () => {
      const mockApiResponse = {
        complexity_reasoning: 'Extreme task',
        complexity_score: 95,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: PREVIEW_GEMINI_MODEL,
        metadata: {
          source: 'NumericalClassifier (Default)',
          latencyMs: expect.any(Number),
          reasoning: expect.stringContaining('Score: 95 / Threshold: 90'),
        },
      });
    });
  });

  describe('Remote Threshold Logic', () => {
    it('should use the remote CLASSIFIER_THRESHOLD if provided (int value)', async () => {
      vi.mocked(mockConfig.getClassifierThreshold).mockResolvedValue(70);
      vi.mocked(mockConfig.getResolvedClassifierThreshold).mockResolvedValue(
        70,
      );
      const mockApiResponse = {
        complexity_reasoning: 'Test task',
        complexity_score: 60,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: PREVIEW_GEMINI_FLASH_MODEL, // Score 60 < Threshold 70
        metadata: {
          source: 'NumericalClassifier (Remote)',
          latencyMs: expect.any(Number),
          reasoning: expect.stringContaining('Score: 60 / Threshold: 70'),
        },
      });
    });

    it('should use the remote CLASSIFIER_THRESHOLD if provided (float value)', async () => {
      vi.mocked(mockConfig.getClassifierThreshold).mockResolvedValue(45.5);
      vi.mocked(mockConfig.getResolvedClassifierThreshold).mockResolvedValue(
        45.5,
      );
      const mockApiResponse = {
        complexity_reasoning: 'Test task',
        complexity_score: 40,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: PREVIEW_GEMINI_FLASH_MODEL, // Score 40 < Threshold 45.5
        metadata: {
          source: 'NumericalClassifier (Remote)',
          latencyMs: expect.any(Number),
          reasoning: expect.stringContaining('Score: 40 / Threshold: 45.5'),
        },
      });
    });

    it('should use PRO model if score >= remote CLASSIFIER_THRESHOLD', async () => {
      vi.mocked(mockConfig.getClassifierThreshold).mockResolvedValue(30);
      vi.mocked(mockConfig.getResolvedClassifierThreshold).mockResolvedValue(
        30,
      );
      const mockApiResponse = {
        complexity_reasoning: 'Test task',
        complexity_score: 35,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: PREVIEW_GEMINI_MODEL, // Score 35 >= Threshold 30
        metadata: {
          source: 'NumericalClassifier (Remote)',
          latencyMs: expect.any(Number),
          reasoning: expect.stringContaining('Score: 35 / Threshold: 30'),
        },
      });
    });

    it('should fall back to default logic if CLASSIFIER_THRESHOLD is not present in experiments', async () => {
      // Mock getClassifierThreshold to return undefined
      vi.mocked(mockConfig.getClassifierThreshold).mockResolvedValue(undefined);
      const mockApiResponse = {
        complexity_reasoning: 'Test task',
        complexity_score: 80,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: PREVIEW_GEMINI_FLASH_MODEL, // Score 80 < Default Threshold 90
        metadata: {
          source: 'NumericalClassifier (Default)',
          latencyMs: expect.any(Number),
          reasoning: expect.stringContaining('Score: 80 / Threshold: 90'),
        },
      });
    });

    it('should fall back to default logic if CLASSIFIER_THRESHOLD is out of range (less than 0)', async () => {
      vi.mocked(mockConfig.getClassifierThreshold).mockResolvedValue(-10);
      const mockApiResponse = {
        complexity_reasoning: 'Test task',
        complexity_score: 80,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: PREVIEW_GEMINI_FLASH_MODEL,
        metadata: {
          source: 'NumericalClassifier (Default)',
          latencyMs: expect.any(Number),
          reasoning: expect.stringContaining('Score: 80 / Threshold: 90'),
        },
      });
    });

    it('should fall back to default logic if CLASSIFIER_THRESHOLD is out of range (greater than 100)', async () => {
      vi.mocked(mockConfig.getClassifierThreshold).mockResolvedValue(110);
      const mockApiResponse = {
        complexity_reasoning: 'Test task',
        complexity_score: 95,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: PREVIEW_GEMINI_MODEL,
        metadata: {
          source: 'NumericalClassifier (Default)',
          latencyMs: expect.any(Number),
          reasoning: expect.stringContaining('Score: 95 / Threshold: 90'),
        },
      });
    });
  });

  it('should return null if the classifier API call fails', async () => {
    const consoleWarnSpy = vi
      .spyOn(debugLogger, 'warn')
      .mockImplementation(() => {});
    const testError = new Error('API Failure');
    vi.mocked(mockBaseLlmClient.generateJson).mockRejectedValue(testError);

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
    expect(consoleWarnSpy).toHaveBeenCalled();
  });

  it('should return null if the classifier returns a malformed JSON object', async () => {
    const consoleWarnSpy = vi
      .spyOn(debugLogger, 'warn')
      .mockImplementation(() => {});
    const malformedApiResponse = {
      complexity_reasoning: 'This is a simple task.',
      // complexity_score is missing
    };
    vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
      malformedApiResponse,
    );

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
    expect(consoleWarnSpy).toHaveBeenCalled();
  });

  it('should strip leading tool turns when history starts with tool calls', async () => {
    const history: Content[] = [
      { role: 'model', parts: [{ functionCall: { name: 'leading_tool' } }] },
      {
        role: 'user',
        parts: [
          {
            functionResponse: { name: 'leading_tool', response: { ok: true } },
          },
        ],
      },
      { role: 'model', parts: [{ text: 'text response 1' }] },
      { role: 'user', parts: [{ text: 'text request 2' }] },
    ];
    mockContext.history = history;
    const mockApiResponse = {
      complexity_reasoning: 'Simple.',
      complexity_score: 10,
    };
    vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
      mockApiResponse,
    );

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    const generateJsonCall = vi.mocked(mockBaseLlmClient.generateJson).mock
      .calls[0][0];
    const contents = generateJsonCall.contents;

    // Expect leading tool turns (index 0 and 1) to be stripped, keeping only text turns (index 2 and 3)
    const expectedContents = [
      ...history.slice(2),
      {
        role: 'user',
        parts: [{ text: 'simple task' }],
      },
    ];

    expect(contents).toEqual(expectedContents);
  });

  it('should return null (bypass classifier) if history is only tool turns and request is a function response', async () => {
    const history: Content[] = [
      { role: 'model', parts: [{ functionCall: { name: 'tool' } }] },
      {
        role: 'user',
        parts: [{ functionResponse: { name: 'tool', response: { ok: true } } }],
      },
      { role: 'model', parts: [{ functionCall: { name: 'tool2' } }] },
    ];
    mockContext.history = history;
    mockContext.request = [
      { functionResponse: { name: 'tool2', response: { ok: true } } },
    ];

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
    expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
  });

  it('should still route if history is only tool turns but request is text', async () => {
    const history: Content[] = [
      { role: 'model', parts: [{ functionCall: { name: 'tool' } }] },
      {
        role: 'user',
        parts: [{ functionResponse: { name: 'tool', response: { ok: true } } }],
      },
      { role: 'model', parts: [{ functionCall: { name: 'tool2' } }] },
    ];
    mockContext.history = history;
    mockContext.request = [{ text: 'simple task' }];

    const mockApiResponse = {
      complexity_reasoning: 'Simple.',
      complexity_score: 10,
    };
    vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
      mockApiResponse,
    );

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).not.toBeNull();
    expect(mockBaseLlmClient.generateJson).toHaveBeenCalled();

    const generateJsonCall = vi.mocked(mockBaseLlmClient.generateJson).mock
      .calls[0][0];
    const contents = generateJsonCall.contents;

    // History should be empty because all turns were tool turns and stripped.
    // Request should be present.
    const expectedContents = [
      {
        role: 'user',
        parts: [{ text: 'simple task' }],
      },
    ];
    expect(contents).toEqual(expectedContents);
  });

  it('should still route if history has text turns and request is a function response', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'some task' }] },
      { role: 'model', parts: [{ functionCall: { name: 'tool' } }] },
    ];
    mockContext.history = history;
    mockContext.request = [
      { functionResponse: { name: 'tool', response: { ok: true } } },
    ];

    const mockApiResponse = {
      complexity_reasoning: 'Simple.',
      complexity_score: 10,
    };
    vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
      mockApiResponse,
    );

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).not.toBeNull();
    expect(mockBaseLlmClient.generateJson).toHaveBeenCalled();
  });

  it('should preserve tool turns when they appear after a non-tool turn in the middle of history', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'turn 0 (before)' }] },
      { role: 'model', parts: [{ text: 'turn 1 (before)' }] },
      { role: 'user', parts: [{ text: 'turn 2 (before)' }] },
      { role: 'model', parts: [{ text: 'turn 3 (before)' }] },
      { role: 'model', parts: [{ functionCall: { name: 'middle_tool' } }] },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'middle_tool', response: { ok: true } } },
        ],
      },
      { role: 'model', parts: [{ text: 'turn 6 (after)' }] },
      { role: 'user', parts: [{ text: 'turn 7 (after)' }] },
      { role: 'model', parts: [{ text: 'turn 8 (after)' }] },
      { role: 'user', parts: [{ text: 'turn 9 (after)' }] },
    ];
    mockContext.history = history;
    const mockApiResponse = {
      complexity_reasoning: 'Simple.',
      complexity_score: 10,
    };
    vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
      mockApiResponse,
    );

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    const generateJsonCall = vi.mocked(mockBaseLlmClient.generateJson).mock
      .calls[0][0];
    const contents = generateJsonCall.contents;

    // Expect all 8 sliced turns (starting from non-tool turn 2) to be preserved
    const expectedContents = [
      ...history.slice(2),
      {
        role: 'user',
        parts: [{ text: 'simple task' }],
      },
    ];

    expect(contents).toEqual(expectedContents);
  });

  it('should preserve tool turns when they appear at the very end of history following a non-tool turn', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'turn 0' }] },
      { role: 'model', parts: [{ text: 'turn 1' }] },
      { role: 'user', parts: [{ text: 'turn 2' }] },
      { role: 'model', parts: [{ text: 'turn 3' }] },
      { role: 'user', parts: [{ text: 'turn 4' }] },
      { role: 'model', parts: [{ text: 'turn 5' }] },
      { role: 'user', parts: [{ text: 'turn 6' }] },
      { role: 'model', parts: [{ text: 'turn 7' }] },
      { role: 'model', parts: [{ functionCall: { name: 'end_tool' } }] },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'end_tool', response: { ok: true } } },
        ],
      },
    ];
    mockContext.history = history;
    const mockApiResponse = {
      complexity_reasoning: 'Simple.',
      complexity_score: 10,
    };
    vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
      mockApiResponse,
    );

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    const generateJsonCall = vi.mocked(mockBaseLlmClient.generateJson).mock
      .calls[0][0];
    const contents = generateJsonCall.contents;

    // Expect all 8 sliced turns to be preserved because index 2 is a non-tool turn
    const expectedContents = [
      ...history.slice(2),
      {
        role: 'user',
        parts: [{ text: 'simple task' }],
      },
    ];

    expect(contents).toEqual(expectedContents);
  });

  it('should send only the new request prompt if the entire history consists of tool-related turns', async () => {
    const history: Content[] = [
      { role: 'model', parts: [{ functionCall: { name: 'tool_A' } }] },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'tool_A', response: { ok: true } } },
        ],
      },
      { role: 'model', parts: [{ functionCall: { name: 'tool_B' } }] },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'tool_B', response: { ok: true } } },
        ],
      },
    ];
    mockContext.history = history;
    const mockApiResponse = {
      complexity_reasoning: 'Simple standalone task.',
      complexity_score: 10,
    };
    vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
      mockApiResponse,
    );

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    const generateJsonCall = vi.mocked(mockBaseLlmClient.generateJson).mock
      .calls[0][0];
    const contents = generateJsonCall.contents;

    // Expect all history turns to be filtered out, leaving exactly just the new request
    const expectedContents = [
      {
        role: 'user',
        parts: [{ text: 'simple task' }],
      },
    ];

    expect(contents).toEqual(expectedContents);
  });

  it('should respect HISTORY_TURNS_FOR_CONTEXT correctly when history has only text turns', async () => {
    const history: Content[] = [];
    for (let i = 0; i < HISTORY_TURNS_FOR_CONTEXT + 2; i++) {
      history.push({ role: 'user', parts: [{ text: `Message ${i}` }] });
    }
    mockContext.history = history;
    const mockApiResponse = {
      complexity_reasoning: 'Simple.',
      complexity_score: 10,
    };
    vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
      mockApiResponse,
    );

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    const generateJsonCall = vi.mocked(mockBaseLlmClient.generateJson).mock
      .calls[0][0];
    const contents = generateJsonCall.contents;

    // Expect exactly the last 8 turns (history.slice(2))
    expect(contents).toEqual([
      ...history.slice(2),
      { role: 'user', parts: [{ text: 'simple task' }] },
    ]);
    expect(contents).toHaveLength(HISTORY_TURNS_FOR_CONTEXT + 1);
  });

  it('should respect HISTORY_TURNS_FOR_CONTEXT correctly when history starts with tool calls', async () => {
    const history: Content[] = [
      { role: 'model', parts: [{ functionCall: { name: 'tool_0' } }] },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'tool_0', response: { ok: true } } },
        ],
      },
    ];
    for (let i = 0; i < HISTORY_TURNS_FOR_CONTEXT; i++) {
      history.push({ role: 'user', parts: [{ text: `Message ${i}` }] });
    }
    mockContext.history = history;
    const mockApiResponse = {
      complexity_reasoning: 'Simple.',
      complexity_score: 10,
    };
    vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
      mockApiResponse,
    );

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    const generateJsonCall = vi.mocked(mockBaseLlmClient.generateJson).mock
      .calls[0][0];
    const contents = generateJsonCall.contents;

    // Expect exactly the last 8 text turns (history.slice(2))
    expect(contents).toEqual([
      ...history.slice(2),
      { role: 'user', parts: [{ text: 'simple task' }] },
    ]);
    expect(contents).toHaveLength(HISTORY_TURNS_FOR_CONTEXT + 1);
  });

  it('should use a fallback promptId if not found in context', async () => {
    const consoleWarnSpy = vi
      .spyOn(debugLogger, 'warn')
      .mockImplementation(() => {});
    vi.spyOn(promptIdContext, 'getStore').mockReturnValue(undefined);
    const mockApiResponse = {
      complexity_reasoning: 'Simple.',
      complexity_score: 10,
    };
    vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
      mockApiResponse,
    );

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    const generateJsonCall = vi.mocked(mockBaseLlmClient.generateJson).mock
      .calls[0][0];

    expect(generateJsonCall.promptId).toMatch(
      /^classifier-router-fallback-\d+-\w+$/,
    );
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Could not find promptId in context for classifier-router. This is unexpected. Using a fallback ID:',
      ),
    );
  });

  describe('Gemini 3.1 and Custom Tools Routing', () => {
    it('should route to PREVIEW_GEMINI_3_1_MODEL when Gemini 3.1 is launched', async () => {
      vi.mocked(mockConfig.getGemini31Launched).mockResolvedValue(true);
      const mockApiResponse = {
        complexity_reasoning: 'Complex task',
        complexity_score: 95,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision?.model).toBe(PREVIEW_GEMINI_3_1_MODEL);
    });
    it('should route to PREVIEW_GEMINI_3_1_CUSTOM_TOOLS_MODEL when Gemini 3.1 is launched and auth is USE_GEMINI', async () => {
      vi.mocked(mockConfig.getGemini31Launched).mockResolvedValue(true);
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
        authType: AuthType.USE_GEMINI,
      });
      const mockApiResponse = {
        complexity_reasoning: 'Complex task',
        complexity_score: 95,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision?.model).toBe(PREVIEW_GEMINI_3_1_CUSTOM_TOOLS_MODEL);
    });

    it('should NOT route to custom tools model when auth is USE_VERTEX_AI', async () => {
      vi.mocked(mockConfig.getGemini31Launched).mockResolvedValue(true);
      vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue({
        authType: AuthType.USE_VERTEX_AI,
      });
      const mockApiResponse = {
        complexity_reasoning: 'Complex task',
        complexity_score: 95,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision?.model).toBe(PREVIEW_GEMINI_3_1_MODEL);
    });

    it('should route to LATEST_GEMINI_FLASH_MODEL when hasLatestFlashGAAccess is true', async () => {
      mockConfig.hasLatestFlashGAAccess = vi.fn().mockReturnValue(true);
      vi.mocked(mockConfig.getModel).mockReturnValue(PREVIEW_GEMINI_MODEL_AUTO);

      const mockApiResponse = {
        complexity_reasoning: 'Simple task',
        complexity_score: 10,
      };
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue(
        mockApiResponse,
      );

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision?.model).toBe(LATEST_GEMINI_FLASH_MODEL);
    });
  });

  describe('Configurable Numerical Routing Rules', () => {
    const multiBandRules = [
      { maxScore: 9, model: GEMMA_4_26B_A4B_IT_MODEL },
      { maxScore: 29, model: 'gemini-2.5-flash' },
      { maxScore: 79, model: 'flash' },
      { maxScore: 100, model: 'pro' },
    ];

    it.each([
      {
        score: 1,
        expectedModel: GEMMA_4_26B_A4B_IT_MODEL,
        expectedMaxScore: 9,
      },
      {
        score: 9,
        expectedModel: GEMMA_4_26B_A4B_IT_MODEL,
        expectedMaxScore: 9,
      },
      {
        score: 10,
        expectedModel: 'gemini-2.5-flash',
        expectedMaxScore: 29,
      },
      {
        score: 29,
        expectedModel: 'gemini-2.5-flash',
        expectedMaxScore: 29,
      },
      {
        score: 29.5,
        expectedModel: PREVIEW_GEMINI_FLASH_MODEL,
        expectedMaxScore: 79,
      },
      {
        score: 79,
        expectedModel: PREVIEW_GEMINI_FLASH_MODEL,
        expectedMaxScore: 79,
      },
      {
        score: 80,
        expectedModel: PREVIEW_GEMINI_MODEL,
        expectedMaxScore: 100,
      },
      {
        score: 100,
        expectedModel: PREVIEW_GEMINI_MODEL,
        expectedMaxScore: 100,
      },
    ])(
      'should route score $score to $expectedModel (band <=$expectedMaxScore)',
      async ({ score, expectedModel, expectedMaxScore }) => {
        vi.mocked(
          mockConfig.modelConfigService.getNumericalRoutingRules,
        ).mockReturnValue(multiBandRules);
        vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
          complexity_reasoning: 'Scored task',
          complexity_score: score,
        });

        const decision = await strategy.route(
          mockContext,
          mockConfig,
          mockBaseLlmClient,
          mockLocalLiteRtLmClient,
        );

        expect(decision).toEqual({
          model: expectedModel,
          metadata: {
            source: 'NumericalClassifier (Custom)',
            latencyMs: expect.any(Number),
            reasoning: `[Score: ${score} / Rule: <=${expectedMaxScore} -> ${expectedModel}] Scored task`,
            classifierThreshold: 'custom',
          },
        });
      },
    );

    it('should append an implicit pro upper band when last.maxScore < 100', async () => {
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue([{ maxScore: 50, model: 'gemini-2.5-flash' }]);
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
        complexity_reasoning: 'High complexity task',
        complexity_score: 75,
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: PREVIEW_GEMINI_MODEL,
        metadata: {
          source: 'NumericalClassifier (Custom)',
          latencyMs: expect.any(Number),
          reasoning: `[Score: 75 / Rule: <=100 -> ${PREVIEW_GEMINI_MODEL}] High complexity task`,
          classifierThreshold: 'custom',
        },
      });
    });

    it('should honor an explicit ceiling when last.maxScore === 100 and never route to pro', async () => {
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue([
        { maxScore: 50, model: 'gemini-2.5-flash' },
        { maxScore: 100, model: PREVIEW_GEMINI_FLASH_MODEL },
      ]);
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
        complexity_reasoning: 'Very complex task',
        complexity_score: 99,
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: PREVIEW_GEMINI_FLASH_MODEL,
        metadata: {
          source: 'NumericalClassifier (Custom)',
          latencyMs: expect.any(Number),
          reasoning: `[Score: 99 / Rule: <=100 -> ${PREVIEW_GEMINI_FLASH_MODEL}] Very complex task`,
          classifierThreshold: 'custom',
        },
      });
    });

    it('should be eligible on auto-gemini-2.5 even when getNumericalRoutingEnabled returns false', async () => {
      vi.mocked(mockConfig.getModel).mockReturnValue(DEFAULT_GEMINI_MODEL_AUTO);
      vi.mocked(mockConfig.getNumericalRoutingEnabled).mockResolvedValue(false);
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue([
        { maxScore: 40, model: 'gemini-2.5-flash' },
        { maxScore: 100, model: 'pro' },
      ]);
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
        complexity_reasoning: 'Complex 2.5 task',
        complexity_score: 85,
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: DEFAULT_GEMINI_MODEL,
        metadata: {
          source: 'NumericalClassifier (Custom)',
          latencyMs: expect.any(Number),
          reasoning: `[Score: 85 / Rule: <=100 -> ${DEFAULT_GEMINI_MODEL}] Complex 2.5 task`,
          classifierThreshold: 'custom',
        },
      });
    });

    it('should be eligible for subagent context.requestedModel = "auto" when config.getModel() is a concrete model', async () => {
      vi.mocked(mockConfig.getModel).mockReturnValue(DEFAULT_GEMINI_MODEL);
      vi.mocked(mockConfig.getNumericalRoutingEnabled).mockResolvedValue(false);
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue([
        { maxScore: 30, model: 'gemini-2.5-flash' },
        { maxScore: 100, model: 'pro' },
      ]);
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
        complexity_reasoning: 'Simple subagent task',
        complexity_score: 20,
      });

      const decision = await strategy.route(
        {
          ...mockContext,
          requestedModel: GEMINI_MODEL_ALIAS_AUTO,
        },
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toEqual({
        model: 'gemini-2.5-flash',
        metadata: {
          source: 'NumericalClassifier (Custom)',
          latencyMs: expect.any(Number),
          reasoning:
            '[Score: 20 / Rule: <=30 -> gemini-2.5-flash] Simple subagent task',
          classifierThreshold: 'custom',
        },
      });
    });

    it('should still bypass empty-history FunctionResponse when custom rules and Gemma numerical mode are active', async () => {
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue(multiBandRules);
      vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma3-1b-gpu-custom', mode: 'numerical' },
      });
      mockContext.history = [
        { role: 'model', parts: [{ functionCall: { name: 'tool' } }] },
      ];
      mockContext.request = [
        { functionResponse: { name: 'tool', response: { ok: true } } },
      ];

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toBeNull();
      expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
      expect(mockLocalLiteRtLmClient.generateJson).not.toHaveBeenCalled();
    });

    describe('Availability Cascade', () => {
      const fourBandRules = [
        { maxScore: 9, model: GEMMA_4_26B_A4B_IT_MODEL },
        { maxScore: 29, model: 'gemini-2.5-flash' },
        { maxScore: 79, model: PREVIEW_GEMINI_FLASH_MODEL },
        { maxScore: 100, model: PREVIEW_GEMINI_MODEL },
      ];

      it('should downgrade to the next lower band when a matched middle band is unavailable', async () => {
        const availabilityService = new ModelAvailabilityService();
        availabilityService.markTerminal(PREVIEW_GEMINI_FLASH_MODEL, 'quota');
        vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
          availabilityService,
        );
        vi.mocked(
          mockConfig.modelConfigService.getNumericalRoutingRules,
        ).mockReturnValue(fourBandRules);
        vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
          complexity_reasoning: 'Mid-tier analytical task',
          complexity_score: 50,
        });

        const decision = await strategy.route(
          mockContext,
          mockConfig,
          mockBaseLlmClient,
          mockLocalLiteRtLmClient,
        );

        expect(decision).toEqual({
          model: 'gemini-2.5-flash',
          metadata: {
            source: 'NumericalClassifier (Custom)',
            latencyMs: expect.any(Number),
            reasoning: `[Score: 50 / Rule: <=79 -> gemini-2.5-flash (fallback from ${PREVIEW_GEMINI_FLASH_MODEL})] Mid-tier analytical task`,
            classifierThreshold: 'custom',
          },
        });
      });

      it('should step up to the adjacent higher band when the matched lowest band is unavailable', async () => {
        const availabilityService = new ModelAvailabilityService();
        availabilityService.markTerminal(GEMMA_4_26B_A4B_IT_MODEL, 'quota');
        vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
          availabilityService,
        );
        vi.mocked(
          mockConfig.modelConfigService.getNumericalRoutingRules,
        ).mockReturnValue(fourBandRules);
        vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
          complexity_reasoning: 'Trivial lookup',
          complexity_score: 5,
        });

        const decision = await strategy.route(
          mockContext,
          mockConfig,
          mockBaseLlmClient,
          mockLocalLiteRtLmClient,
        );

        expect(decision).toEqual({
          model: 'gemini-2.5-flash',
          metadata: {
            source: 'NumericalClassifier (Custom)',
            latencyMs: expect.any(Number),
            reasoning: `[Score: 5 / Rule: <=9 -> gemini-2.5-flash (fallback from ${GEMMA_4_26B_A4B_IT_MODEL})] Trivial lookup`,
            classifierThreshold: 'custom',
          },
        });
      });

      it('should return null when all configured bands are unavailable', async () => {
        const warnSpy = vi
          .spyOn(debugLogger, 'warn')
          .mockImplementation(() => {});
        const availabilityService = new ModelAvailabilityService();
        availabilityService.markTerminal(GEMMA_4_26B_A4B_IT_MODEL, 'quota');
        availabilityService.markTerminal('gemini-2.5-flash', 'quota');
        availabilityService.markTerminal(PREVIEW_GEMINI_FLASH_MODEL, 'quota');
        availabilityService.markTerminal(PREVIEW_GEMINI_MODEL, 'quota');
        vi.mocked(mockConfig.getModelAvailabilityService).mockReturnValue(
          availabilityService,
        );
        vi.mocked(
          mockConfig.modelConfigService.getNumericalRoutingRules,
        ).mockReturnValue(fourBandRules);
        vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
          complexity_reasoning: 'Any task',
          complexity_score: 50,
        });

        const decision = await strategy.route(
          mockContext,
          mockConfig,
          mockBaseLlmClient,
          mockLocalLiteRtLmClient,
        );

        expect(decision).toBeNull();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            'found no available model in configured numericalRouting rules',
          ),
        );
      });
    });
  });

  describe('Gemma Numerical Scoring', () => {
    const customRules = [
      { maxScore: 25, model: 'gemini-2.5-flash' },
      { maxScore: 100, model: 'pro' },
    ];

    it('should use localLiteRtLmClient when gemmaModelRouter is enabled in auto mode with custom rules', async () => {
      vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma3-1b-gpu-custom', mode: 'auto' },
      });
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue(customRules);
      vi.mocked(mockLocalLiteRtLmClient.generateJson).mockResolvedValue({
        complexity_reasoning: 'Simple local classification',
        complexity_score: 15,
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(mockLocalLiteRtLmClient.generateJson).toHaveBeenCalledOnce();
      expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
      expect(decision).toEqual({
        model: 'gemini-2.5-flash',
        metadata: {
          source: 'GemmaNumericalClassifier (Custom)',
          latencyMs: expect.any(Number),
          reasoning:
            '[Score: 15 / Rule: <=25 -> gemini-2.5-flash] Simple local classification',
          classifierThreshold: 'custom',
        },
      });
    });

    it('should use localLiteRtLmClient in numerical mode without custom rules and report Default source', async () => {
      vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma3-1b-gpu-custom', mode: 'numerical' },
      });
      vi.mocked(mockLocalLiteRtLmClient.generateJson).mockResolvedValue({
        complexity_reasoning: 'Routine task',
        complexity_score: 40,
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(mockLocalLiteRtLmClient.generateJson).toHaveBeenCalledOnce();
      expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
      expect(decision).toEqual({
        model: PREVIEW_GEMINI_FLASH_MODEL,
        metadata: {
          source: 'GemmaNumericalClassifier (Default)',
          latencyMs: expect.any(Number),
          reasoning: '[Score: 40 / Threshold: 90] Routine task',
        },
      });
    });

    it('should use localLiteRtLmClient in numerical mode without custom rules and report Remote source when remote threshold applies', async () => {
      vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma3-1b-gpu-custom', mode: 'numerical' },
      });
      vi.mocked(mockConfig.getClassifierThreshold).mockResolvedValue(70);
      vi.mocked(mockConfig.getResolvedClassifierThreshold).mockResolvedValue(
        70,
      );
      vi.mocked(mockLocalLiteRtLmClient.generateJson).mockResolvedValue({
        complexity_reasoning: 'Hard task',
        complexity_score: 75,
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(mockLocalLiteRtLmClient.generateJson).toHaveBeenCalledOnce();
      expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
      expect(decision).toEqual({
        model: PREVIEW_GEMINI_MODEL,
        metadata: {
          source: 'GemmaNumericalClassifier (Remote)',
          latencyMs: expect.any(Number),
          reasoning: '[Score: 75 / Threshold: 70] Hard task',
        },
      });
    });

    it('should log warning and transparently fall back to baseLlmClient when localLiteRtLmClient throws', async () => {
      const warnSpy = vi
        .spyOn(debugLogger, 'warn')
        .mockImplementation(() => {});
      vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma3-1b-gpu-custom', mode: 'auto' },
      });
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue(customRules);
      vi.mocked(mockLocalLiteRtLmClient.generateJson).mockRejectedValue(
        new Error('Local LiteRT daemon unavailable'),
      );
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
        complexity_reasoning: 'Remote fallback score',
        complexity_score: 12,
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(mockLocalLiteRtLmClient.generateJson).toHaveBeenCalledOnce();
      expect(mockBaseLlmClient.generateJson).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('GemmaNumericalScorer failed'),
        expect.any(Error),
      );
      expect(decision).toEqual({
        model: 'gemini-2.5-flash',
        metadata: {
          source: 'NumericalClassifier (Custom)',
          latencyMs: expect.any(Number),
          reasoning:
            '[Score: 12 / Rule: <=25 -> gemini-2.5-flash] Remote fallback score',
          classifierThreshold: 'custom',
        },
      });
    });

    it.each([
      {
        label: 'invalid JSON shape',
        payload: { complexity_reasoning: 'Missing score' },
      },
      {
        label: 'out-of-range score (< 1)',
        payload: { complexity_reasoning: 'Too low', complexity_score: 0 },
      },
      {
        label: 'out-of-range score (> 100)',
        payload: { complexity_reasoning: 'Too high', complexity_score: 101 },
      },
    ])(
      'should log warning and transparently fall back to baseLlmClient when localLiteRtLmClient returns $label',
      async ({ payload }) => {
        const warnSpy = vi
          .spyOn(debugLogger, 'warn')
          .mockImplementation(() => {});
        vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
          enabled: true,
          classifier: { model: 'gemma3-1b-gpu-custom', mode: 'auto' },
        });
        vi.mocked(
          mockConfig.modelConfigService.getNumericalRoutingRules,
        ).mockReturnValue(customRules);
        vi.mocked(mockLocalLiteRtLmClient.generateJson).mockResolvedValue(
          payload,
        );
        vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
          complexity_reasoning: 'Remote fallback score',
          complexity_score: 80,
        });

        const decision = await strategy.route(
          mockContext,
          mockConfig,
          mockBaseLlmClient,
          mockLocalLiteRtLmClient,
        );

        expect(mockLocalLiteRtLmClient.generateJson).toHaveBeenCalledOnce();
        expect(mockBaseLlmClient.generateJson).toHaveBeenCalledOnce();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('GemmaNumericalScorer failed'),
          expect.anything(),
        );
        expect(decision).toEqual({
          model: PREVIEW_GEMINI_MODEL,
          metadata: {
            source: 'NumericalClassifier (Custom)',
            latencyMs: expect.any(Number),
            reasoning: `[Score: 80 / Rule: <=100 -> ${PREVIEW_GEMINI_MODEL}] Remote fallback score`,
            classifierThreshold: 'custom',
          },
        });
      },
    );

    it('should log warning and transparently fall back to baseLlmClient when request has no text (image-only)', async () => {
      const warnSpy = vi
        .spyOn(debugLogger, 'warn')
        .mockImplementation(() => {});
      vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma3-1b-gpu-custom', mode: 'auto' },
      });
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue(customRules);
      mockContext.request = [
        {
          inlineData: {
            mimeType: 'image/png',
            data: 'iVBORw0KGgo=',
          },
        },
      ];
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
        complexity_reasoning: 'Multimodal image analysis',
        complexity_score: 60,
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(mockLocalLiteRtLmClient.generateJson).not.toHaveBeenCalled();
      expect(mockBaseLlmClient.generateJson).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('GemmaNumericalScorer returned no score'),
      );
      expect(decision).toEqual({
        model: PREVIEW_GEMINI_MODEL,
        metadata: {
          source: 'NumericalClassifier (Custom)',
          latencyMs: expect.any(Number),
          reasoning: `[Score: 60 / Rule: <=100 -> ${PREVIEW_GEMINI_MODEL}] Multimodal image analysis`,
          classifierThreshold: 'custom',
        },
      });
    });

    it('should log a warning without throwing when using a non-gemma3-1b-gpu-custom classifier model', async () => {
      const warnSpy = vi
        .spyOn(debugLogger, 'warn')
        .mockImplementation(() => {});
      vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma-4-experimental', mode: 'auto' },
      });
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue(customRules);
      vi.mocked(mockLocalLiteRtLmClient.generateJson).mockResolvedValue({
        complexity_reasoning: 'Scored by custom Gemma model',
        complexity_score: 18,
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'classifier model "gemma-4-experimental" has not been verified',
        ),
      );
      expect(mockLocalLiteRtLmClient.generateJson).toHaveBeenCalledOnce();
      expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
      expect(decision).toEqual({
        model: 'gemini-2.5-flash',
        metadata: {
          source: 'GemmaNumericalClassifier (Custom)',
          latencyMs: expect.any(Number),
          reasoning:
            '[Score: 18 / Rule: <=25 -> gemini-2.5-flash] Scored by custom Gemma model',
          classifierThreshold: 'custom',
        },
      });
    });

    it('should defensively return null and fall back to remote scorer when localLiteRtLmClient is undefined', async () => {
      const warnSpy = vi
        .spyOn(debugLogger, 'warn')
        .mockImplementation(() => {});
      vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma3-1b-gpu-custom', mode: 'auto' },
      });
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue(customRules);
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
        complexity_reasoning: 'Remote fallback when local client missing',
        complexity_score: 75,
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        undefined as unknown as LocalLiteRtLmClient,
      );

      expect(mockBaseLlmClient.generateJson).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('GemmaNumericalScorer returned no score'),
      );
      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('GemmaNumericalScorer failed'),
        expect.anything(),
      );
      expect(decision).toEqual({
        model: PREVIEW_GEMINI_MODEL,
        metadata: {
          source: 'NumericalClassifier (Custom)',
          latencyMs: expect.any(Number),
          reasoning: `[Score: 75 / Rule: <=100 -> ${PREVIEW_GEMINI_MODEL}] Remote fallback when local client missing`,
          classifierThreshold: 'custom',
        },
      });
    });
  });
});
