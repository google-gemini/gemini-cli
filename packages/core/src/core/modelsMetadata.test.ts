/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  parseDescriptorFacts,
  registerModelListingFacts,
  getModelMetadataFacts,
  clearModelMetadataFacts,
  type OciDescriptor,
} from './modelsMetadata.js';

function makeDescriptor(
  payload: unknown,
  overrides: Partial<OciDescriptor> = {},
): OciDescriptor {
  const raw = Buffer.from(
    typeof payload === 'string' ? payload : JSON.stringify(payload),
    'utf8',
  );
  const digest = 'sha256:' + createHash('sha256').update(raw).digest('hex');
  return {
    mediaType: 'application/json',
    size: raw.length,
    digest,
    data: raw.toString('base64'),
    ...overrides,
  };
}

describe('modelsMetadata', () => {
  beforeEach(() => {
    clearModelMetadataFacts();
  });

  it('parses valid application/json descriptor with exact size and sha256', () => {
    const warn = vi.fn();
    const desc = makeDescriptor(
      {
        layer: 'model',
        limit: { context: 1_048_576, output: 65_536 },
      },
      { mediaType: 'application/json; charset=utf-8' },
    );

    const facts = parseDescriptorFacts(
      { id: 'gemini-2.5-pro', describedby: [desc] },
      warn,
    );

    expect(facts).toEqual({
      layer: 'model',
      context: 1_048_576,
      output: 65_536,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('selects the first application/json descriptor when multiple descriptors exist', () => {
    const warn = vi.fn();
    const textDesc = makeDescriptor('not json', { mediaType: 'text/plain' });
    const jsonDesc1 = makeDescriptor({
      layer: 'model',
      limit: { context: 200_000, output: 16_384 },
    });
    const jsonDesc2 = makeDescriptor({
      layer: 'model',
      limit: { context: 100, output: 100 },
    });

    const facts = parseDescriptorFacts(
      { id: 'custom-model', describedby: [textDesc, jsonDesc1, jsonDesc2] },
      warn,
    );

    expect(facts).toEqual({
      layer: 'model',
      context: 200_000,
      output: 16_384,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns undefined without warning when describedby is absent', () => {
    const warn = vi.fn();
    expect(
      parseDescriptorFacts({ id: 'gemini-2.5-pro' }, warn),
    ).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns and returns undefined when digest does not match (tampered data)', () => {
    const warn = vi.fn();
    const original = makeDescriptor({ limit: { context: 1000, output: 100 } });
    const tampered = Buffer.from(
      JSON.stringify({ limit: { context: 9999, output: 100 } }),
      'utf8',
    );
    const facts = parseDescriptorFacts(
      {
        id: 'gemini-2.5-pro',
        describedby: [
          {
            ...original,
            size: tampered.length,
            data: tampered.toString('base64'),
          },
        ],
      },
      warn,
    );

    expect(facts).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('digest mismatch'),
    );
  });

  it('warns and returns undefined on size mismatch', () => {
    const warn = vi.fn();
    const desc = makeDescriptor({ limit: { context: 1000 } }, { size: 999 });

    const facts = parseDescriptorFacts(
      { id: 'gemini-2.5-pro', describedby: [desc] },
      warn,
    );

    expect(facts).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('size mismatch'));
  });

  it('warns and returns undefined on urls-only descriptor without inline data', () => {
    const warn = vi.fn();
    const desc = makeDescriptor({ limit: { context: 1000 } });
    delete desc.data;
    desc.urls = ['https://example.com/facts.json'];

    const facts = parseDescriptorFacts(
      { id: 'gemini-2.5-pro', describedby: [desc] },
      warn,
    );

    expect(facts).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('no inline data'),
    );
  });

  it('ignores non-integer or negative limits while keeping valid ones', () => {
    const warn = vi.fn();
    const desc = makeDescriptor({
      layer: 'model',
      limit: { context: -1, output: 32_768 },
    });

    const facts = parseDescriptorFacts(
      { id: 'gemini-2.5-pro', describedby: [desc] },
      warn,
    );

    expect(facts).toEqual({ layer: 'model', output: 32_768 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('limit.context'));
  });

  it('warns and returns undefined on invalid JSON payload', () => {
    const warn = vi.fn();
    const desc = makeDescriptor('{not valid json');

    const facts = parseDescriptorFacts(
      { id: 'gemini-2.5-pro', describedby: [desc] },
      warn,
    );

    expect(facts).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid JSON'));
  });

  it('warns and returns undefined on invalid base64 payload', () => {
    const warn = vi.fn();
    const desc = makeDescriptor(
      { limit: { context: 1000 } },
      {
        data: '!!!not-base64!!!',
        size: 0,
      },
    );

    const facts = parseDescriptorFacts(
      { id: 'gemini-2.5-pro', describedby: [desc] },
      warn,
    );

    expect(facts).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('invalid base64'),
    );
  });

  it('warns and returns undefined on invalid sha256 digest format without throwing', () => {
    const warn = vi.fn();
    const desc = makeDescriptor(
      { limit: { context: 1000 } },
      { digest: 'sha512:abcd' },
    );

    const facts = parseDescriptorFacts(
      { id: 'gemini-2.5-pro', describedby: [desc] },
      warn,
    );

    expect(facts).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('invalid sha256 digest'),
    );
  });

  it('warns and returns undefined when JSON payload is not a plain object', () => {
    const warn = vi.fn();
    const desc = makeDescriptor([1, 2, 3]);

    const facts = parseDescriptorFacts(
      { id: 'gemini-2.5-pro', describedby: [desc] },
      warn,
    );

    expect(facts).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('not a JSON object'),
    );
  });

  it('registers and clears listing facts in the registry', () => {
    const warn = vi.fn();
    const registered = registerModelListingFacts(
      {
        data: [
          {
            id: 'gemini-2.5-pro',
            describedby: [
              makeDescriptor({
                layer: 'model',
                limit: { context: 2_000_000, output: 32_768 },
              }),
            ],
          },
          {
            id: 'no-facts-model',
          },
        ],
      },
      warn,
    );

    expect(registered.size).toBe(1);
    expect(getModelMetadataFacts('gemini-2.5-pro')).toEqual({
      layer: 'model',
      context: 2_000_000,
      output: 32_768,
    });
    expect(getModelMetadataFacts('no-facts-model')).toBeUndefined();

    clearModelMetadataFacts();
    expect(getModelMetadataFacts('gemini-2.5-pro')).toBeUndefined();
  });
});
