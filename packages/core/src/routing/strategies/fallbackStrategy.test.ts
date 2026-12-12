/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FallbackStrategy } from './fallbackStrategy.js';
import type { RoutingContext } from '../routingStrategy.js';
import type { BaseLlmClient } from '../../core/baseLlmClient.js';
import type { Config } from '../../config/config.js';
import type { ModelAvailabilityService } from '../../availability/modelAvailabilityService.js';
import type { LocalLiteRtLmClient } from '../../core/localLiteRtLmClient.js';
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_FLASH_MODEL,
  DEFAULT_GEMINI_MODEL_AUTO,
  GEMINI_MODEL_ALIAS_AUTO,
  PREVIEW_GEMINI_FLASH_MODEL,
  PREVIEW_GEMINI_MODEL,
} from '../../config/models.js';
import { selectModelForAvailability } from '../../availability/policyHelpers.js';

vi.mock('../../availability/policyHelpers.js', () => ({
  selectModelForAvailability: vi.fn(),
}));

const createMockConfig = (overrides: Partial<Config> = {}): Config =>
  ({
    getModelAvailabilityService: vi.fn(),
    getModel: vi.fn().mockReturnValue(DEFAULT_GEMINI_MODEL),
    ...overrides,
  }) as unknown as Config;

describe('FallbackStrategy', () => {
  const strategy = new FallbackStrategy();
  const mockContext = {} as RoutingContext;
  const mockClient = {} as BaseLlmClient;
  const mockLocalLiteRtLmClient = {} as LocalLiteRtLmClient;
  let mockService: ModelAvailabilityService;
  let mockConfig: Config;

  beforeEach(() => {
    vi.resetAllMocks();

    mockService = {
      snapshot: vi.fn(),
    } as unknown as ModelAvailabilityService;

    mockConfig = createMockConfig({
      getModelAvailabilityService: vi.fn().mockReturnValue(mockService),
    });
  });

  it('should return null if the requested model is available', async () => {
    // Mock snapshot to return available
    vi.mocked(mockService.snapshot).mockReturnValue({ available: true });

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );
    expect(decision).toBeNull();
    // Should check availability of the resolved model (DEFAULT_GEMINI_MODEL)
    expect(mockService.snapshot).toHaveBeenCalledWith(DEFAULT_GEMINI_MODEL);
  });

  it('should return null if fallback selection is same as requested model', async () => {
    // Mock snapshot to return unavailable
    vi.mocked(mockService.snapshot).mockReturnValue({
      available: false,
      reason: 'quota',
    });
    // Mock selectModelForAvailability to return the SAME model (no fallback found)
    vi.mocked(selectModelForAvailability).mockReturnValue({
      selectedModel: DEFAULT_GEMINI_MODEL,
      skipped: [],
    });

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );
    expect(decision).toBeNull();
  });

  it('should return fallback decision if model is unavailable and fallback found', async () => {
    // Mock snapshot to return unavailable
    vi.mocked(mockService.snapshot).mockReturnValue({
      available: false,
      reason: 'quota',
    });

    // Mock selectModelForAvailability to find a fallback (Flash)
    vi.mocked(selectModelForAvailability).mockReturnValue({
      selectedModel: DEFAULT_GEMINI_FLASH_MODEL,
      skipped: [{ model: DEFAULT_GEMINI_MODEL, reason: 'quota' }],
    });

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).not.toBeNull();
    expect(decision?.model).toBe(DEFAULT_GEMINI_FLASH_MODEL);
    expect(decision?.metadata.source).toBe('fallback');
    expect(decision?.metadata.reasoning).toContain(
      `Model ${DEFAULT_GEMINI_MODEL} is unavailable`,
    );
  });

  it('should correctly handle "auto" alias by resolving it before checking availability', async () => {
    // Mock snapshot to return available for the RESOLVED model
    vi.mocked(mockService.snapshot).mockReturnValue({ available: true });
    vi.mocked(mockConfig.getModel).mockReturnValue(DEFAULT_GEMINI_MODEL_AUTO);

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
    // Important: check that it queried snapshot with the RESOLVED model, not 'auto'
    expect(mockService.snapshot).toHaveBeenCalledWith(DEFAULT_GEMINI_MODEL);
  });

  it('should respect requestedModel from context', async () => {
    const requestedModel = 'requested-model';
    const configModel = 'config-model';
    vi.mocked(mockConfig.getModel).mockReturnValue(configModel);
    vi.mocked(mockService.snapshot).mockReturnValue({ available: true });

    const contextWithRequestedModel = {
      requestedModel,
    } as RoutingContext;

    const decision = await strategy.route(
      contextWithRequestedModel,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
    // Should check availability of the requested model from context
    expect(mockService.snapshot).toHaveBeenCalledWith(requestedModel);
  });

  it('should resolve custom tool model variant when useCustomToolModel is enabled', async () => {
    const configWithCustomTools = createMockConfig({
      getModelAvailabilityService: vi.fn().mockReturnValue(mockService),
      getModel: vi.fn().mockReturnValue('pro'),
      getGemini31LaunchedSync: vi.fn().mockReturnValue(true),
      getUseCustomToolModelSync: vi.fn().mockReturnValue(true),
      getHasAccessToPreviewModel: vi.fn().mockReturnValue(true),
    });
    vi.mocked(mockService.snapshot).mockReturnValue({ available: true });

    const decision = await strategy.route(
      mockContext,
      configWithCustomTools,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
    expect(mockService.snapshot).toHaveBeenCalledWith(
      'gemini-3.1-pro-preview-customtools',
    );
  });

  it('should return null if fallback selection equals resolved model', async () => {
    const configWithCustomTools = createMockConfig({
      getModelAvailabilityService: vi.fn().mockReturnValue(mockService),
      getModel: vi.fn().mockReturnValue('pro'),
      getGemini31LaunchedSync: vi.fn().mockReturnValue(true),
      getUseCustomToolModelSync: vi.fn().mockReturnValue(true),
      getHasAccessToPreviewModel: vi.fn().mockReturnValue(true),
    });
    vi.mocked(mockService.snapshot).mockReturnValue({
      available: false,
      reason: 'retry_once_per_turn',
    });
    vi.mocked(selectModelForAvailability).mockReturnValue({
      selectedModel: 'gemini-3.1-pro-preview-customtools',
      skipped: [],
    });

    const decision = await strategy.route(
      mockContext,
      configWithCustomTools,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toBeNull();
  });

  describe('with custom numerical routing rules', () => {
    const createConfigWithNumericalRules = (
      rules: Array<{ maxScore: number; model: string }>,
    ): Config =>
      createMockConfig({
        getModelAvailabilityService: vi.fn().mockReturnValue(mockService),
        getModel: vi.fn().mockReturnValue(GEMINI_MODEL_ALIAS_AUTO),
        getHasAccessToPreviewModel: vi.fn().mockReturnValue(true),
        modelConfigService: {
          getNumericalRoutingRules: vi.fn().mockReturnValue(rules),
          hasAlias: vi.fn().mockReturnValue(false),
        } as unknown as Config['modelConfigService'],
      });

    it('should return null when pro is unavailable but gemini-2.5-flash is available', async () => {
      const configWithRules = createConfigWithNumericalRules([
        { maxScore: 40, model: 'gemini-2.5-flash' },
        { maxScore: 80, model: PREVIEW_GEMINI_FLASH_MODEL },
        { maxScore: 100, model: 'pro' },
      ]);

      vi.mocked(mockService.snapshot).mockImplementation((model) =>
        model === PREVIEW_GEMINI_MODEL
          ? { available: false, reason: 'quota' }
          : { available: true },
      );

      const decision = await strategy.route(
        mockContext,
        configWithRules,
        mockClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toBeNull();
      expect(mockService.snapshot).toHaveBeenCalledWith('gemini-2.5-flash');
      expect(selectModelForAvailability).not.toHaveBeenCalled();
    });

    it('should return null when pro and gemini-2.5-flash are unavailable but gemini-3-flash-preview is available', async () => {
      const configWithRules = createConfigWithNumericalRules([
        { maxScore: 40, model: 'gemini-2.5-flash' },
        { maxScore: 80, model: PREVIEW_GEMINI_FLASH_MODEL },
        { maxScore: 100, model: 'pro' },
      ]);

      vi.mocked(mockService.snapshot).mockImplementation((model) =>
        model === PREVIEW_GEMINI_FLASH_MODEL
          ? { available: true }
          : { available: false, reason: 'quota' },
      );

      const decision = await strategy.route(
        mockContext,
        configWithRules,
        mockClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toBeNull();
      expect(mockService.snapshot).toHaveBeenCalledWith('gemini-2.5-flash');
      expect(mockService.snapshot).toHaveBeenCalledWith(
        PREVIEW_GEMINI_FLASH_MODEL,
      );
      expect(selectModelForAvailability).not.toHaveBeenCalled();
    });

    it('should return null when last rule has maxScore < 100 and configured band is unavailable but implicit pro is available', async () => {
      const configWithRules = createConfigWithNumericalRules([
        { maxScore: 50, model: 'gemini-2.5-flash' },
      ]);

      vi.mocked(mockService.snapshot).mockImplementation((model) =>
        model === PREVIEW_GEMINI_MODEL
          ? { available: true }
          : { available: false, reason: 'quota' },
      );

      const decision = await strategy.route(
        mockContext,
        configWithRules,
        mockClient,
        mockLocalLiteRtLmClient,
      );

      expect(decision).toBeNull();
      expect(mockService.snapshot).toHaveBeenCalledWith('gemini-2.5-flash');
      expect(mockService.snapshot).toHaveBeenCalledWith(PREVIEW_GEMINI_MODEL);
      expect(selectModelForAvailability).not.toHaveBeenCalled();
    });

    it('should fall back via selectModelForAvailability when all effective target models including implicit pro are unavailable', async () => {
      const configWithRules = createConfigWithNumericalRules([
        { maxScore: 50, model: 'gemini-2.5-flash' },
      ]);

      vi.mocked(mockService.snapshot).mockReturnValue({
        available: false,
        reason: 'quota',
      });
      vi.mocked(selectModelForAvailability).mockReturnValue({
        selectedModel: 'gemini-2.5-flash',
        skipped: [
          { model: PREVIEW_GEMINI_MODEL, reason: 'quota' },
          { model: 'gemini-2.5-flash', reason: 'quota' },
        ],
      });

      const decision = await strategy.route(
        mockContext,
        configWithRules,
        mockClient,
        mockLocalLiteRtLmClient,
      );

      expect(mockService.snapshot).toHaveBeenCalledTimes(2);
      expect(mockService.snapshot).toHaveBeenCalledWith('gemini-2.5-flash');
      expect(mockService.snapshot).toHaveBeenCalledWith(PREVIEW_GEMINI_MODEL);
      expect(selectModelForAvailability).toHaveBeenCalledWith(
        configWithRules,
        GEMINI_MODEL_ALIAS_AUTO,
      );
      expect(decision).toEqual({
        model: 'gemini-2.5-flash',
        metadata: {
          source: 'fallback',
          latencyMs: 0,
          reasoning:
            'Model auto is unavailable (quota). Using fallback: gemini-2.5-flash',
        },
      });
    });

    it('should fall back via selectModelForAvailability when all unique explicit target models are unavailable', async () => {
      const configWithRules = createConfigWithNumericalRules([
        { maxScore: 40, model: 'gemini-2.5-flash' },
        { maxScore: 80, model: PREVIEW_GEMINI_FLASH_MODEL },
        { maxScore: 100, model: 'pro' },
      ]);

      vi.mocked(mockService.snapshot).mockReturnValue({
        available: false,
        reason: 'capacity',
      });
      vi.mocked(selectModelForAvailability).mockReturnValue({
        selectedModel: 'gemini-2.5-flash',
        skipped: [],
      });

      const decision = await strategy.route(
        mockContext,
        configWithRules,
        mockClient,
        mockLocalLiteRtLmClient,
      );

      expect(mockService.snapshot).toHaveBeenCalledTimes(3);
      expect(mockService.snapshot).toHaveBeenCalledWith('gemini-2.5-flash');
      expect(mockService.snapshot).toHaveBeenCalledWith(
        PREVIEW_GEMINI_FLASH_MODEL,
      );
      expect(mockService.snapshot).toHaveBeenCalledWith(PREVIEW_GEMINI_MODEL);
      expect(selectModelForAvailability).toHaveBeenCalledWith(
        configWithRules,
        GEMINI_MODEL_ALIAS_AUTO,
      );
      expect(decision).toEqual({
        model: 'gemini-2.5-flash',
        metadata: {
          source: 'fallback',
          latencyMs: 0,
          reasoning:
            'Model auto is unavailable (capacity). Using fallback: gemini-2.5-flash',
        },
      });
    });
  });
});
