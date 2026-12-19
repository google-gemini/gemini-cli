/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createUserContent } from '@google/genai';
import type { BaseLlmClient } from '../../core/baseLlmClient.js';
import type {
  RoutingContext,
  RoutingDecision,
  RoutingStrategy,
} from '../routingStrategy.js';
import { resolveClassifierModel } from '../../config/models.js';
import type { Config } from '../../config/config.js';
import { isFunctionResponse } from '../../utils/messageInspectors.js';
import { debugLogger } from '../../utils/debugLogger.js';
import { normalizeModelId } from '../../utils/modelUtils.js';
import type { LocalLiteRtLmClient } from '../../core/localLiteRtLmClient.js';
import {
  getCustomNumericalRoutingRules,
  hasCustomNumericalRoutingRules,
  resolveEffectiveNumericalRules,
  selectAvailableTargetForScore,
  shouldUseGemmaNumericalRouting,
  shouldUseNumericalRouting,
} from './numericalRoutingUtils.js';
import {
  GemmaNumericalScorer,
  getPrunedNumericalHistory,
  HISTORY_TURNS_FOR_CONTEXT,
  RemoteNumericalScorer,
  type NumericalScorer,
  type NumericalScoreResult,
} from './numericalScorer.js';

export { HISTORY_TURNS_FOR_CONTEXT };

const FLASH_MODEL = 'flash';
const PRO_MODEL = 'pro';

export class NumericalClassifierStrategy implements RoutingStrategy {
  readonly name = 'numerical_classifier';

  private readonly remoteScorer: NumericalScorer;
  private readonly gemmaScorer: NumericalScorer;

  constructor(
    remoteScorer: NumericalScorer = new RemoteNumericalScorer(),
    gemmaScorer: NumericalScorer = new GemmaNumericalScorer(),
  ) {
    this.remoteScorer = remoteScorer;
    this.gemmaScorer = gemmaScorer;
  }

  async route(
    context: RoutingContext,
    config: Config,
    baseLlmClient: BaseLlmClient,
    localLiteRtLmClient: LocalLiteRtLmClient,
  ): Promise<RoutingDecision | null> {
    const startTime = Date.now();
    try {
      const requestedModel = context.requestedModel ?? config.getModel();
      if (!(await shouldUseNumericalRouting(requestedModel, config))) {
        return null;
      }

      // Bypass the classifier if the request is a function response and history is empty.
      // Since we prune leading tool turns, if the history becomes empty, sending a
      // function response request would result in an invalid payload (starts with function response).
      const prunedHistory = getPrunedNumericalHistory(context.history);
      if (
        prunedHistory.length === 0 &&
        isFunctionResponse(createUserContent(context.request))
      ) {
        debugLogger.log(
          '[Routing] Bypassing NumericalClassifier: request is FunctionResponse but history is empty after slicing.',
        );
        return null;
      }

      let scoreResult: NumericalScoreResult | null = null;
      if (shouldUseGemmaNumericalRouting(requestedModel, config)) {
        try {
          scoreResult = await this.gemmaScorer.score(
            context,
            config,
            baseLlmClient,
            localLiteRtLmClient,
          );
          if (!scoreResult) {
            debugLogger.warn(
              '[Routing] GemmaNumericalScorer returned no score. Falling back to remote numerical scorer.',
            );
          }
        } catch (gemmaError) {
          debugLogger.warn(
            '[Routing] GemmaNumericalScorer failed. Falling back to remote numerical scorer:',
            gemmaError,
          );
        }
      }

      if (!scoreResult) {
        scoreResult = await this.remoteScorer.score(
          context,
          config,
          baseLlmClient,
          localLiteRtLmClient,
        );
      }

      if (!scoreResult) {
        return null;
      }

      const sourcePrefix =
        scoreResult.scorerSource === 'gemma'
          ? 'GemmaNumericalClassifier'
          : 'NumericalClassifier';

      if (hasCustomNumericalRoutingRules(config)) {
        const customRules = getCustomNumericalRoutingRules(config);
        const effectiveRules = resolveEffectiveNumericalRules(
          customRules,
          requestedModel,
          config,
        );
        const selection = selectAvailableTargetForScore(
          effectiveRules,
          scoreResult.score,
          config.getModelAvailabilityService(),
        );

        if (!selection) {
          debugLogger.warn(
            '[Routing] Numerical classifier found no available model in configured numericalRouting rules. Bypassing.',
          );
          return null;
        }

        const { matchedRule, selectedModel, fallbackUsed } = selection;
        const fallbackNote = fallbackUsed
          ? ` (fallback from ${matchedRule.resolvedModel})`
          : '';
        const latencyMs = Date.now() - startTime;

        return {
          model: selectedModel,
          metadata: {
            source: `${sourcePrefix} (Custom)`,
            latencyMs,
            reasoning: `[Score: ${scoreResult.score} / Rule: <=${matchedRule.maxScore} -> ${selectedModel}${fallbackNote}] ${scoreResult.reasoning}`,
            classifierThreshold: 'custom',
          },
        };
      }

      const { threshold, groupLabel, modelAlias } =
        await this.getRoutingDecision(scoreResult.score, config);
      const [useGemini3_1, useCustomToolModel] = await Promise.all([
        config.getGemini31Launched(),
        config.getUseCustomToolModel(),
      ]);
      const useLatestFlash = config.hasLatestFlashGAAccess?.() ?? false;
      const useLatestFlashLite = config.hasLatestFlashLiteGAAccess?.() ?? false;
      const selectedModel = normalizeModelId(
        resolveClassifierModel(
          normalizeModelId(requestedModel),
          modelAlias,
          useGemini3_1,
          useCustomToolModel,
          config.getHasAccessToPreviewModel?.() ?? true,
          config,
          useLatestFlash,
          useLatestFlashLite,
        ),
      );

      const service = config.getModelAvailabilityService();
      const snapshot = service.snapshot(selectedModel);

      if (!snapshot.available) {
        debugLogger.warn(
          `[Routing] Numerical classifier selected unavailable model ${selectedModel} (${snapshot.reason}). Bypassing.`,
        );
        return null;
      }

      const latencyMs = Date.now() - startTime;

      return {
        model: selectedModel,
        metadata: {
          source: `${sourcePrefix} (${groupLabel})`,
          latencyMs,
          reasoning: `[Score: ${scoreResult.score} / Threshold: ${threshold}] ${scoreResult.reasoning}`,
        },
      };
    } catch (error) {
      debugLogger.warn(`[Routing] NumericalClassifierStrategy failed:`, error);
      return null;
    }
  }

  private async getRoutingDecision(
    score: number,
    config: Config,
  ): Promise<{
    threshold: number;
    groupLabel: string;
    modelAlias: typeof FLASH_MODEL | typeof PRO_MODEL;
  }> {
    const threshold = await config.getResolvedClassifierThreshold();
    const remoteThresholdValue = await config.getClassifierThreshold();

    let groupLabel: string;
    if (threshold === remoteThresholdValue) {
      groupLabel = 'Remote';
    } else {
      groupLabel = 'Default';
    }

    const modelAlias = score >= threshold ? PRO_MODEL : FLASH_MODEL;

    return { threshold, groupLabel, modelAlias };
  }
}
