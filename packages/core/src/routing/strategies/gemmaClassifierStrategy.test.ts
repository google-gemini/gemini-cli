/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { GemmaClassifierStrategy } from './gemmaClassifierStrategy.js';
import type { RoutingContext } from '../routingStrategy.js';
import type { Config } from '../../config/config.js';
import type { BaseLlmClient } from '../../core/baseLlmClient.js';
import {
  DEFAULT_GEMINI_FLASH_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_MODEL_AUTO,
  GEMINI_MODEL_ALIAS_AUTO,
  PREVIEW_GEMINI_FLASH_MODEL,
  PREVIEW_GEMINI_MODEL_AUTO,
  LATEST_GEMINI_FLASH_MODEL,
  resetModelsForTesting,
} from '../../config/models.js';
import type { Content } from '@google/genai';
import { debugLogger } from '../../utils/debugLogger.js';
import type { LocalLiteRtLmClient } from '../../core/localLiteRtLmClient.js';

vi.mock('../../core/localLiteRtLmClient.js');

describe('GemmaClassifierStrategy', () => {
  let strategy: GemmaClassifierStrategy;
  let mockContext: RoutingContext;
  let mockConfig: Config;
  let mockBaseLlmClient: BaseLlmClient;
  let mockLocalLiteRtLmClient: LocalLiteRtLmClient;
  let mockGenerateJson: Mock;

  beforeEach(() => {
    vi.clearAllMocks();
    resetModelsForTesting();
    mockGenerateJson = vi.fn();

    mockConfig = {
      modelConfigService: {
        getNumericalRoutingRules: vi.fn().mockReturnValue([]),
      },
      getGemmaModelRouterSettings: vi.fn().mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma3-1b-gpu-custom' },
      }),
      getModel: () => DEFAULT_GEMINI_MODEL,
      getPreviewFeatures: () => false,
      getGemini31Launched: vi.fn().mockResolvedValue(false),
      getUseCustomToolModel: vi.fn().mockResolvedValue(false),
      getHasAccessToPreviewModel: vi.fn().mockReturnValue(true),
      hasLatestFlashGAAccess: vi.fn().mockReturnValue(false),
      hasLatestFlashLiteGAAccess: vi.fn().mockReturnValue(false),
    } as unknown as Config;

    strategy = new GemmaClassifierStrategy();
    mockContext = {
      history: [],
      request: 'simple task',
      signal: new AbortController().signal,
    };

    mockBaseLlmClient = {} as BaseLlmClient;
    mockLocalLiteRtLmClient = {
      generateJson: mockGenerateJson,
    } as unknown as LocalLiteRtLmClient;
  });

  it('should return null if gemma model router is disabled', async () => {
    vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
      enabled: false,
    });

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );
    expect(decision).toBeNull();
  });

  it('should throw an error if the model is not gemma3-1b-gpu-custom', async () => {
    vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
      enabled: true,
      classifier: { model: 'other-model' },
    });

    await expect(
      strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      ),
    ).rejects.toThrow('Only gemma3-1b-gpu-custom has been tested');
  });

  it('should call generateJson with the correct parameters', async () => {
    const mockApiResponse = {
      reasoning: 'Simple task',
      model_choice: 'flash',
    };
    mockGenerateJson.mockResolvedValue(mockApiResponse);

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(mockGenerateJson).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(String),
      expect.any(String),
      expect.any(AbortSignal),
    );
  });

  it('should route to FLASH model for a simple task', async () => {
    const mockApiResponse = {
      reasoning: 'This is a simple task.',
      model_choice: 'flash',
    };
    mockGenerateJson.mockResolvedValue(mockApiResponse);

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(mockGenerateJson).toHaveBeenCalledOnce();
    expect(decision).toEqual({
      model: DEFAULT_GEMINI_FLASH_MODEL,
      metadata: {
        source: 'GemmaClassifier',
        latencyMs: expect.any(Number),
        reasoning: mockApiResponse.reasoning,
      },
    });
  });

  it('should route to PRO model for a complex task', async () => {
    const mockApiResponse = {
      reasoning: 'This is a complex task.',
      model_choice: 'pro',
    };
    mockGenerateJson.mockResolvedValue(mockApiResponse);
    mockContext.request = 'how do I build a spaceship?';

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(mockGenerateJson).toHaveBeenCalledOnce();
    expect(decision).toEqual({
      model: DEFAULT_GEMINI_MODEL,
      metadata: {
        source: 'GemmaClassifier',
        latencyMs: expect.any(Number),
        reasoning: mockApiResponse.reasoning,
      },
    });
  });

  it('should return null if the classifier API call fails', async () => {
    const consoleWarnSpy = vi
      .spyOn(debugLogger, 'warn')
      .mockImplementation(() => {});
    const testError = new Error('API Failure');
    mockGenerateJson.mockRejectedValue(testError);

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
    expect(consoleWarnSpy).toHaveBeenCalled();
    consoleWarnSpy.mockRestore();
  });

  it('should return null if the classifier returns a malformed JSON object', async () => {
    const consoleWarnSpy = vi
      .spyOn(debugLogger, 'warn')
      .mockImplementation(() => {});
    const malformedApiResponse = {
      reasoning: 'This is a simple task.',
      // model_choice is missing, which will cause a Zod parsing error.
    };
    mockGenerateJson.mockResolvedValue(malformedApiResponse);

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
    expect(consoleWarnSpy).toHaveBeenCalled();
    consoleWarnSpy.mockRestore();
  });

  it('should filter out tool-related history before sending to classifier', async () => {
    mockContext.history = [
      { role: 'user', parts: [{ text: 'call a tool' }] },
      {
        role: 'model',
        parts: [{ functionCall: { name: 'test_tool', args: {} } }],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'test_tool', response: { ok: true } } },
        ],
      },
      { role: 'user', parts: [{ text: 'another user turn' }] },
    ];
    const mockApiResponse = {
      reasoning: 'Simple.',
      model_choice: 'flash',
    };
    mockGenerateJson.mockResolvedValue(mockApiResponse);

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    // Define a type for the arguments passed to the mock `generateJson`
    type GenerateJsonCall = [Content[], string, string | undefined];
    const calls = mockGenerateJson.mock.calls as GenerateJsonCall[];
    const contents = calls[0][0];
    const lastTurn = contents.at(-1);
    expect(lastTurn).toBeDefined();
    if (!lastTurn?.parts) {
      // Fail test if parts is not defined.
      expect(lastTurn?.parts).toBeDefined();
      return;
    }
    const expectedLastTurn = `You are provided with a **Chat History** and the user's **Current Request** below.

#### Chat History:
call a tool

another user turn

#### Current Request:
"simple task"
`;
    expect(lastTurn.parts.at(0)?.text).toEqual(expectedLastTurn);
  });

  it('should respect HISTORY_SEARCH_WINDOW and HISTORY_TURNS_FOR_CONTEXT', async () => {
    const longHistory: Content[] = [];
    for (let i = 0; i < 30; i++) {
      longHistory.push({ role: 'user', parts: [{ text: `Message ${i}` }] });
      // Add noise that should be filtered
      if (i % 2 === 0) {
        longHistory.push({
          role: 'model',
          parts: [{ functionCall: { name: 'noise', args: {} } }],
        });
      }
    }
    mockContext.history = longHistory;
    const mockApiResponse = {
      reasoning: 'Simple.',
      model_choice: 'flash',
    };
    mockGenerateJson.mockResolvedValue(mockApiResponse);

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    const generateJsonCall = mockGenerateJson.mock.calls[0][0];

    // There should be 1 item which is the flattened history.
    expect(generateJsonCall).toHaveLength(1);
  });

  it('should filter out non-text parts from history', async () => {
    mockContext.history = [
      { role: 'user', parts: [{ text: 'first message' }] },
      // This part has no `text` property and should be filtered out.
      { role: 'user', parts: [{}] } as Content,
      { role: 'user', parts: [{ text: 'second message' }] },
    ];
    const mockApiResponse = {
      reasoning: 'Simple.',
      model_choice: 'flash',
    };
    mockGenerateJson.mockResolvedValue(mockApiResponse);

    await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    type GenerateJsonCall = [Content[], string, string | undefined];
    const calls = mockGenerateJson.mock.calls as GenerateJsonCall[];
    const contents = calls[0][0];
    const lastTurn = contents.at(-1);
    expect(lastTurn).toBeDefined();

    const expectedLastTurn = `You are provided with a **Chat History** and the user's **Current Request** below.

#### Chat History:
first message

second message

#### Current Request:
"simple task"
`;

    expect(lastTurn!.parts!.at(0)!.text).toEqual(expectedLastTurn);
  });

  it('should route to LATEST_GEMINI_FLASH_MODEL when hasLatestFlashGAAccess is true', async () => {
    mockConfig.hasLatestFlashGAAccess = vi.fn().mockReturnValue(true);
    mockConfig.getModel = () => PREVIEW_GEMINI_MODEL_AUTO;

    const mockApiResponse = {
      reasoning: 'Simple task',
      model_choice: 'flash',
    };
    mockGenerateJson.mockResolvedValue(mockApiResponse);

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockBaseLlmClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision?.model).toBe(LATEST_GEMINI_FLASH_MODEL);
  });

  describe('Numerical Routing Deferral & requestedModel', () => {
    const customRules = [
      { maxScore: 30, model: 'gemini-2.5-flash' },
      { maxScore: 100, model: 'pro' },
    ];

    it.each([
      { label: 'mode is auto', mode: 'auto' as const },
      { label: 'mode is omitted', mode: undefined },
    ])(
      'should return null (defer to NumericalClassifierStrategy) when $label and custom numerical rules are configured',
      async ({ mode }) => {
        mockConfig.getModel = () => PREVIEW_GEMINI_MODEL_AUTO;
        vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
          enabled: true,
          classifier: { model: 'gemma3-1b-gpu-custom', mode },
        });
        vi.mocked(
          mockConfig.modelConfigService.getNumericalRoutingRules,
        ).mockReturnValue(customRules);

        const decision = await strategy.route(
          mockContext,
          mockConfig,
          mockBaseLlmClient,
          mockLocalLiteRtLmClient,
        );

        expect(decision).toBeNull();
        expect(mockGenerateJson).not.toHaveBeenCalled();
      },
    );

    it('should return null when mode is numerical even without custom rules', async () => {
      mockConfig.getModel = () => DEFAULT_GEMINI_MODEL_AUTO;
      vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma3-1b-gpu-custom', mode: 'numerical' },
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toBeNull();
      expect(mockGenerateJson).not.toHaveBeenCalled();
    });

    it('should still run binary Gemma classification when mode is binary even if custom numerical rules are configured', async () => {
      mockConfig.getModel = () => PREVIEW_GEMINI_MODEL_AUTO;
      vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma3-1b-gpu-custom', mode: 'binary' },
      });
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue(customRules);
      mockGenerateJson.mockResolvedValue({
        reasoning: 'Simple binary choice',
        model_choice: 'flash',
      });

      const decision = await strategy.route(
        mockContext,
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(mockGenerateJson).toHaveBeenCalledOnce();
      expect(decision).toEqual({
        model: PREVIEW_GEMINI_FLASH_MODEL,
        metadata: {
          source: 'GemmaClassifier',
          latencyMs: expect.any(Number),
          reasoning: 'Simple binary choice',
        },
      });
    });

    it('should use context.requestedModel when config.getModel() is a concrete model (subagent auto)', async () => {
      mockConfig.getModel = () => DEFAULT_GEMINI_MODEL;
      mockGenerateJson.mockResolvedValue({
        reasoning: 'Subagent simple task',
        model_choice: 'flash',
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

      expect(mockGenerateJson).toHaveBeenCalledOnce();
      // Against concrete DEFAULT_GEMINI_MODEL ('gemini-2.5-pro'), 'flash' would
      // resolve to DEFAULT_GEMINI_FLASH_MODEL; against 'auto' with preview access,
      // it resolves to PREVIEW_GEMINI_FLASH_MODEL.
      expect(decision?.model).toBe(PREVIEW_GEMINI_FLASH_MODEL);
    });

    it('should defer to NumericalClassifierStrategy for subagent context.requestedModel = "auto" when config.getModel() is concrete and custom rules exist', async () => {
      mockConfig.getModel = () => DEFAULT_GEMINI_MODEL;
      vi.mocked(mockConfig.getGemmaModelRouterSettings).mockReturnValue({
        enabled: true,
        classifier: { model: 'gemma3-1b-gpu-custom', mode: 'auto' },
      });
      vi.mocked(
        mockConfig.modelConfigService.getNumericalRoutingRules,
      ).mockReturnValue(customRules);

      const decision = await strategy.route(
        {
          ...mockContext,
          requestedModel: GEMINI_MODEL_ALIAS_AUTO,
        },
        mockConfig,
        mockBaseLlmClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toBeNull();
      expect(mockGenerateJson).not.toHaveBeenCalled();
    });
  });
});
