/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import {
  GEMINI_MODEL_ALIAS_FLASH,
  GEMINI_MODEL_ALIAS_FLASH_LITE,
  GEMINI_MODEL_ALIAS_PRO,
  isAutoModel,
  isGemini3Model,
  resolveClassifierModel,
} from '../../config/models.js';
import type { ModelAvailabilityService } from '../../availability/modelAvailabilityService.js';
import type { NumericalRoutingRule } from '../../services/modelConfigService.js';
import { debugLogger } from '../../utils/debugLogger.js';
import { normalizeModelId } from '../../utils/modelUtils.js';

export interface EffectiveNumericalRoutingRule {
  maxScore: number;
  configuredModel: string;
  resolvedModel: string;
  isImplicitDefault: boolean;
}

export interface SelectedNumericalTarget {
  matchedRule: EffectiveNumericalRoutingRule;
  selectedModel: string;
  fallbackUsed: boolean;
}

const BUILT_IN_TIER_ALIASES = new Set<string>([
  GEMINI_MODEL_ALIAS_FLASH,
  GEMINI_MODEL_ALIAS_FLASH_LITE,
  GEMINI_MODEL_ALIAS_PRO,
]);

export function getCustomNumericalRoutingRules(
  config: Config,
): readonly NumericalRoutingRule[] {
  return config.modelConfigService?.getNumericalRoutingRules?.() ?? [];
}

export function hasCustomNumericalRoutingRules(config: Config): boolean {
  return getCustomNumericalRoutingRules(config).length > 0;
}

export function shouldUseGemmaNumericalRouting(
  requestedModel: string,
  config: Config,
): boolean {
  if (!isAutoModel(requestedModel, config)) {
    return false;
  }

  const gemmaSettings = config.getGemmaModelRouterSettings?.();
  if (gemmaSettings?.enabled !== true) {
    return false;
  }

  const mode = gemmaSettings.classifier?.mode;
  if (mode === 'numerical') {
    return true;
  }
  if (mode === 'auto' || mode === undefined) {
    return hasCustomNumericalRoutingRules(config);
  }
  return false;
}

export async function shouldUseNumericalRouting(
  requestedModel: string,
  config: Config,
): Promise<boolean> {
  if (!isAutoModel(requestedModel, config)) {
    return false;
  }

  if (hasCustomNumericalRoutingRules(config)) {
    return true;
  }

  if (shouldUseGemmaNumericalRouting(requestedModel, config)) {
    return true;
  }

  const numericalEnabled =
    (await config.getNumericalRoutingEnabled?.()) ?? false;
  return numericalEnabled && isGemini3Model(requestedModel, config);
}

export function resolveRuleTargetModel(
  configuredModel: string,
  requestedModel: string,
  config: Config,
): string {
  const trimmed = configuredModel.trim();
  const normalizedRequestedModel = normalizeModelId(requestedModel);
  const useGemini3_1 = config.getGemini31LaunchedSync?.() ?? false;
  const useCustomToolModel = config.getUseCustomToolModelSync?.() ?? false;
  const hasAccessToPreview = config.getHasAccessToPreviewModel?.() ?? true;
  const useLatestFlash = config.hasLatestFlashGAAccess?.() ?? false;
  const useLatestFlashLite = config.hasLatestFlashLiteGAAccess?.() ?? false;

  let targetModel = trimmed;

  if (
    !BUILT_IN_TIER_ALIASES.has(trimmed) &&
    config.modelConfigService?.hasAlias?.(trimmed)
  ) {
    try {
      const resolvedConfig = config.modelConfigService.getResolvedConfig({
        model: trimmed,
        isChatModel: true,
      });
      targetModel = resolvedConfig.model;
    } catch (error) {
      debugLogger.warn(
        `[Routing] Failed to resolve numerical routing alias "${trimmed}":`,
        error,
      );
    }
  }

  return normalizeModelId(
    resolveClassifierModel(
      normalizedRequestedModel,
      targetModel,
      useGemini3_1,
      useCustomToolModel,
      hasAccessToPreview,
      config,
      useLatestFlash,
      useLatestFlashLite,
    ),
  );
}

export function resolveEffectiveNumericalRules(
  rules: readonly NumericalRoutingRule[],
  requestedModel: string,
  config: Config,
): EffectiveNumericalRoutingRule[] {
  if (rules.length === 0) {
    return [];
  }

  const effectiveRules: EffectiveNumericalRoutingRule[] = rules.map((rule) => ({
    maxScore: rule.maxScore,
    configuredModel: rule.model,
    resolvedModel: resolveRuleTargetModel(rule.model, requestedModel, config),
    isImplicitDefault: false,
  }));

  const lastRule = effectiveRules[effectiveRules.length - 1];
  if (lastRule.maxScore < 100) {
    effectiveRules.push({
      maxScore: 100,
      configuredModel: GEMINI_MODEL_ALIAS_PRO,
      resolvedModel: resolveRuleTargetModel(
        GEMINI_MODEL_ALIAS_PRO,
        requestedModel,
        config,
      ),
      isImplicitDefault: true,
    });
  }

  return effectiveRules;
}

export function buildNumericalRoutingFallbackOrder(
  resolvedModelsAsc: readonly string[],
  startIndex: number,
): string[] {
  if (resolvedModelsAsc.length === 0) {
    return [];
  }

  const clampedStart = Math.max(
    0,
    Math.min(startIndex, resolvedModelsAsc.length - 1),
  );
  const ordered: string[] = [];
  const seen = new Set<string>();

  const addIfNew = (model: string) => {
    if (!seen.has(model)) {
      seen.add(model);
      ordered.push(model);
    }
  };

  for (let i = clampedStart; i >= 0; i--) {
    addIfNew(resolvedModelsAsc[i]);
  }
  for (let i = clampedStart + 1; i < resolvedModelsAsc.length; i++) {
    addIfNew(resolvedModelsAsc[i]);
  }

  return ordered;
}

export function selectAvailableTargetForScore(
  effectiveRules: readonly EffectiveNumericalRoutingRule[],
  score: number,
  availabilityService: ModelAvailabilityService,
): SelectedNumericalTarget | null {
  if (effectiveRules.length === 0) {
    return null;
  }

  let matchedIndex = effectiveRules.findIndex((rule) => score <= rule.maxScore);
  if (matchedIndex === -1) {
    matchedIndex = effectiveRules.length - 1;
  }

  const matchedRule = effectiveRules[matchedIndex];
  const fallbackOrder = buildNumericalRoutingFallbackOrder(
    effectiveRules.map((rule) => rule.resolvedModel),
    matchedIndex,
  );

  for (const candidateModel of fallbackOrder) {
    if (availabilityService.snapshot(candidateModel).available) {
      return {
        matchedRule,
        selectedModel: candidateModel,
        fallbackUsed: candidateModel !== matchedRule.resolvedModel,
      };
    }
  }

  return null;
}
