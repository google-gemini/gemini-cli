/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { formatRtlText } from './rtlText.js';

describe('formatRtlText', () => {
  beforeEach(() => {
    vi.stubEnv('GEMINI_NATIVE_RTL', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns pure English/LTR text byte-for-byte unchanged', () => {
    const input = 'Hello world! Run npm install and edit config.json (v1.2.3).';
    expect(formatRtlText(input)).toBe(input);
  });

  it('bypasses shaping and reordering when GEMINI_NATIVE_RTL=1', () => {
    vi.stubEnv('GEMINI_NATIVE_RTL', '1');
    const urdu = 'یہ ایک آزمائشی جملہ ہے جو اردو میں لکھا گیا ہے۔';
    expect(formatRtlText(urdu)).toBe(urdu);
  });

  it('shapes pure Urdu text from #30965 into presentation forms', () => {
    const urdu = 'یہ ایک آزمائشی جملہ ہے جو اردو میں لکھا گیا ہے۔';
    const out = formatRtlText(urdu);
    expect(out).not.toBe(urdu);
    // Contains shaped Arabic Presentation Forms (not just raw disconnected codepoints)
    expect(/[\uFB50-\uFDFF\uFE70-\uFEFF]/.test(out)).toBe(true);
  });

  it('preserves embedded Latin filenames and commands in mixed Urdu text (#30965)', () => {
    const mixed = 'فائل config.json کھولیں اور پھر npm install چلائیں۔';
    const out = formatRtlText(mixed);
    expect(out).toContain('config.json');
    expect(out).toContain('npm install');
  });

  it('keeps digits left-to-right inside Arabic text', () => {
    const input = 'سعر 12345';
    const out = formatRtlText(input);
    expect(out).toContain('12345');
    expect(out).not.toContain('54321');
  });

  it('keeps styles on the original parts of a filename and command', () => {
    const input = 'ب \x1b[1mconfig\x1b[22m.json \x1b[32mnpm\x1b[39m install ت';
    expect(formatRtlText(input)).toBe(
      '\uFE95 \x1b[1mconfig\x1b[0m.json \x1b[32mnpm\x1b[0m install \uFE8F',
    );
  });

  it('keeps Arabic and Persian digits in reading order', () => {
    expect(formatRtlText('ب ١٢٣ ۴۵۶')).toBe('۴۵۶ ١٢٣ \uFE8F');
  });

  it('keeps the fatha attached to beh without consuming an extra cell', () => {
    expect(formatRtlText('بَت', 2)).toBe('\uFE96\uFE91\u064E');
  });

  it('preserves marks on a lam-alef ligature and multiple marks on one base', () => {
    expect(formatRtlText('لَا')).toBe('\uFEFB\u064E');
    expect(formatRtlText('مُحَمَّد')).toBe(
      '\uFEAA\uFEE4\u064E\u0651\uFEA4\u064E\uFEE3\u064F',
    );
  });

  it('keeps the Arabic decimal separator inside the number', () => {
    expect(formatRtlText('سعر ١٢٫٣٤')).toBe('١٢٫٣٤ \uFEAE\uFECC\uFEB3');
  });

  it('keeps a Persian non-joiner between the same two letters', () => {
    expect(formatRtlText('می\u200Cروم')).toBe(
      '\uFEE1\uFEED\uFEAD\u200C\uFBFD\uFEE3',
    );
  });

  it('preserves ISO dates next to Arabic diacritics', () => {
    expect(formatRtlText('بَت 2026-12-27')).toBe(
      '2026-12-27 \uFE96\uFE91\u064E',
    );
  });

  it('measures terminal cells and preserves whole emoji', () => {
    expect(formatRtlText('ب 👩‍💻', 4)).toBe('👩‍💻 \uFE8F');
    expect(formatRtlText('ب 👩‍💻', 3)).toBe('\uFE8F\n👩‍💻');
    expect(formatRtlText('ب 界', 3)).toBe('\uFE8F\n界');
  });

  it('breaks long tokens without changing their contents', () => {
    expect(formatRtlText('ب abcdef', 3)).toBe('\uFE8F\nabc\ndef');
    expect(formatRtlText('ب npm  run ت', 10)).toBe('npm  run \uFE8F\n\uFE95');
  });

  it('preserves ANSI escape sequences intact and properly ordered around RTL text', () => {
    const input = '\x1b[32mفائل\x1b[0m config.json';
    const out = formatRtlText(input);
    const openIdx = out.indexOf('\x1b[32m');
    const resetIdx = out.indexOf('\x1b[0m');
    expect(openIdx).toBeGreaterThanOrEqual(0);
    expect(resetIdx).toBeGreaterThan(openIdx);
    expect(out).toContain('config.json');
  });

  it('handles chalk inline-code \\x1b[39m reset and shapes across mid-word SGR splits', () => {
    const inlineCode = 'فائل \x1b[36mconfig.json\x1b[39m کھولیں';
    const out = formatRtlText(inlineCode);
    expect(out).toContain('\x1b[36mconfig.json\x1b[0m');

    const midWord = 'م\x1b[1mحمد\x1b[0m';
    const shapedMid = formatRtlText(midWord);
    // Initial Meem U+FEE3 proves joining crossed the mid-word SGR boundary
    expect(shapedMid).toContain('\uFEE3');
  });

  it('wraps long Urdu paragraphs in logical order first when maxWidth is set', () => {
    const para = 'یہ پہلی سطر ہے اور یہ دوسری سطر ہے جو آخر میں آتی ہے';
    const wrapped = formatRtlText(para, 22);
    const lines = wrapped.split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(2);
    // First logical word "یہ" (shaped) stays on line 0, not pushed to last line
    expect(lines[0]).toContain(formatRtlText('یہ'));
    expect(lines[lines.length - 1]).toContain(formatRtlText('آتی'));
  });
});
