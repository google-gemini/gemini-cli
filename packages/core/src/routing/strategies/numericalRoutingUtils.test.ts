/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { ModelAvailabilityService } from '../../availability/modelAvailabilityService.js';
import type { Config, GemmaModelRouterSettings } from '../../config/config.js';
import { DEFAULT_MODEL_CONFIGS } from '../../config/defaultModelConfigs.js';
import {
  BASE_GEMINI_FLASH_LITE_MODEL,
  BASE_GEMINI_FLASH_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_MODEL_AUTO,
  GEMINI_MODEL_ALIAS_AUTO,
  GEMINI_MODEL_ALIAS_FLASH,
  GEMINI_MODEL_ALIAS_FLASH_LITE,
  GEMINI_MODEL_ALIAS_PRO,
  GEMMA_4_26B_A4B_IT_MODEL,
  LATEST_GEMINI_FLASH_MODEL,
  PREVIEW_GEMINI_3_1_MODEL,
  PREVIEW_GEMINI_FLASH_MODEL,
  PREVIEW_GEMINI_MODEL,
  PREVIEW_GEMINI_MODEL_AUTO,
} from '../../config/models.js';
import {
  ModelConfigService,
  type ModelConfigServiceConfig,
  type NumericalRoutingRule,
} from '../../services/modelConfigService.js';
import {
  buildNumericalRoutingFallbackOrder,
  getCustomNumericalRoutingRules,
  hasCustomNumericalRoutingRules,
  resolveEffectiveNumericalRules,
  resolveRuleTargetModel,
  selectAvailableTargetForScore,
  shouldUseGemmaNumericalRouting,
  shouldUseNumericalRouting,
} from './numericalRoutingUtils.js';

function createMockConfig(options?: {
  numericalRouting?: NumericalRoutingRule[];
  customAliases?: ModelConfigServiceConfig['customAliases'];
  gemmaModelRouter?: GemmaModelRouterSettings;
  numericalRoutingEnabled?: boolean;
  dynamicModelConfig?: boolean;
  useGemini3_1?: boolean;
  useCustomTools?: boolean;
  hasAccessToPreview?: boolean;
  hasLatestFlashGA?: boolean;
  hasLatestFlashLiteGA?: boolean;
}): Config {
  const modelConfigService = new ModelConfigService({
    ...DEFAULT_MODEL_CONFIGS,
    customAliases: options?.customAliases,
    numericalRouting: options?.numericalRouting,
  });

  return {
    modelConfigService,
    getExperimentalDynamicModelConfiguration: () =>
      options?.dynamicModelConfig ?? false,
    getGemmaModelRouterSettings: () => options?.gemmaModelRouter ?? {},
    getNumericalRoutingEnabled: vi
      .fn()
      .mockResolvedValue(options?.numericalRoutingEnabled ?? false),
    getGemini31LaunchedSync: () => options?.useGemini3_1 ?? false,
    getUseCustomToolModelSync: () => options?.useCustomTools ?? false,
    getHasAccessToPreviewModel: () => options?.hasAccessToPreview ?? true,
    hasLatestFlashGAAccess: () => options?.hasLatestFlashGA ?? false,
    hasLatestFlashLiteGAAccess: () => options?.hasLatestFlashLiteGA ?? false,
  } as unknown as Config;
}

describe('numericalRoutingUtils', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('partial Config mock safety', () => {
    it('handles partial Config mocks without throwing', async () => {
      const emptyConfig = {} as unknown as Config;

      expect(getCustomNumericalRoutingRules(emptyConfig)).toEqual([]);
      expect(hasCustomNumericalRoutingRules(emptyConfig)).toBe(false);
      expect(
        shouldUseGemmaNumericalRouting(GEMINI_MODEL_ALIAS_AUTO, emptyConfig),
      ).toBe(false);
      await expect(
        shouldUseNumericalRouting(GEMINI_MODEL_ALIAS_AUTO, emptyConfig),
      ).resolves.toBe(false);
      expect(
        resolveRuleTargetModel(
          'gemini-2.5-flash',
          GEMINI_MODEL_ALIAS_AUTO,
          emptyConfig,
        ),
      ).toBe('gemini-2.5-flash');
    });
  });

  describe('shouldUseGemmaNumericalRouting', () => {
    const customRules: NumericalRoutingRule[] = [
      { maxScore: 50, model: 'gemini-2.5-flash' },
    ];

    it('returns false for non-auto requested models even when enabled and mode is numerical', () => {
      const config = createMockConfig({
        numericalRouting: customRules,
        gemmaModelRouter: { enabled: true, classifier: { mode: 'numerical' } },
      });

      expect(shouldUseGemmaNumericalRouting(PREVIEW_GEMINI_MODEL, config)).toBe(
        false,
      );
    });

    it('returns false when gemmaModelRouter is disabled', () => {
      const config = createMockConfig({
        numericalRouting: customRules,
        gemmaModelRouter: { enabled: false, classifier: { mode: 'numerical' } },
      });

      expect(
        shouldUseGemmaNumericalRouting(GEMINI_MODEL_ALIAS_AUTO, config),
      ).toBe(false);
    });

    it('supports the full Gemma mode matrix (auto, undefined, binary, numerical)', () => {
      // mode: 'auto' without custom rules -> false (preserves binary legacy behavior)
      expect(
        shouldUseGemmaNumericalRouting(
          GEMINI_MODEL_ALIAS_AUTO,
          createMockConfig({
            gemmaModelRouter: { enabled: true, classifier: { mode: 'auto' } },
          }),
        ),
      ).toBe(false);

      // mode: 'auto' with custom rules -> true
      expect(
        shouldUseGemmaNumericalRouting(
          GEMINI_MODEL_ALIAS_AUTO,
          createMockConfig({
            numericalRouting: customRules,
            gemmaModelRouter: { enabled: true, classifier: { mode: 'auto' } },
          }),
        ),
      ).toBe(true);

      // mode: undefined with custom rules -> true
      expect(
        shouldUseGemmaNumericalRouting(
          GEMINI_MODEL_ALIAS_AUTO,
          createMockConfig({
            numericalRouting: customRules,
            gemmaModelRouter: { enabled: true },
          }),
        ),
      ).toBe(true);

      // mode: 'binary' even with custom rules -> false
      expect(
        shouldUseGemmaNumericalRouting(
          GEMINI_MODEL_ALIAS_AUTO,
          createMockConfig({
            numericalRouting: customRules,
            gemmaModelRouter: { enabled: true, classifier: { mode: 'binary' } },
          }),
        ),
      ).toBe(false);

      // mode: 'numerical' even without custom rules (including auto-gemini-2.5) -> true
      expect(
        shouldUseGemmaNumericalRouting(
          DEFAULT_GEMINI_MODEL_AUTO,
          createMockConfig({
            gemmaModelRouter: {
              enabled: true,
              classifier: { mode: 'numerical' },
            },
          }),
        ),
      ).toBe(true);
    });
  });

  describe('shouldUseNumericalRouting', () => {
    it('returns false for explicit non-auto models', async () => {
      const config = createMockConfig({
        numericalRouting: [{ maxScore: 50, model: 'flash' }],
        numericalRoutingEnabled: true,
      });

      await expect(
        shouldUseNumericalRouting(PREVIEW_GEMINI_MODEL, config),
      ).resolves.toBe(false);
    });

    it('returns true when custom rules exist across auto, auto-gemini-3, and auto-gemini-2.5 even when remote flag is false', async () => {
      const config = createMockConfig({
        numericalRouting: [{ maxScore: 50, model: 'gemini-2.5-flash' }],
        numericalRoutingEnabled: false,
      });

      await expect(
        shouldUseNumericalRouting(GEMINI_MODEL_ALIAS_AUTO, config),
      ).resolves.toBe(true);
      await expect(
        shouldUseNumericalRouting(PREVIEW_GEMINI_MODEL_AUTO, config),
      ).resolves.toBe(true);
      await expect(
        shouldUseNumericalRouting(DEFAULT_GEMINI_MODEL_AUTO, config),
      ).resolves.toBe(true);
    });

    it('returns true when Gemma numerical routing is forced even on auto-gemini-2.5 without custom rules', async () => {
      const config = createMockConfig({
        gemmaModelRouter: { enabled: true, classifier: { mode: 'numerical' } },
        numericalRoutingEnabled: false,
      });

      await expect(
        shouldUseNumericalRouting(DEFAULT_GEMINI_MODEL_AUTO, config),
      ).resolves.toBe(true);
    });

    it('falls back to remote flag + Gemini 3 check when no custom rules or Gemma numerical mode are active', async () => {
      const enabledConfig = createMockConfig({ numericalRoutingEnabled: true });
      await expect(
        shouldUseNumericalRouting(GEMINI_MODEL_ALIAS_AUTO, enabledConfig),
      ).resolves.toBe(true);
      await expect(
        shouldUseNumericalRouting(DEFAULT_GEMINI_MODEL_AUTO, enabledConfig),
      ).resolves.toBe(false);

      const disabledConfig = createMockConfig({
        numericalRoutingEnabled: false,
      });
      await expect(
        shouldUseNumericalRouting(GEMINI_MODEL_ALIAS_AUTO, disabledConfig),
      ).resolves.toBe(false);
    });
  });

  describe('resolveRuleTargetModel', () => {
    it('resolves built-in tier aliases in requestedModel context', () => {
      const config = createMockConfig({ useGemini3_1: true });

      expect(
        resolveRuleTargetModel(
          GEMINI_MODEL_ALIAS_FLASH_LITE,
          GEMINI_MODEL_ALIAS_AUTO,
          config,
        ),
      ).toBe(BASE_GEMINI_FLASH_LITE_MODEL);
      expect(
        resolveRuleTargetModel(
          GEMINI_MODEL_ALIAS_FLASH,
          GEMINI_MODEL_ALIAS_AUTO,
          config,
        ),
      ).toBe(PREVIEW_GEMINI_FLASH_MODEL);
      expect(
        resolveRuleTargetModel(
          GEMINI_MODEL_ALIAS_PRO,
          GEMINI_MODEL_ALIAS_AUTO,
          config,
        ),
      ).toBe(PREVIEW_GEMINI_3_1_MODEL);
      expect(
        resolveRuleTargetModel(
          GEMINI_MODEL_ALIAS_PRO,
          DEFAULT_GEMINI_MODEL_AUTO,
          config,
        ),
      ).toBe(DEFAULT_GEMINI_MODEL);
    });

    it('resolves custom aliases and concrete model IDs cleanly', () => {
      const config = createMockConfig({
        customAliases: {
          'my-gemma': {
            extends: 'chat-base-3',
            modelConfig: { model: GEMMA_4_26B_A4B_IT_MODEL },
          },
          'my-flash-tier': {
            modelConfig: { model: GEMINI_MODEL_ALIAS_FLASH },
          },
        },
        hasLatestFlashGA: true,
      });

      expect(
        resolveRuleTargetModel('my-gemma', GEMINI_MODEL_ALIAS_AUTO, config),
      ).toBe(GEMMA_4_26B_A4B_IT_MODEL);
      expect(
        resolveRuleTargetModel(
          'my-flash-tier',
          GEMINI_MODEL_ALIAS_AUTO,
          config,
        ),
      ).toBe(LATEST_GEMINI_FLASH_MODEL);
      expect(
        resolveRuleTargetModel(
          'gemini-2.5-flash',
          GEMINI_MODEL_ALIAS_AUTO,
          config,
        ),
      ).toBe('gemini-2.5-flash');
    });

    it('downgrades preview targets when hasAccessToPreview is false', () => {
      const config = createMockConfig({ hasAccessToPreview: false });

      expect(
        resolveRuleTargetModel(
          PREVIEW_GEMINI_FLASH_MODEL,
          GEMINI_MODEL_ALIAS_AUTO,
          config,
        ),
      ).toBe(BASE_GEMINI_FLASH_MODEL);
      expect(
        resolveRuleTargetModel(
          GEMINI_MODEL_ALIAS_PRO,
          GEMINI_MODEL_ALIAS_AUTO,
          config,
        ),
      ).toBe(DEFAULT_GEMINI_MODEL);
    });
  });

  describe('resolveEffectiveNumericalRules', () => {
    it('returns empty array for empty rules', () => {
      const config = createMockConfig();
      expect(
        resolveEffectiveNumericalRules([], GEMINI_MODEL_ALIAS_AUTO, config),
      ).toEqual([]);
    });

    it('appends implicit pro upper band when last maxScore < 100', () => {
      const config = createMockConfig();
      const effective = resolveEffectiveNumericalRules(
        [
          { maxScore: 10, model: GEMMA_4_26B_A4B_IT_MODEL },
          { maxScore: 79, model: GEMINI_MODEL_ALIAS_FLASH },
        ],
        GEMINI_MODEL_ALIAS_AUTO,
        config,
      );

      expect(effective).toEqual([
        {
          maxScore: 10,
          configuredModel: GEMMA_4_26B_A4B_IT_MODEL,
          resolvedModel: GEMMA_4_26B_A4B_IT_MODEL,
          isImplicitDefault: false,
        },
        {
          maxScore: 79,
          configuredModel: GEMINI_MODEL_ALIAS_FLASH,
          resolvedModel: PREVIEW_GEMINI_FLASH_MODEL,
          isImplicitDefault: false,
        },
        {
          maxScore: 100,
          configuredModel: GEMINI_MODEL_ALIAS_PRO,
          resolvedModel: PREVIEW_GEMINI_MODEL,
          isImplicitDefault: true,
        },
      ]);
    });

    it('does not append implicit pro band when last maxScore === 100 (explicit ceiling)', () => {
      const config = createMockConfig();
      const effective = resolveEffectiveNumericalRules(
        [
          { maxScore: 50, model: 'gemini-2.5-flash' },
          { maxScore: 100, model: GEMINI_MODEL_ALIAS_FLASH },
        ],
        GEMINI_MODEL_ALIAS_AUTO,
        config,
      );

      expect(effective).toHaveLength(2);
      expect(effective[1]).toEqual({
        maxScore: 100,
        configuredModel: GEMINI_MODEL_ALIAS_FLASH,
        resolvedModel: PREVIEW_GEMINI_FLASH_MODEL,
        isImplicitDefault: false,
      });
    });
  });

  describe('buildNumericalRoutingFallbackOrder', () => {
    it('orders closest-downgrade-first then closest-upgrade', () => {
      const models = [
        GEMMA_4_26B_A4B_IT_MODEL,
        'gemini-2.5-flash',
        PREVIEW_GEMINI_FLASH_MODEL,
        PREVIEW_GEMINI_MODEL,
      ];

      expect(buildNumericalRoutingFallbackOrder(models, 2)).toEqual([
        PREVIEW_GEMINI_FLASH_MODEL,
        'gemini-2.5-flash',
        GEMMA_4_26B_A4B_IT_MODEL,
        PREVIEW_GEMINI_MODEL,
      ]);

      expect(buildNumericalRoutingFallbackOrder(models, 0)).toEqual([
        GEMMA_4_26B_A4B_IT_MODEL,
        'gemini-2.5-flash',
        PREVIEW_GEMINI_FLASH_MODEL,
        PREVIEW_GEMINI_MODEL,
      ]);

      expect(buildNumericalRoutingFallbackOrder(models, 3)).toEqual([
        PREVIEW_GEMINI_MODEL,
        PREVIEW_GEMINI_FLASH_MODEL,
        'gemini-2.5-flash',
        GEMMA_4_26B_A4B_IT_MODEL,
      ]);
    });

    it('deduplicates models preserving first occurrence and handles edge indices', () => {
      expect(
        buildNumericalRoutingFallbackOrder(
          ['gemini-2.5-flash', PREVIEW_GEMINI_FLASH_MODEL, 'gemini-2.5-flash'],
          2,
        ),
      ).toEqual(['gemini-2.5-flash', PREVIEW_GEMINI_FLASH_MODEL]);

      expect(buildNumericalRoutingFallbackOrder([], 0)).toEqual([]);
      expect(buildNumericalRoutingFallbackOrder(['m1', 'm2'], -5)).toEqual([
        'm1',
        'm2',
      ]);
      expect(buildNumericalRoutingFallbackOrder(['m1', 'm2'], 99)).toEqual([
        'm2',
        'm1',
      ]);
    });
  });

  describe('selectAvailableTargetForScore', () => {
    const effectiveRules = [
      {
        maxScore: 9,
        configuredModel: GEMMA_4_26B_A4B_IT_MODEL,
        resolvedModel: GEMMA_4_26B_A4B_IT_MODEL,
        isImplicitDefault: false,
      },
      {
        maxScore: 29,
        configuredModel: 'gemini-2.5-flash',
        resolvedModel: 'gemini-2.5-flash',
        isImplicitDefault: false,
      },
      {
        maxScore: 79,
        configuredModel: GEMINI_MODEL_ALIAS_FLASH,
        resolvedModel: PREVIEW_GEMINI_FLASH_MODEL,
        isImplicitDefault: false,
      },
      {
        maxScore: 100,
        configuredModel: GEMINI_MODEL_ALIAS_PRO,
        resolvedModel: PREVIEW_GEMINI_MODEL,
        isImplicitDefault: true,
      },
    ];

    it('matches exact boundaries and floating-point scores deterministically', () => {
      const availability = new ModelAvailabilityService();

      expect(
        selectAvailableTargetForScore(effectiveRules, 1, availability),
      ).toEqual({
        matchedRule: effectiveRules[0],
        selectedModel: GEMMA_4_26B_A4B_IT_MODEL,
        fallbackUsed: false,
      });

      expect(
        selectAvailableTargetForScore(effectiveRules, 9, availability),
      ).toEqual({
        matchedRule: effectiveRules[0],
        selectedModel: GEMMA_4_26B_A4B_IT_MODEL,
        fallbackUsed: false,
      });

      expect(
        selectAvailableTargetForScore(effectiveRules, 29.5, availability),
      ).toEqual({
        matchedRule: effectiveRules[2],
        selectedModel: PREVIEW_GEMINI_FLASH_MODEL,
        fallbackUsed: false,
      });

      expect(
        selectAvailableTargetForScore(effectiveRules, 100, availability),
      ).toEqual({
        matchedRule: effectiveRules[3],
        selectedModel: PREVIEW_GEMINI_MODEL,
        fallbackUsed: false,
      });
    });

    it('cascades downgrade-first then upgrade when matched target is unavailable', () => {
      const availability = new ModelAvailabilityService();
      availability.markTerminal(PREVIEW_GEMINI_FLASH_MODEL, 'quota');

      // Score 50 matches 3-flash -> downgrades to 2.5-flash before escalating to pro
      expect(
        selectAvailableTargetForScore(effectiveRules, 50, availability),
      ).toEqual({
        matchedRule: effectiveRules[2],
        selectedModel: 'gemini-2.5-flash',
        fallbackUsed: true,
      });

      // Mark 2.5-flash and gemma-4 unavailable -> escalates to pro
      availability.markTerminal('gemini-2.5-flash', 'quota');
      availability.markTerminal(GEMMA_4_26B_A4B_IT_MODEL, 'quota');
      expect(
        selectAvailableTargetForScore(effectiveRules, 50, availability),
      ).toEqual({
        matchedRule: effectiveRules[2],
        selectedModel: PREVIEW_GEMINI_MODEL,
        fallbackUsed: true,
      });

      // Mark all unavailable -> returns null
      availability.markTerminal(PREVIEW_GEMINI_MODEL, 'quota');
      expect(
        selectAvailableTargetForScore(effectiveRules, 50, availability),
      ).toBeNull();
    });

    it('steps up to adjacent band (not Pro) when lowest band is unavailable', () => {
      const availability = new ModelAvailabilityService();
      availability.markTerminal(GEMMA_4_26B_A4B_IT_MODEL, 'quota');

      expect(
        selectAvailableTargetForScore(effectiveRules, 5, availability),
      ).toEqual({
        matchedRule: effectiveRules[0],
        selectedModel: 'gemini-2.5-flash',
        fallbackUsed: true,
      });
    });

    it('returns null when effectiveRules is empty', () => {
      const availability = new ModelAvailabilityService();
      expect(selectAvailableTargetForScore([], 50, availability)).toBeNull();
    });
  });
});
