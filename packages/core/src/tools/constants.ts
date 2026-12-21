/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { isGemini3Model } from '../config/models.js';
import { coreEvents } from '../utils/events.js';

export const DEFAULT_TOTAL_MAX_MATCHES = 100;
export const DEFAULT_SEARCH_TIMEOUT_MS = 30000;

export const DEFAULT_MAX_FUNCTION_DECLARATIONS = 128;
export const MODERN_MAX_FUNCTION_DECLARATIONS = 512;

export function getMaxFunctionDeclarations(modelId?: string): number {
  const envVal =
    process.env['GEMINI_MAX_FUNCTION_DECLARATIONS'] ??
    process.env['GEMINI_MAX_TOOLS'];
  if (envVal) {
    const parsed = parseInt(envVal, 10);
    if (!isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }
  if (modelId && isGemini3Model(modelId)) {
    return MODERN_MAX_FUNCTION_DECLARATIONS;
  }
  return DEFAULT_MAX_FUNCTION_DECLARATIONS;
}

const emittedToolLimitWarnings = new Set<string>();

export function emitToolLimitWarningOnce(message: string): void {
  if (!emittedToolLimitWarnings.has(message)) {
    emittedToolLimitWarnings.add(message);
    coreEvents.emitFeedback('warning', message);
  }
}

export function resetToolLimitWarningDeduplicationForTesting(): void {
  emittedToolLimitWarnings.clear();
}
