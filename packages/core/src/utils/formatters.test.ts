/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';

import { bytesToMB, formatBytes } from './formatters.js';

describe('bytesToMB', () => {
  it('converts bytes to megabytes', () => {
    expect(bytesToMB(0)).toBe(0);
    expect(bytesToMB(512 * 1024)).toBeCloseTo(0.5, 5);
    expect(bytesToMB(5 * 1024 * 1024)).toBe(5);
  });
});

describe('formatBytes', () => {
  it('formats values below one megabyte in KB', () => {
    expect(formatBytes(512 * 1024)).toBe('512.0 KB');
  });

  it('formats values below one gigabyte in MB', () => {
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });

  it('formats values of one gigabyte or larger in GB', () => {
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe('2.00 GB');
  });

  it('promotes values that round up to the next unit', () => {
    expect(formatBytes(1048524)).toBe('1023.9 KB');
    expect(formatBytes(1048525)).toBe('1.0 MB');
    expect(formatBytes(1048575)).toBe('1.0 MB');
    expect(formatBytes(1048576)).toBe('1.0 MB');
    expect(formatBytes(1073741823)).toBe('1.00 GB');
    expect(formatBytes(1073741824)).toBe('1.00 GB');
  });

  it('keeps values at and above one tebibyte in GB', () => {
    expect(formatBytes(1024 ** 4)).toBe('1024.00 GB');
  });
});
