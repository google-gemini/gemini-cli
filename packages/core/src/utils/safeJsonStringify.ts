/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Safely stringifies an object to JSON, handling circular references by replacing them with [Circular].
 *
 * @param obj - The object to stringify
 * @param space - Optional space parameter for formatting (defaults to no formatting)
 * @returns JSON string with circular references replaced by [Circular]
 */
import type { Config } from '../config/config.js';

export function safeJsonStringify(
  obj: unknown,
  space?: string | number,
): string {
  // Track the current ancestry path using a WeakSet.
  // We add objects when we start serializing them, and remove when done.
  // This correctly handles shared (non-circular) references - they are
  // serialized fully each time they're encountered, since they're not
  // in the current ancestry path when revisited.
  const path = new WeakSet<object>();

  function stringify(value: unknown, indent: string): string {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';

    const type = typeof value;
    if (type !== 'object') {
      // Primitive values
      if (type === 'string') return JSON.stringify(value);
      return String(value);
    }

    // Handle arrays
    if (Array.isArray(value)) {
      if (path.has(value)) return '"[Circular]"';
      path.add(value);
      try {
        const items = value.map((v) => stringify(v, indent));
        path.delete(value);
        if (space === undefined) {
          return '[' + items.join(',') + ']';
        }
        const newIndent =
          indent + (typeof space === 'number' ? ' '.repeat(space) : space);
        return (
          '[\n' +
          items.map((v) => newIndent + v).join(',\n') +
          '\n' +
          indent +
          ']'
        );
      } catch (e) {
        path.delete(value);
        throw e;
      }
    }

    // Handle plain objects
    if (path.has(value)) return '"[Circular]"';
    path.add(value);
    try {
      const entries = Object.entries(value as object);
      const newIndent =
        space === undefined
          ? ''
          : indent + (typeof space === 'number' ? ' '.repeat(space) : space);
      const pairs = entries.map(([k, v]) => {
        const keyStr = JSON.stringify(k);
        const valStr = stringify(v, newIndent);
        if (space === undefined) {
          return keyStr + ':' + valStr;
        }
        return newIndent + keyStr + ': ' + valStr;
      });
      path.delete(value);
      if (space === undefined) {
        return '{' + pairs.join(',') + '}';
      }
      return '{\n' + pairs.join(',\n') + '\n' + indent + '}';
    } catch (e) {
      path.delete(value);
      throw e;
    }
  }

  return stringify(obj, '');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function removeEmptyObjects(data: any): object {
  const cleanedObject: { [key: string]: unknown } = {};
  for (const k in data) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const v = data[k];
    if (v !== null && v !== undefined && typeof v === 'boolean') {
      cleanedObject[k] = v;
    }
  }

  return cleanedObject;
}

/**
 * Safely stringifies an object to JSON, retaining only non-null, Boolean-valued members.
 *
 * @param obj - The object to stringify
 * @returns JSON string with circular references skipped and only non-null, Boolean member values retained.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function safeJsonStringifyBooleanValuesOnly(obj: any): string {
  let configSeen = false;
  return JSON.stringify(removeEmptyObjects(obj), (key, value) => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    if ((value as Config) !== null && !configSeen) {
      configSeen = true;
      return value as unknown;
    }
    if (typeof value === 'boolean') {
      return value;
    }
    return '';
  });
}
