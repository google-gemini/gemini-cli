/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { DefaultStrategy } from './defaultStrategy.js';
import type { RoutingContext } from '../routingStrategy.js';
import type { BaseLlmClient } from '../../core/baseLlmClient.js';
import type { LocalLiteRtLmClient } from '../../core/localLiteRtLmClient.js';
import {
  DEFAULT_GEMINI_MODEL,
  PREVIEW_GEMINI_MODEL,
  PREVIEW_GEMINI_MODEL_AUTO,
  DEFAULT_GEMINI_MODEL_AUTO,
  GEMINI_MODEL_ALIAS_AUTO,
  PREVIEW_GEMINI_FLASH_MODEL,
} from '../../config/models.js';
import type { Config } from '../../config/config.js';

describe('DefaultStrategy', () => {
  it('should route to the default model when requested model is default auto', async () => {
    const strategy = new DefaultStrategy();
    const mockContext = {} as RoutingContext;
    const mockConfig = {
      getModel: vi.fn().mockReturnValue(DEFAULT_GEMINI_MODEL_AUTO),
    } as unknown as Config;
    const mockClient = {} as BaseLlmClient;
    const mockLocalLiteRtLmClient = {} as LocalLiteRtLmClient;

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toEqual({
      model: DEFAULT_GEMINI_MODEL,
      metadata: {
        source: 'default',
        latencyMs: 0,
        reasoning: `Routing to default model: ${DEFAULT_GEMINI_MODEL}`,
      },
    });
  });

  it('should route to the preview model when requested model is preview auto', async () => {
    const strategy = new DefaultStrategy();
    const mockContext = {} as RoutingContext;
    const mockConfig = {
      getModel: vi.fn().mockReturnValue(PREVIEW_GEMINI_MODEL_AUTO),
    } as unknown as Config;
    const mockClient = {} as BaseLlmClient;
    const mockLocalLiteRtLmClient = {} as LocalLiteRtLmClient;

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toEqual({
      model: PREVIEW_GEMINI_MODEL,
      metadata: {
        source: 'default',
        latencyMs: 0,
        reasoning: `Routing to default model: ${PREVIEW_GEMINI_MODEL}`,
      },
    });
  });

  it('should route to the default model when requested model is auto', async () => {
    const strategy = new DefaultStrategy();
    const mockContext = {} as RoutingContext;
    const mockConfig = {
      getModel: vi.fn().mockReturnValue(GEMINI_MODEL_ALIAS_AUTO),
    } as unknown as Config;
    const mockClient = {} as BaseLlmClient;
    const mockLocalLiteRtLmClient = {} as LocalLiteRtLmClient;

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toEqual({
      model: PREVIEW_GEMINI_MODEL,
      metadata: {
        source: 'default',
        latencyMs: 0,
        reasoning: `Routing to default model: ${PREVIEW_GEMINI_MODEL}`,
      },
    });
  });

  // this should not happen, adding the test just in case it happens.
  it('should route to the same model if it is not an auto mode', async () => {
    const strategy = new DefaultStrategy();
    const mockContext = {} as RoutingContext;
    const mockConfig = {
      getModel: vi.fn().mockReturnValue(PREVIEW_GEMINI_FLASH_MODEL),
    } as unknown as Config;
    const mockClient = {} as BaseLlmClient;
    const mockLocalLiteRtLmClient = {} as LocalLiteRtLmClient;

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toEqual({
      model: PREVIEW_GEMINI_FLASH_MODEL,
      metadata: {
        source: 'default',
        latencyMs: 0,
        reasoning: `Routing to default model: ${PREVIEW_GEMINI_FLASH_MODEL}`,
      },
    });
  });

  it('should route to gemini-3.1-pro-preview-customtools when auto and custom tools are enabled', async () => {
    const strategy = new DefaultStrategy();
    const mockContext = {} as RoutingContext;
    const mockConfig = {
      getModel: vi.fn().mockReturnValue(GEMINI_MODEL_ALIAS_AUTO),
      getGemini31LaunchedSync: vi.fn().mockReturnValue(true),
      getUseCustomToolModelSync: vi.fn().mockReturnValue(true),
      getHasAccessToPreviewModel: vi.fn().mockReturnValue(true),
    } as unknown as Config;
    const mockClient = {} as BaseLlmClient;
    const mockLocalLiteRtLmClient = {} as LocalLiteRtLmClient;

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision.model).toBe('gemini-3.1-pro-preview-customtools');
  });

  it('should respect context.requestedModel when config model is concrete', async () => {
    const strategy = new DefaultStrategy();
    const mockContext = {
      requestedModel: GEMINI_MODEL_ALIAS_AUTO,
    } as RoutingContext;
    const mockConfig = {
      getModel: vi.fn().mockReturnValue('gemini-2.5-flash'),
      getHasAccessToPreviewModel: vi.fn().mockReturnValue(true),
    } as unknown as Config;
    const mockClient = {} as BaseLlmClient;
    const mockLocalLiteRtLmClient = {} as LocalLiteRtLmClient;

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toEqual({
      model: PREVIEW_GEMINI_MODEL,
      metadata: {
        source: 'default',
        latencyMs: 0,
        reasoning: `Routing to default model: ${PREVIEW_GEMINI_MODEL}`,
      },
    });
  });

  it('should select the explicit maxScore 100 ceiling band instead of Pro for custom numerical rules', async () => {
    const strategy = new DefaultStrategy();
    const mockContext = {
      requestedModel: GEMINI_MODEL_ALIAS_AUTO,
    } as RoutingContext;
    const snapshot = vi.fn().mockReturnValue({ available: true });
    const mockConfig = {
      getModel: vi.fn().mockReturnValue('gemini-2.5-flash'),
      getHasAccessToPreviewModel: vi.fn().mockReturnValue(true),
      getModelAvailabilityService: vi.fn().mockReturnValue({ snapshot }),
      modelConfigService: {
        getNumericalRoutingRules: vi.fn().mockReturnValue([
          { maxScore: 50, model: 'gemini-2.5-flash' },
          { maxScore: 100, model: PREVIEW_GEMINI_FLASH_MODEL },
        ]),
        hasAlias: vi.fn().mockReturnValue(false),
      },
    } as unknown as Config;
    const mockClient = {} as BaseLlmClient;
    const mockLocalLiteRtLmClient = {} as LocalLiteRtLmClient;

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toEqual({
      model: PREVIEW_GEMINI_FLASH_MODEL,
      metadata: {
        source: 'default',
        latencyMs: 0,
        reasoning: `Routing to default model: ${PREVIEW_GEMINI_FLASH_MODEL}`,
      },
    });
    expect(snapshot).toHaveBeenCalledWith(PREVIEW_GEMINI_FLASH_MODEL);
  });

  it('should walk downward to the first available configured band when the highest band is unavailable', async () => {
    const strategy = new DefaultStrategy();
    const mockContext = {} as RoutingContext;
    const snapshot = vi.fn((model: string) =>
      model === PREVIEW_GEMINI_FLASH_MODEL
        ? { available: false, reason: 'quota' }
        : { available: true },
    );
    const mockConfig = {
      getModel: vi.fn().mockReturnValue(GEMINI_MODEL_ALIAS_AUTO),
      getHasAccessToPreviewModel: vi.fn().mockReturnValue(true),
      getModelAvailabilityService: vi.fn().mockReturnValue({ snapshot }),
      modelConfigService: {
        getNumericalRoutingRules: vi.fn().mockReturnValue([
          { maxScore: 50, model: 'gemini-2.5-flash' },
          { maxScore: 100, model: PREVIEW_GEMINI_FLASH_MODEL },
        ]),
        hasAlias: vi.fn().mockReturnValue(false),
      },
    } as unknown as Config;
    const mockClient = {} as BaseLlmClient;
    const mockLocalLiteRtLmClient = {} as LocalLiteRtLmClient;

    const decision = await strategy.route(
      mockContext,
      mockConfig,
      mockClient,
      mockLocalLiteRtLmClient,
    );

    expect(decision).toEqual({
      model: 'gemini-2.5-flash',
      metadata: {
        source: 'default',
        latencyMs: 0,
        reasoning: 'Routing to default model: gemini-2.5-flash',
      },
    });
    expect(snapshot).toHaveBeenNthCalledWith(1, PREVIEW_GEMINI_FLASH_MODEL);
    expect(snapshot).toHaveBeenNthCalledWith(2, 'gemini-2.5-flash');
  });
});
