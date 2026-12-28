/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export const bytesToMB = (bytes: number): number => bytes / (1024 * 1024);

export const formatBytes = (bytes: number): string => {
  // Choose the unit from the value after rounding to that unit's display
  // precision. Selecting the unit from the raw byte count lets values just
  // below a boundary round up to "1024.0 KB" or "1024.0 MB".
  const kb = (bytes / 1024).toFixed(1);
  if (Number(kb) < 1024) {
    return `${kb} KB`;
  }
  const mb = bytesToMB(bytes).toFixed(1);
  if (Number(mb) < 1024) {
    return `${mb} MB`;
  }
  const gb = (bytes / (1024 * 1024 * 1024)).toFixed(2);
  return `${gb} GB`;
};
