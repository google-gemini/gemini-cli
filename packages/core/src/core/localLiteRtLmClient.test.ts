/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { LocalLiteRtLmClient } from './localLiteRtLmClient.js';
import type { Config } from '../config/config.js';
import { GoogleGenAI } from '@google/genai';

const mockGenerateContent = vi.fn();

vi.mock('@google/genai', () => {
  const GoogleGenAI = vi.fn().mockImplementation(() => ({
    models: {
      generateContent: mockGenerateContent,
    },
  }));
  return { GoogleGenAI };
});

describe('LocalLiteRtLmClient', () => {
  let mockConfig: Config;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGenerateContent.mockClear();

    mockConfig = {
      getGemmaModelRouterSettings: vi.fn().mockReturnValue({
        classifier: {
          host: 'http://test-host:1234',
          model: 'gemma:latest',
        },
      }),
    } as unknown as Config;
  });

  it('should successfully call generateJson and return parsed JSON', async () => {
    mockGenerateContent.mockResolvedValue({
      text: '{"key": "value"}',
    });

    const client = new LocalLiteRtLmClient(mockConfig);
    const result = await client.generateJson([], 'test-instruction');

    expect(result).toEqual({ key: 'value' });
    expect(GoogleGenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        apiVersion: 'v1beta',
        httpOptions: expect.objectContaining({
          baseUrl: 'http://test-host:1234',
        }),
      }),
    );
    expect(mockGenerateContent).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gemma:latest',
        config: expect.objectContaining({
          responseMimeType: 'application/json',
          temperature: 0,
        }),
      }),
    );
  });

  it('should throw an error if the API response has no text', async () => {
    mockGenerateContent.mockResolvedValue({
      text: null,
    });

    const client = new LocalLiteRtLmClient(mockConfig);
    await expect(client.generateJson([], 'test-instruction')).rejects.toThrow(
      'Invalid response from Local Gemini API: No text found',
    );
  });

  it('should throw if the JSON is malformed', async () => {
    mockGenerateContent.mockResolvedValue({
      text: `{
  “key”: ‘value’,
}`, // Smart quotes, trailing comma
    });

    const client = new LocalLiteRtLmClient(mockConfig);
    await expect(client.generateJson([], 'test-instruction')).rejects.toThrow(
      SyntaxError,
    );
  });

  it('should add reminder to the last user message', async () => {
    mockGenerateContent.mockResolvedValue({
      text: '{"key": "value"}',
    });

    const client = new LocalLiteRtLmClient(mockConfig);
    await client.generateJson(
      [{ role: 'user', parts: [{ text: 'initial prompt' }] }],
      'test-instruction',
      'test-reminder',
    );

    const calledContents =
      vi.mocked(mockGenerateContent).mock.calls[0][0].contents;
    expect(calledContents.at(-1)?.parts[0].text).toBe(
      `initial prompt

test-reminder`,
    );
  });

  it('should pass abortSignal to generateContent', async () => {
    mockGenerateContent.mockResolvedValue({
      text: '{"key": "value"}',
    });

    const client = new LocalLiteRtLmClient(mockConfig);
    const controller = new AbortController();
    await client.generateJson(
      [],
      'test-instruction',
      undefined,
      controller.signal,
    );

    expect(mockGenerateContent).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          abortSignal: controller.signal,
        }),
      }),
    );
  });

  it('should strip ```json markdown code fences before parsing JSON', async () => {
    mockGenerateContent.mockResolvedValue({
      text: '```json\n{"complexity_reasoning": "Simple task.", "complexity_score": 15}\n```',
    });

    const client = new LocalLiteRtLmClient(mockConfig);
    const result = await client.generateJson([], 'test-instruction');

    expect(result).toEqual({
      complexity_reasoning: 'Simple task.',
      complexity_score: 15,
    });
  });

  it('should strip bare ``` markdown code fences with surrounding whitespace before parsing JSON', async () => {
    mockGenerateContent.mockResolvedValue({
      text: '  ```\r\n  {"key": "value"}\r\n  ```  ',
    });

    const client = new LocalLiteRtLmClient(mockConfig);
    const result = await client.generateJson([], 'test-instruction');

    expect(result).toEqual({ key: 'value' });
  });

  it('should throw if markdown code fences contain empty or invalid JSON', async () => {
    mockGenerateContent.mockResolvedValue({
      text: '```json\n\n```',
    });

    const client = new LocalLiteRtLmClient(mockConfig);
    await expect(client.generateJson([], 'test-instruction')).rejects.toThrow(
      SyntaxError,
    );
  });

  it('should throw if parsed JSON is not a plain object', async () => {
    mockGenerateContent.mockResolvedValue({
      text: '```json\n[1, 2, 3]\n```',
    });

    const client = new LocalLiteRtLmClient(mockConfig);
    await expect(client.generateJson([], 'test-instruction')).rejects.toThrow(
      'Invalid JSON response format from Local LLM',
    );
  });

  it('should strip compact single-line ```json{...}``` fences without whitespace', async () => {
    mockGenerateContent.mockResolvedValue({
      text: '```json{"complexity_score":10,"complexity_reasoning":"trivial"}```',
    });

    const client = new LocalLiteRtLmClient(mockConfig);
    const result = await client.generateJson([], 'test-instruction');
    expect(result).toEqual({
      complexity_score: 10,
      complexity_reasoning: 'trivial',
    });
  });
});
