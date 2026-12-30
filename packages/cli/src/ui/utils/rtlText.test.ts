/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { formatRtlText, hasNativeRtlSupport } from './rtlText.js';

describe('formatRtlText', () => {
  beforeEach(() => {
    vi.stubEnv('GEMINI_NATIVE_RTL', '0');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns pure English/LTR, empty, whitespace, and non-positive maxWidth inputs safely', () => {
    const input = 'Hello world! Run npm install and edit config.json (v1.2.3).';
    expect(formatRtlText(input)).toBe(input);
    expect(formatRtlText('')).toBe('');
    expect(formatRtlText('   ')).toBe('   ');
    expect(formatRtlText('مرحبا', 0)).toBe('\uFE8E\uFE92\uFEA3\uFEAE\uFEE3');
    expect(formatRtlText('مرحبا', -5)).toBe('\uFE8E\uFE92\uFEA3\uFEAE\uFEE3');
  });

  it('leaves LTR and weak-only lines with Arabic/Persian digits or Arabic comma untouched', () => {
    expect(formatRtlText('Version ١٢٣ released')).toBe('Version ١٢٣ released');
    expect(formatRtlText('Version ۱۲۳ released')).toBe('Version ۱۲۳ released');
    expect(formatRtlText('١٢٣ Version')).toBe('١٢٣ Version');
    expect(formatRtlText('١٢٣ 456')).toBe('١٢٣ 456');
    expect(formatRtlText('Hello، world!')).toBe('Hello، world!');
    expect(formatRtlText('، Hello')).toBe('، Hello');
  });

  it('resolves punctuation before wrapping in either paragraph direction', () => {
    expect(formatRtlText('א abc - xyz', 5)).toBe('abc א\n- xyz');
    expect(formatRtlText('A אב 12? גד', 4)).toBe('A בא\n?12\nדג');
  });

  it('resets whitespace at soft breaks and before tabs', () => {
    expect(formatRtlText('A אב  גד', 5)).toBe('A בא \nדג');
    expect(formatRtlText('A אב \tגד A')).toBe('A בא \tדג A');
  });

  it('bypasses shaping and reordering when GEMINI_NATIVE_RTL=1', () => {
    vi.stubEnv('GEMINI_NATIVE_RTL', '1');
    const urdu = 'یہ ایک آزمائشی جملہ ہے جو اردو میں لکھا گیا ہے۔';
    expect(formatRtlText(urdu)).toBe(urdu);
  });

  it('shapes pure Urdu text from #30965 into exact presentation forms', () => {
    const urdu = 'یہ ایک آزمائشی جملہ ہے جو اردو میں لکھا گیا ہے۔';
    expect(formatRtlText(urdu)).toBe(
      '۔ﮯﮨ ﺎﯿﮔ ﺎﮭﮑﻟ ﮟﯿﻣ ﻭﺩﺭﺍ ﻮﺟ ﮯﮨ ﮧﻠﻤﺟ ﯽﺸﺋﺎﻣﺯﺁ ﮏﯾﺍ ﮧﯾ',
    );
  });

  it('keeps LTR clause order when English lines quote Hebrew or Arabic words', () => {
    expect(
      formatRtlText(
        'Added the label "שלום" to header.tsx, then ran the tests.',
      ),
    ).toBe('Added the label "םולש" to header.tsx, then ran the tests.');

    expect(
      formatRtlText('The word שלום means peace, and it is used daily.'),
    ).toBe('The word םולש means peace, and it is used daily.');

    expect(
      formatRtlText(
        'Added the label "مرحبا" to header.tsx, then ran the tests.',
      ),
    ).toBe(
      'Added the label "\uFE8E\uFE92\uFEA3\uFEAE\uFEE3" to header.tsx, then ran the tests.',
    );
  });

  it('handles multi-word RTL quotes, embedded numbers, parens, and URLs in LTR lines', () => {
    expect(
      formatRtlText('The phrase "السلام عليكم ورحمة الله" means peace.'),
    ).toBe(
      'The phrase "\uFEEA\uFEE0\uFEDF\uFE8D \uFE94\uFEE4\uFEA3\uFEAD\uFEED \uFEE2\uFEDC\uFEF4\uFEE0\uFECB \uFEE1\uFEFC\uFEB4\uFEDF\uFE8D" means peace.',
    );

    expect(formatRtlText('Compare "أول" and "ثاني" in the list.')).toBe(
      'Compare "\uFEDD\uFEED\uFE83" and "\uFEF2\uFEE7\uFE8E\uFE9B" in the list.',
    );

    expect(formatRtlText('Added label (שלום) to header.tsx.')).toBe(
      'Added label (םולש) to header.tsx.',
    );

    expect(formatRtlText('The text "مرحبا (أهلا)" works.')).toBe(
      'The text "(\uFEFC\uFEEB\uFE83) \uFE8E\uFE92\uFEA3\uFEAE\uFEE3" works.',
    );

    expect(formatRtlText('Price: "سعر 123 جنيه" (done).')).toBe(
      'Price: "\uFEEA\uFEF4\uFEE8\uFE9F 123 \uFEAE\uFECC\uFEB3" (done).',
    );

    expect(formatRtlText('https://example.com/مرحبا/admin')).toBe(
      'https://example.com/\uFE8E\uFE92\uFEA3\uFEAE\uFEE3/admin',
    );
  });

  it('keeps paragraph base direction consistent across wrapped lines', () => {
    expect(formatRtlText('Added the label "שלום" to header.tsx', 18)).toBe(
      'Added the label\n"םולש" to\nheader.tsx',
    );

    // RTL paragraph whose wrapped continuation starts with an LTR token stays RTL.
    expect(formatRtlText('مثال أول abcdef مرحبا', 12)).toBe(
      '\uFEDD\uFEED\uFE83 \uFEDD\uFE8E\uFE9C\uFEE3\n\uFE8E\uFE92\uFEA3\uFEAE\uFEE3 abcdef',
    );
  });

  it('preserves non-ASCII LTR scripts (accented Latin, CJK, Cyrillic) in mixed text', () => {
    expect(formatRtlText('مثال café هنا')).toBe(
      '\uFE8E\uFEE8\uFEEB café \uFEDD\uFE8E\uFE9C\uFEE3',
    );
    expect(formatRtlText('中文 שלום 测试')).toBe('中文 םולש 测试');
    expect(formatRtlText('Привет שלום мир')).toBe('Привет םולש мир');
  });

  it('preserves embedded Latin filenames and commands in mixed Urdu text (#30965)', () => {
    const mixed = 'فائل config.json کھولیں اور پھر npm install چلائیں۔';
    expect(formatRtlText(mixed)).toBe(
      '۔ﮟﯿﺋﻼﭼ npm install ﺮﮭﭘ ﺭﻭﺍ ﮟﯿﻟﻮﮭﮐ config.json ﻞﺋﺎﻓ',
    );
  });

  it('keeps digits, currency, and percentages intact inside Arabic text (HL4) and resets trailing whitespace (L1)', () => {
    expect(formatRtlText('سعر 12345')).toBe('12345 ﺮﻌﺳ');
    expect(formatRtlText('السعر $100 و 50% هنا')).toBe('ﺎﻨﻫ 50% ﻭ $100 ﺮﻌﺴﻟﺍ');
    expect(formatRtlText('مرحبا hello   ')).toBe('   hello ﺎﺒﺣﺮﻣ');
    expect(formatRtlText('\nمرحبا\nAdded "שלום" here')).toBe(
      '\nﺎﺒﺣﺮﻣ\nAdded "םולש" here',
    );
  });

  it('keeps styles on the original parts of a filename and command', () => {
    const input = 'ب \x1b[1mconfig\x1b[22m.json \x1b[32mnpm\x1b[39m install ت';
    expect(formatRtlText(input)).toBe(
      '\uFE95 \x1b[1mconfig\x1b[0m.json \x1b[32mnpm\x1b[0m install \uFE8F',
    );
  });

  it('preserves outer bold style across inner color resets and ignores malformed extended SGR', () => {
    const input = '\x1b[1m\x1b[32mفائل\x1b[39m config\x1b[22m';
    expect(formatRtlText(input)).toBe(
      '\x1b[1mconfig \x1b[0m\x1b[1m\x1b[32m\uFEDE\uFE8B\uFE8E\uFED3\x1b[0m',
    );
    expect(formatRtlText('\x1b[38;5;196;1mب\x1b[0m')).toBe(
      '\x1b[1m\x1b[38;5;196m\uFE8F\x1b[0m',
    );
    // Truncated extended-color SGR must not emit invalid \x1b[38m or spurious blink/dim.
    expect(formatRtlText('\x1b[38;5mب')).toBe('\uFE8F');
    expect(formatRtlText('\x1b[38;2;255mب')).toBe('\uFE8F');
  });

  it('keeps Arabic and Persian digits in reading order', () => {
    expect(formatRtlText('ب ١٢٣ ۴۵۶')).toBe('۴۵۶ ١٢٣ \uFE8F');
  });

  it('keeps the fatha attached to beh without consuming an extra cell', () => {
    expect(formatRtlText('بَت', 2)).toBe('\uFE96\uFE91\u064E');
  });

  it('measures shaped Lam-Alef width before wrapping and joins across tatweel', () => {
    // Two "لاب" words shape to 4 cells total, so maxWidth=4 must not wrap.
    expect(formatRtlText('لابلاب', 4)).toBe('\uFE8F\uFEFC\uFE91\uFEFB');
    // Tatweel (U+0640) is dual-joining: م takes initial form, ر takes final form.
    expect(formatRtlText('مـــرحبا')).toBe(
      '\uFE8E\uFE92\uFEA3\uFEAE\u0640\u0640\u0640\uFEE3',
    );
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
    expect(formatRtlText('\x1b[32mفائل\x1b[0m config.json')).toBe(
      'config.json \x1b[32mﻞﺋﺎﻓ\x1b[0m',
    );
  });

  it('handles chalk inline-code \\x1b[39m reset and shapes across mid-word SGR splits', () => {
    expect(formatRtlText('فائل \x1b[36mconfig.json\x1b[39m کھولیں')).toBe(
      'ﮟﯿﻟﻮﮭﮐ \x1b[36mconfig.json\x1b[0m ﻞﺋﺎﻓ',
    );
    expect(formatRtlText('م\x1b[1mحمد\x1b[0m')).toBe('\x1b[1mﺪﻤﺤ\x1b[0mﻣ');
  });

  it('wraps long Urdu paragraphs in logical order first when maxWidth is set', () => {
    const para = 'یہ پہلی سطر ہے اور یہ دوسری سطر ہے جو آخر میں آتی ہے';
    expect(formatRtlText(para, 22)).toBe(
      'ﮧﯾ ﺭﻭﺍ ﮯﮨ ﺮﻄﺳ ﯽﻠﮩﭘ ﮧﯾ\nﺮﺧﺁ ﻮﺟ ﮯﮨ ﺮﻄﺳ ﯼﺮﺳﻭﺩ\nﮯﮨ ﯽﺗﺁ ﮟﯿﻣ',
    );
  });
});

describe('hasNativeRtlSupport', () => {
  it('respects explicit GEMINI_NATIVE_RTL=1/0 overrides and ignores other values', () => {
    expect(
      hasNativeRtlSupport({ GEMINI_NATIVE_RTL: '1', WT_SESSION: 'guid' }),
    ).toBe(true);
    expect(
      hasNativeRtlSupport({
        GEMINI_NATIVE_RTL: '0',
        TERM_PROGRAM: 'Apple_Terminal',
        VTE_VERSION: '7600',
      }),
    ).toBe(false);
    expect(
      hasNativeRtlSupport({
        GEMINI_NATIVE_RTL: 'true',
        TERM_PROGRAM: 'Apple_Terminal',
      }),
    ).toBe(true);
    expect(
      hasNativeRtlSupport({ GEMINI_NATIVE_RTL: 'false', WT_SESSION: 'guid' }),
    ).toBe(false);
  });

  it('detects native-BiDi terminals case-insensitively and ignores invalid VTE_VERSION', () => {
    expect(hasNativeRtlSupport({ TERM_PROGRAM: 'Apple_Terminal' })).toBe(true);
    expect(hasNativeRtlSupport({ TERM_PROGRAM: 'apple_terminal' })).toBe(true);
    expect(hasNativeRtlSupport({ TERM_PROGRAM: 'iTerm.app' })).toBe(true);
    expect(hasNativeRtlSupport({ TERM_PROGRAM: 'ITERM.APP' })).toBe(true);
    expect(
      hasNativeRtlSupport({ TERM_PROGRAM: 'mintty', WT_SESSION: 'guid' }),
    ).toBe(true);
    expect(hasNativeRtlSupport({ VTE_VERSION: '5800' })).toBe(true);
    expect(hasNativeRtlSupport({ VTE_VERSION: '7600' })).toBe(true);
    expect(hasNativeRtlSupport({ VTE_VERSION: '5600' })).toBe(false);
    expect(hasNativeRtlSupport({ VTE_VERSION: 'abc' })).toBe(false);
    expect(hasNativeRtlSupport({ KONSOLE_VERSION: '230801' })).toBe(true);
    expect(hasNativeRtlSupport({ TERM: 'mlterm-256color' })).toBe(true);
  });

  it('keeps fallback active on non-BiDi terminals even with inherited VTE/Konsole vars', () => {
    expect(hasNativeRtlSupport({ WT_SESSION: 'guid' })).toBe(false);
    expect(
      hasNativeRtlSupport({ TERM_PROGRAM: 'vscode', VTE_VERSION: '7600' }),
    ).toBe(false);
    expect(
      hasNativeRtlSupport({ TERM_PROGRAM: 'ghostty', VTE_VERSION: '7600' }),
    ).toBe(false);
    expect(
      hasNativeRtlSupport({ TERM_PROGRAM: 'WezTerm', KONSOLE_VERSION: '1' }),
    ).toBe(false);
    expect(
      hasNativeRtlSupport({ ALACRITTY_WINDOW_ID: '1', VTE_VERSION: '7600' }),
    ).toBe(false);
    expect(
      hasNativeRtlSupport({
        TMUX: '/tmp/tmux-1000/default',
        VTE_VERSION: '7600',
      }),
    ).toBe(false);
    expect(
      hasNativeRtlSupport({
        TMUX: '/tmp/tmux-1000/default',
        TERM_PROGRAM: 'iTerm.app',
      }),
    ).toBe(false);
    expect(
      hasNativeRtlSupport({ STY: '1234.pts-0', VTE_VERSION: '7600' }),
    ).toBe(false);
    expect(hasNativeRtlSupport({})).toBe(false);
  });

  it('preserves paragraph-level BiDi across line wraps, commands/URLs, OSC 8, and U+061C', () => {
    // UAX #9 §3.4: comma between LTR words stays after 'foo' when wrapped.
    expect(formatRtlText('مرحبا foo, bar', 12)).toBe(
      'foo, \uFE8E\uFE92\uFEA3\uFEAE\uFEE3\nbar',
    );
    // Shell commands, flags, URLs, and paths preserve LTR order.
    expect(formatRtlText('rm -rf /tmp/مرحبا --force')).toBe(
      'rm -rf /tmp/\uFE8E\uFE92\uFEA3\uFEAE\uFEE3 --force',
    );
    expect(formatRtlText('https://example.com/مرحبا/admin?x=1&y=سلام')).toBe(
      'https://example.com/\uFE8E\uFE92\uFEA3\uFEAE\uFEE3/admin?x=1&y=\uFEE1\uFEFC\uFEB3',
    );
    // OSC 8 hyperlinks are stripped cleanly without leaking escape fragments.
    expect(
      formatRtlText('\x1b]8;;https://example.com\x07مرحبا\x1b]8;;\x07'),
    ).toBe('\uFE8E\uFE92\uFEA3\uFEAE\uFEE3');
    // U+061C (ALM) does not spoof LTR paragraph direction.
    expect(formatRtlText('hello \u061C123 world')).toBe(
      'hello \u061C123 world',
    );
  });

  it('handles L1 tab reset inside RTL, paired brackets across wraps, and consecutive spaces at wrap boundaries', () => {
    // Tab (S) resets to baseLevel=1 in RTL paragraph, splitting LTR words around \t.
    expect(formatRtlText('مرحبا hello\tworld')).toBe(
      'world\thello \uFE8E\uFE92\uFEA3\uFEAE\uFEE3',
    );
    // Paired brackets spanning a line wrap keep paragraph-resolved N0 direction.
    expect(formatRtlText('مرحبا (Version 2) هنا', 15)).toBe(
      'Version) \uFE8E\uFE92\uFEA3\uFEAE\uFEE3\n\uFE8E\uFEE8\uFEEB (2',
    );
    // Consecutive spaces and leading spaces never drop words at wrap boundaries.
    expect(formatRtlText('  مرحبا  12345 67890', 12)).toBe(
      ' \uFE8E\uFE92\uFEA3\uFEAE\uFEE3  \n67890 12345',
    );
  });

  it('bypasses formatRtlText automatically on VTE >= 5800 when unset', () => {
    vi.stubEnv('GEMINI_NATIVE_RTL', '');
    vi.stubEnv('TMUX', '');
    vi.stubEnv('STY', '');
    vi.stubEnv('WT_SESSION', '');
    vi.stubEnv('TERM_PROGRAM', '');
    vi.stubEnv('ALACRITTY_WINDOW_ID', '');
    vi.stubEnv('KITTY_WINDOW_ID', '');
    vi.stubEnv('VTE_VERSION', '7600');
    try {
      const input = 'مرحبا بالعالم';
      expect(formatRtlText(input)).toBe(input);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
