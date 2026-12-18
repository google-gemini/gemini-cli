/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { debugLogger } from '../utils/debugLogger.js';

export interface OciDescriptor {
  mediaType?: string;
  digest?: string;
  size?: number;
  data?: string;
  urls?: string[];
  [key: string]: unknown;
}

export interface ModelListingItem {
  id?: string;
  describedby?: OciDescriptor[];
  [key: string]: unknown;
}

export interface ModelsListing {
  data?: ModelListingItem[];
  [key: string]: unknown;
}

export interface ModelMetadataFacts {
  layer?: string;
  context?: number;
  output?: number;
}

export type MetadataWarnFn = (message: string) => void;

const defaultWarn: MetadataWarnFn = (message: string) => {
  debugLogger.warn(message);
};

const modelFactsRegistry = new Map<string, ModelMetadataFacts>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses and verifies a `models-metadata` (`describedby`) OCI descriptor
 * attached to a `/models` listing item (contracts C1-C3, C5).
 *
 * Any missing descriptor, digest/size mismatch, or malformed payload logs a
 * warning and returns `undefined` without throwing.
 */
export function parseDescriptorFacts(
  item: ModelListingItem,
  warn: MetadataWarnFn = defaultWarn,
): ModelMetadataFacts | undefined {
  if (!isPlainObject(item)) {
    warn('models-metadata: listing item is not an object');
    return undefined;
  }

  const descriptors = Array.isArray(item.describedby) ? item.describedby : [];
  if (descriptors.length === 0) {
    return undefined;
  }

  const desc = descriptors.find(
    (d) =>
      isPlainObject(d) &&
      typeof d.mediaType === 'string' &&
      d.mediaType.split(';')[0].trim().toLowerCase() === 'application/json',
  );

  if (!desc) {
    warn(
      `models-metadata: no application/json describedby descriptor for ${item.id ?? '<unknown>'}; behaving as without the integration`,
    );
    return undefined;
  }

  if (typeof desc.data !== 'string' || desc.data.length === 0) {
    warn(
      `models-metadata: descriptor for ${item.id ?? '<unknown>'} has no inline data (urls-only is not fetched here)`,
    );
    return undefined;
  }

  if (
    typeof desc.size !== 'number' ||
    !Number.isInteger(desc.size) ||
    desc.size < 0
  ) {
    warn(
      `models-metadata: descriptor for ${item.id ?? '<unknown>'} has invalid size: ${String(desc.size)}`,
    );
    return undefined;
  }

  if (
    typeof desc.digest !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/i.test(desc.digest)
  ) {
    warn(
      `models-metadata: descriptor for ${item.id ?? '<unknown>'} has invalid sha256 digest`,
    );
    return undefined;
  }

  const normalizedBase64 = desc.data.replace(/\s+/g, '');
  if (
    normalizedBase64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(normalizedBase64)
  ) {
    warn(`models-metadata: invalid base64 data for ${item.id ?? '<unknown>'}`);
    return undefined;
  }

  let raw: Buffer;
  try {
    raw = Buffer.from(normalizedBase64, 'base64');
  } catch (error) {
    warn(
      `models-metadata: failed to decode base64 data for ${item.id ?? '<unknown>'}: ${String(error)}`,
    );
    return undefined;
  }

  if (raw.length !== desc.size) {
    warn(
      `models-metadata: size mismatch for ${item.id ?? '<unknown>'}: descriptor says ${desc.size}, bytes are ${raw.length}`,
    );
    return undefined;
  }

  const actualHex = createHash('sha256').update(raw).digest('hex');
  const expectedHex = desc.digest.slice('sha256:'.length).toLowerCase();
  const actualBuffer = Buffer.from(actualHex, 'utf8');
  const expectedBuffer = Buffer.from(expectedHex, 'utf8');
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    warn(
      `models-metadata: digest mismatch for ${item.id ?? '<unknown>'}: descriptor says ${desc.digest}, bytes hash to sha256:${actualHex}`,
    );
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    warn(
      `models-metadata: invalid JSON facts for ${item.id ?? '<unknown>'}: ${String(error)}`,
    );
    return undefined;
  }

  if (!isPlainObject(parsed)) {
    warn(
      `models-metadata: facts payload for ${item.id ?? '<unknown>'} is not a JSON object`,
    );
    return undefined;
  }

  const facts: ModelMetadataFacts = {};
  const layer = parsed['layer'];
  if (typeof layer === 'string') {
    facts.layer = layer;
  }

  const limit = isPlainObject(parsed['limit']) ? parsed['limit'] : undefined;
  if (limit) {
    for (const key of ['context', 'output'] as const) {
      const value = limit[key];
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
        facts[key] = value;
      } else if (value !== undefined) {
        warn(
          `models-metadata: limit.${key} for ${item.id ?? '<unknown>'} is not a non-negative integer: ${String(value)} (ignored)`,
        );
      }
    }
  }

  return facts;
}

/**
 * Registers verified `models-metadata` facts from a `/models` listing response
 * (or array of listing items) into the in-memory facts registry.
 */
export function registerModelListingFacts(
  listing: ModelsListing | ModelListingItem[],
  warn: MetadataWarnFn = defaultWarn,
): Map<string, ModelMetadataFacts> {
  const items = Array.isArray(listing)
    ? listing
    : isPlainObject(listing) && Array.isArray(listing.data)
      ? listing.data
      : [];
  const registered = new Map<string, ModelMetadataFacts>();

  for (const item of items) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id) {
      continue;
    }
    const facts = parseDescriptorFacts(item, warn);
    if (facts && (facts.context !== undefined || facts.output !== undefined)) {
      modelFactsRegistry.set(item.id, facts);
      registered.set(item.id, facts);
    }
  }

  return registered;
}

/**
 * Returns verified `models-metadata` facts for `modelId`, if registered.
 */
export function getModelMetadataFacts(
  modelId: string,
): ModelMetadataFacts | undefined {
  return modelFactsRegistry.get(modelId);
}

/**
 * Clears all registered `models-metadata` facts (intended for testing).
 */
export function clearModelMetadataFacts(): void {
  modelFactsRegistry.clear();
}
