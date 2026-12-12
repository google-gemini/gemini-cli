/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { Type } from '@google/genai';
import { resolveToolDeclaration } from './resolver.js';
import { getToolFamily } from './modelFamilyService.js';
import type { ToolDefinition } from './types.js';

describe('resolveToolDeclaration', () => {
  const mockDefinition: ToolDefinition = {
    base: {
      name: 'test_tool',
      description: 'A test tool description',
      parameters: {
        type: Type.OBJECT,
        properties: {
          param1: { type: Type.STRING },
        },
      },
    },
  };

  it('should return the base definition when no modelId is provided', () => {
    const result = resolveToolDeclaration(mockDefinition);
    expect(result).toEqual(mockDefinition.base);
  });

  it('should return overridden description when modelId matches override criteria', () => {
    const definitionWithOverride: ToolDefinition = {
      ...mockDefinition,
      overrides: (modelId: string) => {
        if (modelId === 'special-model') {
          return { description: 'Overridden description' };
        }
        return undefined;
      },
    };

    const result = resolveToolDeclaration(
      definitionWithOverride,
      'special-model',
    );
    expect(result.description).toBe('Overridden description');
    expect(result.name).toBe(mockDefinition.base.name);
  });

  it('should return base definition when modelId does not match override criteria', () => {
    const definitionWithOverride: ToolDefinition = {
      ...mockDefinition,
      overrides: (modelId: string) => {
        if (modelId === 'special-model') {
          return { description: 'Overridden description' };
        }
        return undefined;
      },
    };

    const result = resolveToolDeclaration(
      definitionWithOverride,
      'regular-model',
    );
    expect(result.description).toBe(mockDefinition.base.description);
  });

  it('should return the base definition when a modelId is provided but no overrides exist', () => {
    const result = resolveToolDeclaration(mockDefinition, 'gemini-1.5-pro');
    expect(result).toEqual(mockDefinition.base);
  });
});

describe('getToolFamily', () => {
  it('should return gemini-3 for Gemini 3+ models', () => {
    expect(getToolFamily('gemini-3-pro-preview')).toBe('gemini-3');
    expect(getToolFamily('gemini-4-argon')).toBe('gemini-3');
    expect(getToolFamily('gemini-4-carbon')).toBe('gemini-3');
    expect(getToolFamily('gemini-4-neon')).toBe('gemini-3');
    expect(getToolFamily('gemini-4-hydrogen')).toBe('gemini-3');
    expect(getToolFamily('gemini-4.5-pro')).toBe('gemini-3');
    expect(getToolFamily('gemini-5-pro')).toBe('gemini-3');
  });

  it('should return default-legacy for older, custom, or missing models', () => {
    expect(getToolFamily('gemini-2.5-pro')).toBe('default-legacy');
    expect(getToolFamily('gemma-4-31b-it')).toBe('default-legacy');
    expect(getToolFamily('custom-model')).toBe('default-legacy');
    expect(getToolFamily(undefined)).toBe('default-legacy');
  });
});
