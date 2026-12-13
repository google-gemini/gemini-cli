/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import {
  isAutoModel,
  resolveClassifierModel,
  GEMINI_MODEL_ALIAS_FLASH,
  GEMINI_MODEL_ALIAS_PRO,
} from '../../config/models.js';
import type { BaseLlmClient } from '../../core/baseLlmClient.js';
import { ApprovalMode } from '../../policy/types.js';
import type {
  RoutingContext,
  RoutingDecision,
  RoutingStrategy,
} from '../routingStrategy.js';

/**
 * A strategy that routes based on the current ApprovalMode and plan status.
 *
 * - In PLAN mode: Routes to the PRO model for high-quality planning.
 * - In other modes with an approved plan: Routes to the FLASH model for efficient implementation.
 */
export class ApprovalModeStrategy implements RoutingStrategy {
  readonly name = 'approval-mode';

  async route(
    context: RoutingContext,
    config: Config,
    _baseLlmClient: BaseLlmClient,
  ): Promise<RoutingDecision | null> {
    const model = context.requestedModel ?? config.getModel();

    // This strategy only applies to "auto" models.
    if (!isAutoModel(model, config)) {
      return null;
    }

    if (!(await config.getPlanModeRoutingEnabled())) {
      return null;
    }

    const startTime = Date.now();
    const isPlanning = config.getApprovalMode() === ApprovalMode.PLAN;
    const approvedPlanPath = config.getApprovedPlanPath();
    if (!isPlanning && !approvedPlanPath) {
      return null;
    }

    const [useGemini3_1, useCustomToolModel, hasAccessToPreview] =
      await Promise.all([
        config.getGemini31Launched(),
        config.getUseCustomToolModel(),
        config.getHasAccessToPreviewModel(),
      ]);
    const useLatestFlash = config.hasLatestFlashGAAccess?.() ?? false;
    const useLatestFlashLite = config.hasLatestFlashLiteGAAccess?.() ?? false;

    const selectedModel = resolveClassifierModel(
      model,
      isPlanning ? GEMINI_MODEL_ALIAS_PRO : GEMINI_MODEL_ALIAS_FLASH,
      useGemini3_1,
      useCustomToolModel,
      hasAccessToPreview,
      config,
      useLatestFlash,
      useLatestFlashLite,
    );
    const availability = config.getModelAvailabilityService();
    if (!availability.snapshot(selectedModel).available) {
      return null;
    }

    return {
      model: selectedModel,
      metadata: {
        source: this.name,
        latencyMs: Date.now() - startTime,
        reasoning: isPlanning
          ? 'Routing to Pro model because ApprovalMode is PLAN.'
          : `Routing to Flash model because an approved plan exists at ${approvedPlanPath}.`,
      },
    };
  }
}
