/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import type { BaseLlmClient } from '../../core/baseLlmClient.js';
import type {
  RoutingContext,
  RoutingDecision,
  TerminalStrategy,
} from '../routingStrategy.js';
import { isAutoModel, resolveModel } from '../../config/models.js';
import type { LocalLiteRtLmClient } from '../../core/localLiteRtLmClient.js';
import {
  buildNumericalRoutingFallbackOrder,
  getCustomNumericalRoutingRules,
  hasCustomNumericalRoutingRules,
  resolveEffectiveNumericalRules,
} from './numericalRoutingUtils.js';

export class DefaultStrategy implements TerminalStrategy {
  readonly name = 'default';

  async route(
    context: RoutingContext,
    config: Config,
    _baseLlmClient: BaseLlmClient,
    _localLiteRtLmClient: LocalLiteRtLmClient,
  ): Promise<RoutingDecision> {
    const requestedModel = context.requestedModel ?? config.getModel();

    if (
      isAutoModel(requestedModel, config) &&
      hasCustomNumericalRoutingRules(config)
    ) {
      const effectiveRules = resolveEffectiveNumericalRules(
        getCustomNumericalRoutingRules(config),
        requestedModel,
        config,
      );
      if (effectiveRules.length > 0) {
        const orderedCandidates = buildNumericalRoutingFallbackOrder(
          effectiveRules.map((rule) => rule.resolvedModel),
          effectiveRules.length - 1,
        );
        const availabilityService = config.getModelAvailabilityService?.();
        let selectedModel = orderedCandidates[0];
        if (availabilityService) {
          for (const candidateModel of orderedCandidates) {
            if (availabilityService.snapshot(candidateModel).available) {
              selectedModel = candidateModel;
              break;
            }
          }
        }
        return {
          model: selectedModel,
          metadata: {
            source: this.name,
            latencyMs: 0,
            reasoning: `Routing to default model: ${selectedModel}`,
          },
        };
      }
    }

    const defaultModel = resolveModel(
      requestedModel,
      config.getGemini31LaunchedSync?.() ?? false,
      config.getUseCustomToolModelSync?.() ?? false,
      config.getHasAccessToPreviewModel?.() ?? true,
      config,
      config.hasLatestFlashGAAccess?.() ?? false,
      config.hasLatestFlashLiteGAAccess?.() ?? false,
    );
    return {
      model: defaultModel,
      metadata: {
        source: this.name,
        latencyMs: 0,
        reasoning: `Routing to default model: ${defaultModel}`,
      },
    };
  }
}
