/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { resolveToRealPath } from '@google/gemini-cli-core/src/utils/paths.js';

/**
 * Compares two filesystem paths, resolving symlinks and treating them
 * case-insensitively on Windows and macOS.
 */
export function isSamePath(a: string, b: string): boolean {
  const resolvedA = resolveToRealPath(a) || path.resolve(a);
  const resolvedB = resolveToRealPath(b) || path.resolve(b);
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return resolvedA.toLowerCase() === resolvedB.toLowerCase();
  }
  return resolvedA === resolvedB;
}
