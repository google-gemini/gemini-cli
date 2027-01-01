/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { selectModelForAvailability } from '../../availability/policyHelpers.js';
import type { Config } from '../../config/config.js';
import { isAutoModel, resolveModel } from '../../config/models.js';
import type { BaseLlmClient } from '../../core/baseLlmClient.js';
import type {
  RoutingContext,
  RoutingDecision,
  RoutingStrategy,
} from '../routingStrategy.js';
import type { LocalLiteRtLmClient } from '../../core/localLiteRtLmClient.js';
import {
  getCustomNumericalRoutingRules,
  hasCustomNumericalRoutingRules,
  resolveEffectiveNumericalRules,
} from './numericalRoutingUtils.js';

export class FallbackStrategy implements RoutingStrategy {
  readonly name = 'fallback';

  async route(
    context: RoutingContext,
    config: Config,
    _baseLlmClient: BaseLlmClient,
    _localLiteRtLmClient: LocalLiteRtLmClient,
  ): Promise<RoutingDecision | null> {
    const requestedModel = context.requestedModel ?? config.getModel();
    const resolvedModel = resolveModel(
      requestedModel,
      config.getGemini31LaunchedSync?.() ?? false,
      config.getUseCustomToolModelSync?.() ?? false,
      config.getHasAccessToPreviewModel?.() ?? true,
      config,
      config.hasLatestFlashGAAccess?.() ?? false,
      config.hasLatestFlashLiteGAAccess?.() ?? false,
    );
    const service = config.getModelAvailabilityService();

    let unavailableReason: string | undefined;

    if (
      isAutoModel(requestedModel, config) &&
      hasCustomNumericalRoutingRules(config)
    ) {
      const effectiveRules = resolveEffectiveNumericalRules(
        getCustomNumericalRoutingRules(config),
        requestedModel,
        config,
      );
      const candidateModels = [
        ...new Set(effectiveRules.map((rule) => rule.resolvedModel)),
      ];

      let firstReason: string | undefined;
      for (const candidateModel of candidateModels) {
        const candidateSnapshot = service.snapshot(candidateModel);
        if (candidateSnapshot.available) {
          return null;
        }
        firstReason ??= candidateSnapshot.reason;
      }
      unavailableReason = firstReason;
    } else {
      const snapshot = service.snapshot(resolvedModel);
      if (snapshot.available) {
        return null;
      }
      unavailableReason = snapshot.reason;
    }

    const selection = selectModelForAvailability(config, requestedModel);

    if (
      selection?.selectedModel &&
      selection.selectedModel !== requestedModel &&
      selection.selectedModel !== resolvedModel
    ) {
      return {
        model: selection.selectedModel,
        metadata: {
          source: this.name,
          latencyMs: 0,
          reasoning: `Model ${requestedModel} is unavailable (${unavailableReason}). Using fallback: ${selection.selectedModel}`,
        },
      };
    }

    return null;
  }
}
