/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { MergeStrategy } from '../config/settingsSchema.js';

export type Mergeable =
  | string
  | number
  | boolean
  | null
  | undefined
  | object
  | Mergeable[];

export type MergeableObject = Record<string, Mergeable>;

function isPlainObject(item: unknown): item is MergeableObject {
  return !!item && typeof item === 'object' && !Array.isArray(item);
}

// The merged settings must not share arrays — or the objects inside them —
// with the sources: a later mutation of the result would otherwise rewrite
// the user's settings the values came from. Plain objects that the merge
// builds itself are fresh already; only values taken from a source need this.
function deepCloneValue(value: Mergeable): Mergeable {
  if (Array.isArray(value)) {
    return value.map(deepCloneValue);
  }
  if (isPlainObject(value)) {
    const copy: MergeableObject = {};
    for (const key of Object.keys(value)) {
      if (
        key === '__proto__' ||
        key === 'constructor' ||
        key === 'prototype'
      ) {
        continue;
      }
      copy[key] = deepCloneValue(value[key]);
    }
    return copy;
  }
  return value;
}

function mergeRecursively(
  target: MergeableObject,
  source: MergeableObject,
  getMergeStrategyForPath: (path: string[]) => MergeStrategy | undefined,
  path: string[] = [],
) {
  for (const key of Object.keys(source)) {
    // JSON.parse can create objects with __proto__ as an own property.
    // We must skip it to prevent prototype pollution.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    const srcValue = source[key];
    if (srcValue === undefined) {
      continue;
    }
    const newPath = [...path, key];
    const objValue = target[key];
    const mergeStrategy = getMergeStrategyForPath(newPath);

    if (mergeStrategy === MergeStrategy.SHALLOW_MERGE && objValue && srcValue) {
      const obj1 =
        typeof objValue === 'object' && objValue !== null ? objValue : {};
      const obj2 =
        typeof srcValue === 'object' && srcValue !== null ? srcValue : {};
      target[key] = deepCloneValue({ ...obj1, ...obj2 });
      continue;
    }

    if (Array.isArray(objValue)) {
      const srcArray = Array.isArray(srcValue) ? srcValue : [srcValue];
      if (mergeStrategy === MergeStrategy.CONCAT) {
        target[key] = deepCloneValue([...objValue, ...srcArray]);
        continue;
      }
      if (mergeStrategy === MergeStrategy.UNION) {
        target[key] = deepCloneValue([...new Set(objValue.concat(srcArray))]);
        continue;
      }
      // The default replaces the target array, and the source array must not
      // end up shared with the result.
      target[key] = deepCloneValue(srcArray);
      continue;
    }

    if (isPlainObject(objValue) && isPlainObject(srcValue)) {
      mergeRecursively(objValue, srcValue, getMergeStrategyForPath, newPath);
    } else if (Array.isArray(srcValue)) {
      // Unreachable through the Array.isArray(objValue) branch above only
      // when the target had no array here; the source array still must not
      // be shared.
      target[key] = deepCloneValue(srcValue);
    } else if (isPlainObject(srcValue)) {
      target[key] = {};
      mergeRecursively(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        target[key] as MergeableObject,
        srcValue,
        getMergeStrategyForPath,
        newPath,
      );
    } else {
      target[key] = srcValue;
    }
  }
  return target;
}

export function customDeepMerge(
  getMergeStrategyForPath: (path: string[]) => MergeStrategy | undefined,
  ...sources: MergeableObject[]
): MergeableObject {
  const result: MergeableObject = {};

  for (const source of sources) {
    if (source) {
      mergeRecursively(result, source, getMergeStrategyForPath);
    }
  }

  return result;
}
