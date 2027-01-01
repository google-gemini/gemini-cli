/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  resolvePolicyChain,
  buildFallbackPolicyContext,
  applyModelSelection,
  applyAvailabilityTransition,
} from './policyHelpers.js';
import { createDefaultPolicy, SILENT_ACTIONS } from './policyCatalog.js';
import type { RetryAvailabilityContext } from './modelPolicy.js';
import type { Config } from '../config/config.js';
import {
  DEFAULT_GEMINI_FLASH_LITE_MODEL,
  BASE_GEMINI_FLASH_MODEL,
  DEFAULT_GEMINI_MODEL_AUTO,
  GEMINI_MODEL_ALIAS_AUTO,
  PREVIEW_GEMINI_3_1_CUSTOM_TOOLS_MODEL,
  PREVIEW_GEMINI_3_1_MODEL,
  PREVIEW_GEMINI_FLASH_MODEL,
  PREVIEW_GEMINI_MODEL,
  resetModelsForTesting,
} from '../config/models.js';
import { AuthType } from '../core/contentGenerator.js';
import { ModelConfigService } from '../services/modelConfigService.js';
import { DEFAULT_MODEL_CONFIGS } from '../config/defaultModelConfigs.js';
import { ApprovalMode } from '../policy/types.js';

const createMockConfig = (overrides: Partial<Config> = {}): Config => {
  const config = {
    getUserTier: () => undefined,
    getModel: () => 'gemini-2.5-pro',
    getGemini31LaunchedSync: () => false,
    getUseCustomToolModelSync: () => {
      const useGemini31 = config.getGemini31LaunchedSync();
      const authType = config.getContentGeneratorConfig().authType;
      return useGemini31 && authType === AuthType.USE_GEMINI;
    },
    getContentGeneratorConfig: () => ({ authType: undefined }),
    getHasAccessToPreviewModel: () => true,
    getMaxAttemptsPerTurn: () => 3,
    getExperimentalDynamicModelConfiguration: () => false,
    getReleaseChannel: () => 'preview',
    modelConfigService: new ModelConfigService(DEFAULT_MODEL_CONFIGS),
    ...overrides,
  } as unknown as Config;
  return config;
};

describe('policyHelpers', () => {
  beforeEach(() => {
    resetModelsForTesting();
  });

  afterEach(() => {
    resetModelsForTesting();
  });

  describe('resolvePolicyChain', () => {
    it('returns a single-model chain for a custom model', () => {
      const config = createMockConfig({
        getModel: () => 'custom-model',
      });
      const chain = resolvePolicyChain(config);
      expect(chain).toHaveLength(1);
      expect(chain[0]?.model).toBe('custom-model');
    });

    it('leaves catalog order untouched when active model already present', () => {
      const config = createMockConfig({
        getModel: () => 'gemini-2.5-pro',
      });
      const chain = resolvePolicyChain(config);
      expect(chain[0]?.model).toBe('gemini-2.5-pro');
    });

    it('returns the default chain when active model is "auto"', () => {
      const config = createMockConfig({
        getModel: () => DEFAULT_GEMINI_MODEL_AUTO,
      });
      const chain = resolvePolicyChain(config);

      // Expect default chain [Pro, Flash]
      expect(chain).toHaveLength(2);
      expect(chain[0]?.model).toBe('gemini-2.5-pro');
      expect(chain[1]?.model).toBe(BASE_GEMINI_FLASH_MODEL);
    });

    it('uses auto chain when preferred model is auto', () => {
      const config = createMockConfig({
        getModel: () => 'gemini-2.5-pro',
      });
      const chain = resolvePolicyChain(config, DEFAULT_GEMINI_MODEL_AUTO);
      expect(chain).toHaveLength(2);
      expect(chain[0]?.model).toBe('gemini-2.5-pro');
      expect(chain[1]?.model).toBe(BASE_GEMINI_FLASH_MODEL);
    });

    it('uses auto chain when configured model is auto even if preferred is concrete', () => {
      const config = createMockConfig({
        getModel: () => DEFAULT_GEMINI_MODEL_AUTO,
      });
      const chain = resolvePolicyChain(config, 'gemini-2.5-pro');
      expect(chain).toHaveLength(2);
      expect(chain[0]?.model).toBe('gemini-2.5-pro');
      expect(chain[1]?.model).toBe(BASE_GEMINI_FLASH_MODEL);
    });

    it('starts chain from preferredModel when model is "auto"', () => {
      const config = createMockConfig({
        getModel: () => 'auto',
      });
      const chain = resolvePolicyChain(config, BASE_GEMINI_FLASH_MODEL);
      // Due to Gemini 2.x wrapsAround, the chain will contain both flash and pro
      expect(chain.length).toBeGreaterThanOrEqual(1);
      expect(chain[0]?.model).toBe(BASE_GEMINI_FLASH_MODEL);
    });

    it('returns flash-lite chain when preferred model is flash-lite', () => {
      const config = createMockConfig({
        getModel: () => DEFAULT_GEMINI_MODEL_AUTO,
      });
      const chain = resolvePolicyChain(config, DEFAULT_GEMINI_FLASH_LITE_MODEL);
      expect(chain).toHaveLength(3);
      expect(chain[0]?.model).toBe('gemini-3.1-flash-lite');
      expect(chain[1]?.model).toBe(BASE_GEMINI_FLASH_MODEL);
      expect(chain[2]?.model).toBe('gemini-2.5-pro');
    });

    it('returns flash-lite chain when configured model is flash-lite', () => {
      const config = createMockConfig({
        getModel: () => DEFAULT_GEMINI_FLASH_LITE_MODEL,
      });
      const chain = resolvePolicyChain(config);
      expect(chain).toHaveLength(3);
      expect(chain[0]?.model).toBe('gemini-3.1-flash-lite');
      expect(chain[1]?.model).toBe(BASE_GEMINI_FLASH_MODEL);
      expect(chain[2]?.model).toBe('gemini-2.5-pro');
    });

    it('wraps around the chain when wrapsAround is true', () => {
      const config = createMockConfig({
        getModel: () => DEFAULT_GEMINI_MODEL_AUTO,
      });
      const chain = resolvePolicyChain(config, BASE_GEMINI_FLASH_MODEL, true);
      expect(chain).toHaveLength(2);
      expect(chain[0]?.model).toBe(BASE_GEMINI_FLASH_MODEL);
      expect(chain[1]?.model).toBe('gemini-2.5-pro');
    });

    it('proactively returns Gemini 2.5 chain if Gemini 3 requested but user lacks access', () => {
      const config = createMockConfig({
        getModel: () => 'auto-gemini-3',
        getHasAccessToPreviewModel: () => false,
      });
      const chain = resolvePolicyChain(config);

      // Should downgrade to [Pro 2.5, Flash 3.5]
      expect(chain).toHaveLength(2);
      expect(chain[0]?.model).toBe('gemini-2.5-pro');
      expect(chain[1]?.model).toBe(BASE_GEMINI_FLASH_MODEL);
    });

    it('returns Gemini 3.1 Pro chain when launched and auto-gemini-3 requested', () => {
      const config = createMockConfig({
        getModel: () => 'auto-gemini-3',
        getGemini31LaunchedSync: () => true,
      });
      const chain = resolvePolicyChain(config);
      expect(chain[0]?.model).toBe(PREVIEW_GEMINI_3_1_MODEL);
      expect(chain[1]?.model).toBe('gemini-3-flash-preview');
    });

    it('returns Gemini 3.1 Pro Custom Tools chain when launched, auth is Gemini, and auto-gemini-3 requested', () => {
      const config = createMockConfig({
        getModel: () => 'auto-gemini-3',
        getGemini31LaunchedSync: () => true,
        getContentGeneratorConfig: () => ({ authType: AuthType.USE_GEMINI }),
      });
      const chain = resolvePolicyChain(config);
      expect(chain[0]?.model).toBe(PREVIEW_GEMINI_3_1_CUSTOM_TOOLS_MODEL);
      expect(chain[1]?.model).toBe('gemini-3-flash-preview');
    });

    it('applies SILENT_ACTIONS when ApprovalMode is PLAN', () => {
      const config = createMockConfig({
        getApprovalMode: () => ApprovalMode.PLAN,
        getModel: () => DEFAULT_GEMINI_MODEL_AUTO,
      });
      const chain = resolvePolicyChain(config);

      expect(chain).toHaveLength(2);
      expect(chain[0]?.actions).toEqual(SILENT_ACTIONS);
      expect(chain[1]?.actions).toEqual(SILENT_ACTIONS);
    });
  });

  describe('resolvePolicyChain behavior is identical between dynamic and legacy implementations', () => {
    const testCases = [
      { name: 'Default Auto', model: DEFAULT_GEMINI_MODEL_AUTO },
      { name: 'Gemini 3 Auto', model: 'auto-gemini-3' },
      { name: 'Unified Auto', model: 'auto' },
      { name: 'Flash Lite', model: DEFAULT_GEMINI_FLASH_LITE_MODEL },
      {
        name: 'Gemini 3 Auto (3.1 Enabled)',
        model: 'auto-gemini-3',
        useGemini31: true,
      },
      {
        name: 'Gemini 3 Auto (3.1 + Custom Tools)',
        model: 'auto-gemini-3',
        useGemini31: true,
        authType: AuthType.USE_GEMINI,
      },
      {
        name: 'Gemini 3 Auto (No Access)',
        model: 'auto-gemini-3',
        hasAccess: false,
      },
      { name: 'Concrete Model (2.5 Pro)', model: 'gemini-2.5-pro' },
      { name: 'Concrete Model (2.5 Flash)', model: 'gemini-2.5-flash' },
      {
        name: 'Concrete Model (2.5 Flash, Latest Flash Enabled)',
        model: 'gemini-2.5-flash',
        useLatestFlash: true,
      },
      { name: 'Explicit Gemini 3', model: 'gemini-3-pro-preview' },
      { name: 'Custom Model', model: 'my-custom-model' },
      {
        name: 'Wrap Around',
        model: DEFAULT_GEMINI_MODEL_AUTO,
        wrapsAround: true,
      },
    ];

    testCases.forEach(
      ({
        name,
        model,
        useGemini31,
        useLatestFlash,
        hasAccess,
        authType,
        wrapsAround,
      }) => {
        it(`achieves parity for: ${name}`, () => {
          const createBaseConfig = (dynamic: boolean) =>
            createMockConfig({
              getExperimentalDynamicModelConfiguration: () => dynamic,
              getModel: () => model,
              getGemini31LaunchedSync: () => useGemini31 ?? false,
              hasLatestFlashGAAccess: () => useLatestFlash ?? false,
              getHasAccessToPreviewModel: () => hasAccess ?? true,
              getContentGeneratorConfig: () => ({ authType }),
              getReleaseChannel: () => 'preview',
              modelConfigService: new ModelConfigService(DEFAULT_MODEL_CONFIGS),
            });

          const legacyChain = resolvePolicyChain(
            createBaseConfig(false),
            model,
            wrapsAround,
          );
          const dynamicChain = resolvePolicyChain(
            createBaseConfig(true),
            model,
            wrapsAround,
          );

          expect(dynamicChain).toEqual(legacyChain);
        });
      },
    );
  });

  describe('resolvePolicyChain with custom numerical routing rules', () => {
    const fourBandRules = [
      { maxScore: 25, model: 'gemma-4-26b-a4b-it' },
      { maxScore: 50, model: 'gemini-2.5-flash' },
      { maxScore: 75, model: PREVIEW_GEMINI_FLASH_MODEL },
      { maxScore: 100, model: PREVIEW_GEMINI_MODEL },
    ];

    const twoBandNoPreviewRules = [
      { maxScore: 50, model: 'gemma-4-26b-a4b-it' },
      { maxScore: 100, model: 'gemini-2.5-flash' },
    ];

    const createNumericalConfig = (
      dynamic: boolean,
      numericalRouting: Array<{ maxScore: number; model: string }>,
      overrides: Partial<Config> = {},
    ): Config =>
      createMockConfig({
        getExperimentalDynamicModelConfiguration: () => dynamic,
        getModel: () => GEMINI_MODEL_ALIAS_AUTO,
        getHasAccessToPreviewModel: () => true,
        modelConfigService: new ModelConfigService({
          ...DEFAULT_MODEL_CONFIGS,
          numericalRouting,
        }),
        ...overrides,
      });

    const assertAutoPolicyChainStructure = (
      chain: ReturnType<typeof resolvePolicyChain>,
      expectedModels: string[],
    ) => {
      expect(chain.map((policy) => policy.model)).toEqual(expectedModels);
      for (let i = 0; i < chain.length - 1; i++) {
        expect(chain[i]?.isLastResort).toBeUndefined();
        expect(chain[i]?.maxAttempts).toBe(3);
        expect(chain[i]?.actions).toEqual({
          terminal: 'prompt',
          transient: 'silent',
          not_found: 'prompt',
          unknown: 'prompt',
        });
        expect(chain[i]?.stateTransitions).toEqual({
          terminal: 'terminal',
          transient: 'sticky_retry',
          not_found: 'terminal',
          unknown: 'terminal',
        });
      }
      const last = chain[chain.length - 1];
      expect(last?.isLastResort).toBe(true);
      expect(last?.maxAttempts).toBe(10);
      expect(last?.actions).toEqual({
        terminal: 'prompt',
        transient: 'prompt',
        not_found: 'prompt',
        unknown: 'prompt',
      });
      expect(last?.stateTransitions).toEqual({
        terminal: 'terminal',
        transient: 'terminal',
        not_found: 'terminal',
        unknown: 'terminal',
      });
    };

    it('builds closest-downgrade-then-closest-upgrade chain for preferred gemini-2.5-flash with dynamic/legacy parity', () => {
      const legacyChain = resolvePolicyChain(
        createNumericalConfig(false, fourBandRules),
        'gemini-2.5-flash',
      );
      const dynamicChain = resolvePolicyChain(
        createNumericalConfig(true, fourBandRules),
        'gemini-2.5-flash',
      );

      expect(dynamicChain).toEqual(legacyChain);
      assertAutoPolicyChainStructure(legacyChain, [
        'gemini-2.5-flash',
        'gemma-4-26b-a4b-it',
        PREVIEW_GEMINI_FLASH_MODEL,
        PREVIEW_GEMINI_MODEL,
      ]);
    });

    it('steps up to adjacent band for preferred gemma-4-26b-a4b-it without jumping straight to Pro (dynamic/legacy parity)', () => {
      const legacyChain = resolvePolicyChain(
        createNumericalConfig(false, fourBandRules),
        'gemma-4-26b-a4b-it',
      );
      const dynamicChain = resolvePolicyChain(
        createNumericalConfig(true, fourBandRules),
        'gemma-4-26b-a4b-it',
      );

      expect(dynamicChain).toEqual(legacyChain);
      assertAutoPolicyChainStructure(legacyChain, [
        'gemma-4-26b-a4b-it',
        'gemini-2.5-flash',
        PREVIEW_GEMINI_FLASH_MODEL,
        PREVIEW_GEMINI_MODEL,
      ]);
    });

    it('starts from highest effective band and downgrades when preferred model is "auto" (dynamic/legacy parity)', () => {
      const legacyChain = resolvePolicyChain(
        createNumericalConfig(false, fourBandRules),
        GEMINI_MODEL_ALIAS_AUTO,
      );
      const dynamicChain = resolvePolicyChain(
        createNumericalConfig(true, fourBandRules),
        GEMINI_MODEL_ALIAS_AUTO,
      );

      expect(dynamicChain).toEqual(legacyChain);
      assertAutoPolicyChainStructure(legacyChain, [
        PREVIEW_GEMINI_MODEL,
        PREVIEW_GEMINI_FLASH_MODEL,
        'gemini-2.5-flash',
        'gemma-4-26b-a4b-it',
      ]);
    });

    it('does not hijack flash-lite classifier utility chain (dynamic/legacy parity)', () => {
      const legacyDefaultLite = resolvePolicyChain(
        createNumericalConfig(false, fourBandRules),
        DEFAULT_GEMINI_FLASH_LITE_MODEL,
      );
      const dynamicDefaultLite = resolvePolicyChain(
        createNumericalConfig(true, fourBandRules),
        DEFAULT_GEMINI_FLASH_LITE_MODEL,
      );

      expect(dynamicDefaultLite).toEqual(legacyDefaultLite);
      expect(legacyDefaultLite.map((p) => p.model)).toEqual([
        DEFAULT_GEMINI_FLASH_LITE_MODEL,
        BASE_GEMINI_FLASH_MODEL,
        'gemini-2.5-pro',
      ]);
      for (const policy of legacyDefaultLite) {
        expect(policy.actions).toEqual(SILENT_ACTIONS);
      }

      // Also verify alias 'flash-lite' (used by classifier config) gets the flash-lite chain.
      const legacyAliasLite = resolvePolicyChain(
        createNumericalConfig(false, fourBandRules),
        'flash-lite',
      );
      const dynamicAliasLite = resolvePolicyChain(
        createNumericalConfig(true, fourBandRules),
        'flash-lite',
      );
      expect(dynamicAliasLite).toEqual(legacyAliasLite);
      expect(legacyAliasLite).toEqual(legacyDefaultLite);

      // Legacy literal 'gemini-2.5-flash-lite' is also never hijacked into custom numerical rules.
      const legacyLiteral25Lite = resolvePolicyChain(
        createNumericalConfig(false, fourBandRules),
        'gemini-2.5-flash-lite',
      );
      const dynamicLiteral25Lite = resolvePolicyChain(
        createNumericalConfig(true, fourBandRules),
        'gemini-2.5-flash-lite',
      );
      expect(dynamicLiteral25Lite).toEqual(legacyLiteral25Lite);
      expect(legacyLiteral25Lite.map((p) => p.model)).toEqual([
        'gemini-2.5-flash-lite',
      ]);
    });

    it('falls through to standard catalog chain for web-search gemini-3-flash-preview when omitted from custom rules (dynamic/legacy parity)', () => {
      const legacyChain = resolvePolicyChain(
        createNumericalConfig(false, twoBandNoPreviewRules),
        PREVIEW_GEMINI_FLASH_MODEL,
      );
      const dynamicChain = resolvePolicyChain(
        createNumericalConfig(true, twoBandNoPreviewRules),
        PREVIEW_GEMINI_FLASH_MODEL,
      );

      expect(dynamicChain).toEqual(legacyChain);
      expect(legacyChain.map((p) => p.model)).toEqual([
        PREVIEW_GEMINI_FLASH_MODEL,
        PREVIEW_GEMINI_MODEL,
      ]);
    });

    it('falls through to standard catalog chain with SILENT_ACTIONS for ApprovalMode.PLAN when pro is omitted from custom rules (dynamic/legacy parity)', () => {
      const legacyChain = resolvePolicyChain(
        createNumericalConfig(false, twoBandNoPreviewRules, {
          getApprovalMode: () => ApprovalMode.PLAN,
        }),
        PREVIEW_GEMINI_MODEL,
      );
      const dynamicChain = resolvePolicyChain(
        createNumericalConfig(true, twoBandNoPreviewRules, {
          getApprovalMode: () => ApprovalMode.PLAN,
        }),
        PREVIEW_GEMINI_MODEL,
      );

      expect(dynamicChain).toEqual(legacyChain);
      expect(legacyChain.map((p) => p.model)).toEqual([
        PREVIEW_GEMINI_MODEL,
        PREVIEW_GEMINI_FLASH_MODEL,
      ]);
      for (const policy of legacyChain) {
        expect(policy.actions).toEqual(SILENT_ACTIONS);
      }
    });

    it('uses activeModel when preferredModel is omitted (mid-request handleFallback parity)', () => {
      // Lowest band active -> steps up to 2.5-flash, 3-flash, 3-pro instead of returning 0 candidates
      const legacyLowest = resolvePolicyChain(
        createNumericalConfig(false, fourBandRules, {
          getActiveModel: () => 'gemma-4-26b-a4b-it',
        }),
      );
      const dynamicLowest = resolvePolicyChain(
        createNumericalConfig(true, fourBandRules, {
          getActiveModel: () => 'gemma-4-26b-a4b-it',
        }),
      );
      expect(dynamicLowest).toEqual(legacyLowest);
      expect(legacyLowest.map((p) => p.model)).toEqual([
        'gemma-4-26b-a4b-it',
        'gemini-2.5-flash',
        PREVIEW_GEMINI_FLASH_MODEL,
        PREVIEW_GEMINI_MODEL,
      ]);

      // Middle band active -> downgrades first, then steps up
      const legacyMiddle = resolvePolicyChain(
        createNumericalConfig(false, fourBandRules, {
          getActiveModel: () => 'gemini-2.5-flash',
        }),
      );
      const dynamicMiddle = resolvePolicyChain(
        createNumericalConfig(true, fourBandRules, {
          getActiveModel: () => 'gemini-2.5-flash',
        }),
      );
      expect(dynamicMiddle).toEqual(legacyMiddle);
      expect(legacyMiddle.map((p) => p.model)).toEqual([
        'gemini-2.5-flash',
        'gemma-4-26b-a4b-it',
        PREVIEW_GEMINI_FLASH_MODEL,
        PREVIEW_GEMINI_MODEL,
      ]);

      // Non-rule Plan Mode Pro active -> falls through to standard Plan Mode catalog chain
      const legacyPlan = resolvePolicyChain(
        createNumericalConfig(false, twoBandNoPreviewRules, {
          getApprovalMode: () => ApprovalMode.PLAN,
          getActiveModel: () => PREVIEW_GEMINI_MODEL,
        }),
      );
      const dynamicPlan = resolvePolicyChain(
        createNumericalConfig(true, twoBandNoPreviewRules, {
          getApprovalMode: () => ApprovalMode.PLAN,
          getActiveModel: () => PREVIEW_GEMINI_MODEL,
        }),
      );
      expect(dynamicPlan).toEqual(legacyPlan);
      expect(legacyPlan.map((p) => p.model)).toEqual([
        PREVIEW_GEMINI_MODEL,
        PREVIEW_GEMINI_FLASH_MODEL,
      ]);
      for (const policy of legacyPlan) {
        expect(policy.actions).toEqual(SILENT_ACTIONS);
      }
    });

    it('preserves flash-lite utility chain when hasLatestFlashLiteGAAccess is true even if rules include flash-lite', () => {
      const rulesWithFlashLite = [
        { maxScore: 20, model: 'flash-lite' },
        { maxScore: 100, model: 'pro' },
      ];
      const legacyChain = resolvePolicyChain(
        createNumericalConfig(false, rulesWithFlashLite, {
          hasLatestFlashLiteGAAccess: () => true,
        }),
        'flash-lite',
      );
      const dynamicChain = resolvePolicyChain(
        createNumericalConfig(true, rulesWithFlashLite, {
          hasLatestFlashLiteGAAccess: () => true,
        }),
        'flash-lite',
      );

      expect(dynamicChain).toEqual(legacyChain);
      for (const policy of legacyChain) {
        expect(policy.actions).toEqual(SILENT_ACTIONS);
      }
    });
  });

  describe('buildFallbackPolicyContext', () => {
    it('returns remaining candidates after the failed model', () => {
      const chain = [
        createDefaultPolicy('a'),
        createDefaultPolicy('b'),
        createDefaultPolicy('c'),
      ];
      const context = buildFallbackPolicyContext(chain, 'b');
      expect(context.failedPolicy?.model).toBe('b');
      expect(context.candidates.map((p) => p.model)).toEqual(['c']);
    });

    it('wraps around when building fallback context if wrapsAround is true', () => {
      const chain = [
        createDefaultPolicy('a'),
        createDefaultPolicy('b'),
        createDefaultPolicy('c'),
      ];
      const context = buildFallbackPolicyContext(chain, 'b', true);
      expect(context.failedPolicy?.model).toBe('b');
      expect(context.candidates.map((p) => p.model)).toEqual(['c', 'a']);
    });

    it('returns full chain when model is not in policy list', () => {
      const chain = [createDefaultPolicy('a'), createDefaultPolicy('b')];
      const context = buildFallbackPolicyContext(chain, 'x');
      expect(context.failedPolicy).toBeUndefined();
      expect(context.candidates).toEqual(chain);
    });
  });

  describe('applyModelSelection', () => {
    const mockModelConfigService = {
      getResolvedConfig: vi.fn(),
    };

    const mockAvailabilityService = {
      selectFirstAvailable: vi.fn(),
      consumeStickyAttempt: vi.fn(),
    };

    const createExtendedMockConfig = (
      overrides: Partial<Config> = {},
    ): Config => {
      const defaults = {
        getModelAvailabilityService: () => mockAvailabilityService,
        setActiveModel: vi.fn(),
        modelConfigService: mockModelConfigService,
      };
      return createMockConfig({ ...defaults, ...overrides } as Partial<Config>);
    };

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('returns requested model if it is available', () => {
      const config = createExtendedMockConfig();
      mockModelConfigService.getResolvedConfig.mockReturnValue({
        model: 'gemini-pro',
        generateContentConfig: {},
      });
      mockAvailabilityService.selectFirstAvailable.mockReturnValue({
        selectedModel: 'gemini-pro',
      });

      const result = applyModelSelection(config, {
        model: 'gemini-pro',
        isChatModel: true,
      });
      expect(result.model).toBe('gemini-pro');
      expect(result.maxAttempts).toBeUndefined();
      expect(config.setActiveModel).toHaveBeenCalledWith('gemini-pro');
    });

    it('switches to backup model and updates config if requested is unavailable', () => {
      const config = createExtendedMockConfig();
      mockModelConfigService.getResolvedConfig
        .mockReturnValueOnce({
          model: 'gemini-pro',
          generateContentConfig: { temperature: 0.9, topP: 1 },
        })
        .mockReturnValueOnce({
          model: 'gemini-flash',
          generateContentConfig: { temperature: 0.1, topP: 1 },
        });
      mockAvailabilityService.selectFirstAvailable.mockReturnValue({
        selectedModel: 'gemini-flash',
      });

      const result = applyModelSelection(config, {
        model: 'gemini-pro',
        isChatModel: true,
      });

      expect(result.model).toBe('gemini-flash');
      expect(result.config).toEqual({
        temperature: 0.1,
        topP: 1,
      });

      expect(mockModelConfigService.getResolvedConfig).toHaveBeenCalledWith({
        model: 'gemini-pro',
        isChatModel: true,
      });
      expect(mockModelConfigService.getResolvedConfig).toHaveBeenCalledWith({
        model: 'gemini-flash',
        isChatModel: true,
      });
      expect(config.setActiveModel).toHaveBeenCalledWith('gemini-flash');
    });

    it('does not call setActiveModel if isChatModel is false', () => {
      const config = createExtendedMockConfig();
      mockModelConfigService.getResolvedConfig.mockReturnValue({
        model: 'gemini-pro',
        generateContentConfig: {},
      });
      mockAvailabilityService.selectFirstAvailable.mockReturnValue({
        selectedModel: 'gemini-pro',
      });

      applyModelSelection(config, {
        model: 'gemini-pro',
        isChatModel: false,
      });
      expect(config.setActiveModel).not.toHaveBeenCalled();
    });

    it('consumes sticky attempt if indicated and isChatModel is true', () => {
      const config = createExtendedMockConfig();
      mockModelConfigService.getResolvedConfig.mockReturnValue({
        model: 'gemini-pro',
        generateContentConfig: {},
      });
      mockAvailabilityService.selectFirstAvailable.mockReturnValue({
        selectedModel: 'gemini-pro',
        attempts: 1,
      });

      const result = applyModelSelection(config, {
        model: 'gemini-pro',
        isChatModel: true,
      });
      expect(mockAvailabilityService.consumeStickyAttempt).toHaveBeenCalledWith(
        'gemini-pro',
      );
      expect(config.setActiveModel).toHaveBeenCalledWith('gemini-pro');
      expect(result.maxAttempts).toBe(1);
    });

    it('consumes sticky attempt if indicated but does not call setActiveModel if isChatModel is false', () => {
      const config = createExtendedMockConfig();
      mockModelConfigService.getResolvedConfig.mockReturnValue({
        model: 'gemini-pro',
        generateContentConfig: {},
      });
      mockAvailabilityService.selectFirstAvailable.mockReturnValue({
        selectedModel: 'gemini-pro',
        attempts: 1,
      });

      const result = applyModelSelection(config, {
        model: 'gemini-pro',
        isChatModel: false,
      });
      expect(mockAvailabilityService.consumeStickyAttempt).toHaveBeenCalledWith(
        'gemini-pro',
      );
      expect(config.setActiveModel).not.toHaveBeenCalled();
      expect(result.maxAttempts).toBe(1);
    });

    it('does not consume sticky attempt if consumeAttempt is false', () => {
      const config = createExtendedMockConfig();
      mockModelConfigService.getResolvedConfig.mockReturnValue({
        model: 'gemini-pro',
        generateContentConfig: {},
      });
      mockAvailabilityService.selectFirstAvailable.mockReturnValue({
        selectedModel: 'gemini-pro',
        attempts: 1,
      });

      const result = applyModelSelection(
        config,
        { model: 'gemini-pro', isChatModel: true },
        {
          consumeAttempt: false,
        },
      );
      expect(
        mockAvailabilityService.consumeStickyAttempt,
      ).not.toHaveBeenCalled();
      expect(config.setActiveModel).toHaveBeenCalledWith('gemini-pro');
      expect(result.maxAttempts).toBe(1);
    });
  });

  describe('applyAvailabilityTransition', () => {
    it('marks terminal on terminal transition', () => {
      const mockService = { markTerminal: vi.fn() };
      const context = {
        service: mockService,
        policy: {
          model: 'test-model',
          stateTransitions: { transient: 'terminal' },
        },
      };
      const getContext = () => context as unknown as RetryAvailabilityContext;

      applyAvailabilityTransition(getContext, 'transient');

      expect(mockService.markTerminal).toHaveBeenCalledWith(
        'test-model',
        'capacity',
      );
    });

    it('marks sticky and consumes on sticky_retry transition', () => {
      const mockService = {
        markRetryOncePerTurn: vi.fn(),
        consumeStickyAttempt: vi.fn(),
      };
      const context = {
        service: mockService,
        policy: {
          model: 'test-model',
          stateTransitions: { transient: 'sticky_retry' },
          maxAttempts: 3,
        },
      };
      const getContext = () => context as unknown as RetryAvailabilityContext;

      applyAvailabilityTransition(getContext, 'transient');

      expect(mockService.markRetryOncePerTurn).toHaveBeenCalledWith(
        'test-model',
        3,
      );
      expect(mockService.consumeStickyAttempt).toHaveBeenCalledWith(
        'test-model',
      );
    });
  });
});
