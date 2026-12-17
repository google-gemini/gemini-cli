/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  calculateRequestTokenCount,
  estimateTokenCountSync,
} from './tokenCalculation.js';
import type { ContentGenerator } from '../core/contentGenerator.js';
import type { Part } from '@google/genai';

describe('tokenCalculation', () => {
  describe('calculateRequestTokenCount', () => {
    const mockContentGenerator = {
      countTokens: vi.fn(),
    } as unknown as ContentGenerator;

    const model = 'gemini-pro';

    it('should use countTokens API for media requests (images/files)', async () => {
      vi.mocked(mockContentGenerator.countTokens).mockResolvedValue({
        totalTokens: 100,
      });
      const request = [{ inlineData: { mimeType: 'image/png', data: 'data' } }];

      const count = await calculateRequestTokenCount(
        request,
        mockContentGenerator,
        model,
      );

      expect(count).toBe(100);
      expect(mockContentGenerator.countTokens).toHaveBeenCalled();
    });

    it('should estimate tokens locally for tool calls', async () => {
      vi.mocked(mockContentGenerator.countTokens).mockClear();
      const request = [{ functionCall: { name: 'foo', args: { bar: 'baz' } } }];

      const count = await calculateRequestTokenCount(
        request,
        mockContentGenerator,
        model,
      );

      expect(count).toBeGreaterThan(0);
      expect(mockContentGenerator.countTokens).not.toHaveBeenCalled();
    });

    it('should estimate tokens locally for simple ASCII text', async () => {
      vi.mocked(mockContentGenerator.countTokens).mockClear();
      // 12 chars. 12 * 0.25 = 3 tokens.
      const request = 'Hello world!';

      const count = await calculateRequestTokenCount(
        request,
        mockContentGenerator,
        model,
      );

      expect(count).toBe(3);
      expect(mockContentGenerator.countTokens).not.toHaveBeenCalled();
    });

    it('should estimate tokens locally for CJK text with higher weight', async () => {
      vi.mocked(mockContentGenerator.countTokens).mockClear();
      // 2 chars. 2 * 1.3 = 2.6 -> floor(2.6) = 2.
      const request = '你好';

      const count = await calculateRequestTokenCount(
        request,
        mockContentGenerator,
        model,
      );

      expect(count).toBeGreaterThanOrEqual(2);
      expect(mockContentGenerator.countTokens).not.toHaveBeenCalled();
    });

    it('should handle mixed content', async () => {
      vi.mocked(mockContentGenerator.countTokens).mockClear();
      // 'Hi': 2 * 0.25 = 0.5
      // '你好': 2 * 1.3 = 2.6
      // Total: 3.1 -> 3
      const request = 'Hi你好';

      const count = await calculateRequestTokenCount(
        request,
        mockContentGenerator,
        model,
      );

      expect(count).toBe(3);
      expect(mockContentGenerator.countTokens).not.toHaveBeenCalled();
    });

    it('should handle empty text', async () => {
      const request = '';
      const count = await calculateRequestTokenCount(
        request,
        mockContentGenerator,
        model,
      );
      expect(count).toBe(0);
    });

    it('should fallback to local estimation when countTokens API fails', async () => {
      vi.mocked(mockContentGenerator.countTokens).mockRejectedValue(
        new Error('API error'),
      );
      const request = [
        { text: 'Hello' },
        { inlineData: { mimeType: 'image/png', data: 'data' } },
      ];

      const count = await calculateRequestTokenCount(
        request,
        mockContentGenerator,
        model,
      );

      expect(count).toBe(3001);
      expect(mockContentGenerator.countTokens).toHaveBeenCalled();
    });

    it('should use fixed estimate for images in fallback', async () => {
      vi.mocked(mockContentGenerator.countTokens).mockRejectedValue(
        new Error('API error'),
      );
      const request = [
        { inlineData: { mimeType: 'image/png', data: 'large_data' } },
      ];

      const count = await calculateRequestTokenCount(
        request,
        mockContentGenerator,
        model,
      );

      expect(count).toBe(3000);
    });

    it('should use countTokens API for PDF requests', async () => {
      vi.mocked(mockContentGenerator.countTokens).mockResolvedValue({
        totalTokens: 5160,
      });
      const request = [
        { inlineData: { mimeType: 'application/pdf', data: 'pdf_data' } },
      ];

      const count = await calculateRequestTokenCount(
        request,
        mockContentGenerator,
        model,
      );

      expect(count).toBe(5160);
      expect(mockContentGenerator.countTokens).toHaveBeenCalled();
    });

    it('should use fixed estimate for PDFs in fallback', async () => {
      vi.mocked(mockContentGenerator.countTokens).mockRejectedValue(
        new Error('API error'),
      );
      const request = [
        { inlineData: { mimeType: 'application/pdf', data: 'large_pdf_data' } },
      ];

      const count = await calculateRequestTokenCount(
        request,
        mockContentGenerator,
        model,
      );

      // PDF estimate: 25800 tokens (~100 pages at 258 tokens/page)
      expect(count).toBe(25800);
    });
  });

  describe('estimateTokenCountSync', () => {
    it('should use fast heuristic for massive strings', () => {
      const massiveText = 'a'.repeat(200_000);
      // 200,000 / 4 = 50,000 tokens
      const parts: Part[] = [{ text: massiveText }];
      expect(estimateTokenCountSync(parts)).toBe(50000);
    });

    it('should estimate functionResponse without full stringification', () => {
      const toolResult = 'result'.repeat(1000); // 6000 chars
      const parts: Part[] = [
        {
          functionResponse: {
            name: 'my_tool',
            id: '123',
            response: { output: toolResult },
          },
        },
      ];

      const tokens = estimateTokenCountSync(parts);
      // payload ~6013 chars / 4 = 1503.25
      // name 7 / 4 = 1.75
      // total ~1505
      expect(tokens).toBeGreaterThan(1500);
      expect(tokens).toBeLessThan(1600);
    });

    it('should handle Gemini 3 multimodal nested parts in functionResponse', () => {
      const parts: Part[] = [
        {
          functionResponse: {
            name: 'multimodal_tool',
            id: '456',
            response: { status: 'success' },
            // Gemini 3 nested parts
            parts: [
              { inlineData: { mimeType: 'image/png', data: 'base64...' } },
              { text: 'Look at this image' },
            ] as Part[],
          },
        },
      ];

      const tokens = estimateTokenCountSync(parts);
      // image 3000 + text 4.5 + response 5 = ~3009.5
      expect(tokens).toBeGreaterThan(3000);
      expect(tokens).toBeLessThan(3100);
    });

    it('should respect the maximum recursion depth limit', () => {
      // Create a structure nested to depth 5 (exceeding limit of 3)
      const parts: Part[] = [
        {
          functionResponse: {
            name: 'd0',
            response: { val: 'a' }, // ~12 chars -> 3 tokens
            parts: [
              {
                functionResponse: {
                  name: 'd1',
                  response: { val: 'a' }, // ~12 chars -> 3 tokens
                  parts: [
                    {
                      functionResponse: {
                        name: 'd2',
                        response: { val: 'a' }, // ~12 chars -> 3 tokens
                        parts: [
                          {
                            functionResponse: {
                              name: 'd3',
                              response: { val: 'a' }, // ~12 chars -> 3 tokens
                              parts: [
                                {
                                  functionResponse: {
                                    name: 'd4',
                                    response: { val: 'a' },
                                  },
                                },
                              ] as Part[],
                            },
                          },
                        ] as Part[],
                      },
                    },
                  ] as Part[],
                },
              },
            ] as Part[],
          },
        },
      ];

      const tokens = estimateTokenCountSync(parts);
      // It should count d0, d1, d2, d3 (depth 0, 1, 2, 3) but NOT d4 (depth 4)
      // d0..d3: 4 * ~4 tokens = ~16
      expect(tokens).toBeGreaterThan(10);
      expect(tokens).toBeLessThan(30);
    });

    it('should respect the user supplied charsPerToken argument', () => {
      const text = 'abcdefghijkl'; // 12 chars
      const parts: Part[] = [{ text }];

      // Default (4 chars/token) -> 12 / 4 = 3 tokens
      expect(estimateTokenCountSync(parts)).toBe(3);

      // Override to 3 chars/token -> 12 / 3 = 4 tokens
      expect(estimateTokenCountSync(parts, 0, 3)).toBe(4);

      // Override to 2 chars/token -> 12 / 2 = 6 tokens
      expect(estimateTokenCountSync(parts, 0, 2)).toBe(6);

      // Verify massive strings also respect the argument
      const massiveText = 'a'.repeat(120_000); // Exceeds 100k
      const massiveParts: Part[] = [{ text: massiveText }];
      expect(estimateTokenCountSync(massiveParts, 0, 4)).toBe(30_000);
      expect(estimateTokenCountSync(massiveParts, 0, 3)).toBe(40_000);
    });

    it('should handle empty or nullish inputs gracefully', () => {
      expect(estimateTokenCountSync([])).toBe(0);
      expect(estimateTokenCountSync([{ text: '' }])).toBe(0);
      expect(estimateTokenCountSync([{} as Part])).toBe(0);
    });

    it('should avoid floating-point undercount drift when charsPerToken is not a power of two', () => {
      // With repeated `+= 1 / 3`, 6 ASCII chars accumulated 1.9999999999999998 -> floor 1 instead of 2.
      expect(estimateTokenCountSync([{ text: 'abcdef' }], 0, 3)).toBe(2);
      expect(estimateTokenCountSync([{ text: 'a'.repeat(300) }], 0, 3)).toBe(
        100,
      );
      expect(estimateTokenCountSync([{ text: 'abcdef你好' }], 0, 3)).toBe(5);
    });

    it('should handle ASCII, boundary U+007F/U+0080, CJK, and emoji surrogate pairs consistently', () => {
      // Pure ASCII including control chars and DEL (0x7f)
      expect(estimateTokenCountSync([{ text: '\x00\x1f\x7f!' }], 0, 4)).toBe(1);
      // U+0080 is non-ASCII (1.5 tokens) + 3 ASCII chars (0.75) = 2.25 -> 2
      expect(estimateTokenCountSync([{ text: 'abc\u0080' }], 0, 4)).toBe(2);
      // Emoji surrogate pair = 2 UTF-16 code units > 127 => 2 * 1.5 = 3
      expect(estimateTokenCountSync([{ text: '🚀' }], 0, 4)).toBe(3);
      // Mixed ASCII prefix + CJK tail (non-ASCII after ASCII start)
      expect(estimateTokenCountSync([{ text: 'abcdefgh你好' }], 0, 4)).toBe(5);
    });

    it('should match Buffer results when Buffer is unavailable in non-Node runtimes', () => {
      const cases: Array<[string, number]> = [
        ['abcdef', 3],
        ['a'.repeat(300), 3],
        ['\x00\x1f\x7f!', 4],
        ['abc\u0080', 4],
        ['abcdefgh你好', 4],
        ['🚀', 4],
        ['hello 🚀 world', 4],
        ['abc\uD800', 4],
        ['\uDC00xyz', 4],
        ['abc\uD800def\uDC00', 3],
      ];

      const expected = cases.map(([text, charsPerToken]) =>
        estimateTokenCountSync([{ text }], 0, charsPerToken),
      );

      vi.stubGlobal('Buffer', undefined);
      try {
        cases.forEach(([text, charsPerToken], index) => {
          expect(estimateTokenCountSync([{ text }], 0, charsPerToken)).toBe(
            expected[index],
          );
        });
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});
