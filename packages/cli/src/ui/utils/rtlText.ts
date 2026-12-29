/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getCachedStringWidth } from './textUtils.js';

const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
});

// UAX #9 strong RTL classes (AL and R), excluding AN/EN digits, NSM marks, and CS punctuation.
const STRONG_AL_RE =
  /[\u0608\u060B\u060D\u061B\u061D-\u064A\u066D-\u066F\u0671-\u06D5\u06E5\u06E6\u06EE\u06EF\u06FA-\u070D\u0710\u0712-\u072F\u074D-\u07A5\u07B1\u0860-\u086A\u0870-\u088E\u08A0-\u08C9\uFB50-\uFD3D\uFD50-\uFDFC\uFE70-\uFEFC]/;
const STRONG_R_RE =
  /[\u05BE\u05C0\u05C3\u05C6\u05D0-\u05EA\u05EF-\u05F4\u07C0-\u07EA\u07F4\u07F5\u07FA\u07FE-\u0815\u081A\u0824\u0828\u0830-\u083E\u0840-\u0858\u085E\uFB1D\uFB1F-\uFB28\uFB2A-\uFB4F]/;
const STRONG_RTL_RE = new RegExp(
  `${STRONG_AL_RE.source}|${STRONG_R_RE.source}`,
);
const STRONG_LTR_RE = /\p{L}/u;
const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const AN_RE = /[\u0660-\u0669\u066B\u066C]/;
const EN_RE = /[0-9\u06F0-\u06F9]/;
const ES_RE = /[+\-\u2212]/;
const ET_RE = /[#$%\u00A2-\u00A5\u00B0\u00B1\u0609\u060A\u066A\u20AC]/;
const CS_RE = /[.,:/\u00A0\u060C]/;
const WS_RE = /[ \t\u2000-\u200A]/;

const ANSI_ESCAPE_SRC =
  '\\x1b(?:\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|\\[[0-9;?]*[ -/]*[@-~])';
// eslint-disable-next-line no-control-regex
const SGR_CODE_RE = /^\x1b\[([0-9;]*)m$/;

type Forms = readonly [
  isolated: string,
  initial: string,
  medial: string,
  final: string,
];

// Arabic Presentation Forms-B/A: [isolated, initial, medial, final]
const ARABIC_FORMS: Record<number, Forms> = {
  0x0621: ['\uFE80', '\uFE80', '\uFE80', '\uFE80'],
  0x0622: ['\uFE81', '\uFE81', '\uFE82', '\uFE82'],
  0x0623: ['\uFE83', '\uFE83', '\uFE84', '\uFE84'],
  0x0624: ['\uFE85', '\uFE85', '\uFE86', '\uFE86'],
  0x0625: ['\uFE87', '\uFE87', '\uFE88', '\uFE88'],
  0x0626: ['\uFE89', '\uFE8B', '\uFE8C', '\uFE8A'],
  0x0627: ['\uFE8D', '\uFE8D', '\uFE8E', '\uFE8E'],
  0x0628: ['\uFE8F', '\uFE91', '\uFE92', '\uFE90'],
  0x0629: ['\uFE93', '\uFE93', '\uFE94', '\uFE94'],
  0x062a: ['\uFE95', '\uFE97', '\uFE98', '\uFE96'],
  0x062b: ['\uFE99', '\uFE9B', '\uFE9C', '\uFE9A'],
  0x062c: ['\uFE9D', '\uFE9F', '\uFEA0', '\uFE9E'],
  0x062d: ['\uFEA1', '\uFEA3', '\uFEA4', '\uFEA2'],
  0x062e: ['\uFEA5', '\uFEA7', '\uFEA8', '\uFEA6'],
  0x062f: ['\uFEA9', '\uFEA9', '\uFEAA', '\uFEAA'],
  0x0630: ['\uFEAB', '\uFEAB', '\uFEAC', '\uFEAC'],
  0x0631: ['\uFEAD', '\uFEAD', '\uFEAE', '\uFEAE'],
  0x0632: ['\uFEAF', '\uFEAF', '\uFEB0', '\uFEB0'],
  0x0633: ['\uFEB1', '\uFEB3', '\uFEB4', '\uFEB2'],
  0x0634: ['\uFEB5', '\uFEB7', '\uFEB8', '\uFEB6'],
  0x0635: ['\uFEB9', '\uFEBB', '\uFEBC', '\uFEBA'],
  0x0636: ['\uFEBD', '\uFEBF', '\uFEC0', '\uFEBE'],
  0x0637: ['\uFEC1', '\uFEC3', '\uFEC4', '\uFEC2'],
  0x0638: ['\uFEC5', '\uFEC7', '\uFEC8', '\uFEC6'],
  0x0639: ['\uFEC9', '\uFECB', '\uFECC', '\uFECA'],
  0x063a: ['\uFECD', '\uFECF', '\uFED0', '\uFECE'],
  0x0641: ['\uFED1', '\uFED3', '\uFED4', '\uFED2'],
  0x0642: ['\uFED5', '\uFED7', '\uFED8', '\uFED6'],
  0x0643: ['\uFED9', '\uFEDB', '\uFEDC', '\uFEDA'],
  0x0644: ['\uFEDD', '\uFEDF', '\uFEE0', '\uFEDE'],
  0x0645: ['\uFEE1', '\uFEE3', '\uFEE4', '\uFEE2'],
  0x0646: ['\uFEE5', '\uFEE7', '\uFEE8', '\uFEE6'],
  0x0647: ['\uFEE9', '\uFEEB', '\uFEEC', '\uFEEA'],
  0x0648: ['\uFEED', '\uFEED', '\uFEEE', '\uFEEE'],
  0x0649: ['\uFEEF', '\uFEEF', '\uFEF0', '\uFEF0'],
  0x064a: ['\uFEF1', '\uFEF3', '\uFEF4', '\uFEF2'],
  // Urdu / Persian / Kurdish / Pashto extensions
  0x0679: ['\uFB66', '\uFB68', '\uFB69', '\uFB67'],
  0x067e: ['\uFB56', '\uFB58', '\uFB59', '\uFB57'],
  0x0686: ['\uFB7A', '\uFB7C', '\uFB7D', '\uFB7B'],
  0x0688: ['\uFB88', '\uFB88', '\uFB89', '\uFB89'],
  0x0691: ['\uFB8C', '\uFB8C', '\uFB8D', '\uFB8D'],
  0x0698: ['\uFB8A', '\uFB8A', '\uFB8B', '\uFB8B'],
  0x06a9: ['\uFB8E', '\uFB90', '\uFB91', '\uFB8F'],
  0x06af: ['\uFB92', '\uFB94', '\uFB95', '\uFB93'],
  0x06ba: ['\uFB9E', '\uFB9E', '\uFB9F', '\uFB9F'],
  0x06be: ['\uFBAA', '\uFBAC', '\uFBAD', '\uFBAB'],
  0x06c1: ['\uFBA6', '\uFBA8', '\uFBA9', '\uFBA7'],
  0x06cc: ['\uFBFC', '\uFBFE', '\uFBFF', '\uFBFD'],
  0x06d2: ['\uFBAE', '\uFBAE', '\uFBAF', '\uFBAF'],
};

const RIGHT_JOIN_ONLY = new Set<number>([
  0x0622, 0x0623, 0x0624, 0x0625, 0x0627, 0x0629, 0x062f, 0x0630, 0x0631,
  0x0632, 0x0648, 0x0649, 0x0688, 0x0691, 0x0698, 0x06ba, 0x06d2,
]);

const LAM_ALEF: Record<number, readonly [isolated: string, final: string]> = {
  0x0622: ['\uFEF5', '\uFEF6'],
  0x0623: ['\uFEF7', '\uFEF8'],
  0x0625: ['\uFEF9', '\uFEFA'],
  0x0627: ['\uFEFB', '\uFEFC'],
};

const TRANSPARENT_MARK_RE =
  /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E4\u06E7\u06E8\u06EA-\u06ED]/;
const MIRROR_BRACKETS: Record<string, string> = {
  '(': ')',
  ')': '(',
  '[': ']',
  ']': '[',
  '{': '}',
  '}': '{',
};
const OPEN_BRACKETS = new Set(['(', '[', '{']);
const MAX_BRACKET_STACK = 63;
const SGR_RESET_SLOT: Record<number, number> = {
  22: 0,
  23: 1,
  24: 2,
  27: 3,
  29: 4,
  39: 5,
  49: 6,
};
const SGR_SET_SLOT: Record<number, number> = {
  1: 0,
  2: 0,
  3: 1,
  4: 2,
  7: 3,
  9: 4,
};

type BidiClass =
  | 'L'
  | 'R'
  | 'AL'
  | 'EN'
  | 'ES'
  | 'ET'
  | 'AN'
  | 'CS'
  | 'WS'
  | 'ON';
type StrongDir = 'L' | 'R';
interface StyledChar {
  ch: string;
  style: string;
}

function canJoinPrev(cp: number): boolean {
  return (
    cp === 0x200d ||
    cp === 0x0640 ||
    (cp in ARABIC_FORMS && !RIGHT_JOIN_ONLY.has(cp) && cp !== 0x0621)
  );
}

function canJoinNext(cp: number): boolean {
  return (
    cp === 0x200d || cp === 0x0640 || (cp in ARABIC_FORMS && cp !== 0x0621)
  );
}

function findAdjacentNonTransparent(
  chars: string[],
  idx: number,
  step: -1 | 1,
): number {
  for (let i = idx + step; i >= 0 && i < chars.length; i += step) {
    if (!TRANSPARENT_MARK_RE.test(chars[i])) return chars[i].codePointAt(0)!;
  }
  return -1;
}

function classifyBidiChar(ch: string): BidiClass {
  if (STRONG_AL_RE.test(ch)) return 'AL';
  if (STRONG_R_RE.test(ch)) return 'R';
  if (STRONG_LTR_RE.test(ch)) return 'L';
  if (EN_RE.test(ch)) return 'EN';
  if (AN_RE.test(ch)) return 'AN';
  if (ES_RE.test(ch)) return 'ES';
  if (ET_RE.test(ch)) return 'ET';
  if (CS_RE.test(ch)) return 'CS';
  if (WS_RE.test(ch)) return 'WS';
  return 'ON';
}

// UAX #9 P2/P3: paragraph base direction comes from the first strong character.
function detectParagraphLevel(chars: StyledChar[]): 0 | 1 {
  for (const { ch } of chars) {
    if (STRONG_RTL_RE.test(ch)) return 1;
    if (STRONG_LTR_RE.test(ch)) return 0;
  }
  return 0;
}

function applySgrUpdate(slots: string[], paramsStr: string): string {
  const rawParams = paramsStr === '' ? ['0'] : paramsStr.split(';');
  for (let i = 0; i < rawParams.length; i++) {
    const code = Number.parseInt(rawParams[i] || '0', 10);
    if (code === 0) {
      slots.fill('');
    } else if (code in SGR_RESET_SLOT) {
      slots[SGR_RESET_SLOT[code]] = '';
    } else if (code in SGR_SET_SLOT) {
      slots[SGR_SET_SLOT[code]] = `\x1b[${code}m`;
    } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
      slots[5] = `\x1b[${code}m`;
    } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      slots[6] = `\x1b[${code}m`;
    } else if (code === 38 || code === 48) {
      const mode = rawParams[i + 1];
      let sliceEnd = -1;
      if (mode === '5' && i + 2 < rawParams.length) sliceEnd = i + 3;
      else if (mode === '2' && i + 4 < rawParams.length) sliceEnd = i + 5;
      if (sliceEnd === -1) break;
      slots[code === 38 ? 5 : 6] =
        `\x1b[${rawParams.slice(i, sliceEnd).join(';')}m`;
      i = sliceEnd - 1;
    }
  }
  return slots.join('');
}

function parseStyledChars(line: string): {
  chars: StyledChar[];
  sawAnsi: boolean;
} {
  const re = new RegExp(ANSI_ESCAPE_SRC, 'g');
  const chars: StyledChar[] = [];
  const sgrSlots = ['', '', '', '', '', '', ''];
  let activeStyle = '';
  let sawAnsi = false;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    if (m.index > lastIdx) {
      for (const ch of Array.from(line.slice(lastIdx, m.index))) {
        chars.push({ ch, style: activeStyle });
      }
    }
    const sgrMatch = SGR_CODE_RE.exec(m[0]);
    if (sgrMatch) {
      sawAnsi = true;
      activeStyle = applySgrUpdate(sgrSlots, sgrMatch[1]);
    }
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < line.length) {
    for (const ch of Array.from(line.slice(lastIdx))) {
      chars.push({ ch, style: activeStyle });
    }
  }
  return { chars, sawAnsi };
}

function shapeStyledChars(input: StyledChar[]): StyledChar[] {
  if (!input.some((c) => ARABIC_CHAR_RE.test(c.ch))) return input;

  const raw = input.map((c) => c.ch);
  const out: StyledChar[] = [];
  for (let i = 0; i < input.length; i++) {
    const cp = raw[i].codePointAt(0)!;
    if (cp === 0x0644) {
      let j = i + 1;
      while (j < input.length && TRANSPARENT_MARK_RE.test(raw[j])) j++;
      const lig =
        j < input.length ? LAM_ALEF[raw[j].codePointAt(0)!] : undefined;
      if (lig) {
        const prevCp = findAdjacentNonTransparent(raw, i, -1);
        const joined = prevCp !== -1 && canJoinPrev(prevCp);
        out.push({ ch: joined ? lig[1] : lig[0], style: input[i].style });
        for (let k = i + 1; k < j; k++) out.push(input[k]);
        i = j;
        continue;
      }
    }
    const forms = ARABIC_FORMS[cp];
    if (!forms) {
      out.push(input[i]);
      continue;
    }
    const prevCp = findAdjacentNonTransparent(raw, i, -1);
    const nextCp = findAdjacentNonTransparent(raw, i, 1);
    const joinPrev = prevCp !== -1 && canJoinPrev(prevCp);
    const joinNext =
      !RIGHT_JOIN_ONLY.has(cp) &&
      cp !== 0x0621 &&
      nextCp !== -1 &&
      canJoinNext(nextCp);
    const formIdx = joinPrev && joinNext ? 2 : joinNext ? 1 : joinPrev ? 3 : 0;
    out.push({ ch: forms[formIdx], style: input[i].style });
  }
  return out;
}

function toBidiUnits(chars: StyledChar[]): StyledChar[][] {
  const text = chars.map((c) => c.ch).join('');
  const units: StyledChar[][] = [];
  let offset = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const end = offset + Array.from(segment).length;
    const group = chars.slice(offset, end);
    // A trailing ZWNJ belongs between the same two letters after reversal.
    if (group.length > 1 && group.at(-1)?.ch === '\u200C') {
      units.push(group.slice(0, -1), group.slice(-1));
    } else {
      units.push(group);
    }
    offset = end;
  }
  return units;
}

function wrapBidiUnits(
  units: StyledChar[][],
  levels: number[],
  maxWidth: number,
): Array<{ units: StyledChar[][]; levels: number[] }> {
  const lines: Array<{ units: StyledChar[][]; levels: number[] }> = [];
  let start = 0;
  let width = 0;
  let lastSpace = -1;
  let widthThroughSpace = 0;

  for (let i = 0; i < units.length; i++) {
    const text = units[i].map((c) => c.ch).join('');
    const cells = getCachedStringWidth(text);
    if (text === ' ') {
      lastSpace = i;
      widthThroughSpace = width + cells;
    }
    width += cells;
    if (width > maxWidth && lastSpace > start) {
      lines.push({
        units: units.slice(start, lastSpace),
        levels: levels.slice(start, lastSpace),
      });
      start = lastSpace + 1;
      width -= widthThroughSpace;
    }
    if (width > maxWidth && i > start) {
      lines.push({
        units: units.slice(start, i),
        levels: levels.slice(start, i),
      });
      start = i;
      width = cells;
    }
  }
  if (start < units.length) {
    lines.push({ units: units.slice(start), levels: levels.slice(start) });
  }
  return lines.length ? lines : [{ units, levels }];
}

function toNeutralStrong(cls: BidiClass): StrongDir | null {
  if (cls === 'L') return 'L';
  return cls === 'R' || cls === 'EN' || cls === 'AN' ? 'R' : null;
}

// UAX #9 weak/neutral/bracket/level resolution (no explicit overrides, as
// stripUnsafeCharacters removes explicit BiDi controls upstream).
function resolveBidiLevels(units: StyledChar[][], baseLevel: 0 | 1): number[] {
  const n = units.length;
  const embedDir: StrongDir = baseLevel === 1 ? 'R' : 'L';
  const types: BidiClass[] = units.map((u) => classifyBidiChar(u[0].ch));

  // Intentionally apply W4/W5 before W2 (UAX #9 HL4 CLI convention) so ISO dates
  // (2026-12-27), currency ($100), and percentages (50%) stay intact after Arabic AL.
  for (let i = 1; i < n - 1; i++) {
    if (types[i] === 'ES' && types[i - 1] === 'EN' && types[i + 1] === 'EN') {
      types[i] = 'EN';
    } else if (types[i] === 'CS') {
      if (types[i - 1] === 'EN' && types[i + 1] === 'EN') types[i] = 'EN';
      else if (types[i - 1] === 'AN' && types[i + 1] === 'AN') types[i] = 'AN';
    }
  }
  for (let i = 0; i < n; i++) {
    if (types[i] !== 'ET') continue;
    let end = i + 1;
    while (end < n && types[end] === 'ET') end++;
    if ((i > 0 && types[i - 1] === 'EN') || (end < n && types[end] === 'EN')) {
      for (let k = i; k < end; k++) types[k] = 'EN';
    }
    i = end - 1;
  }

  // W2 + W3: EN after AL becomes AN; AL becomes R.
  let prevStrong: 'L' | 'R' | 'AL' = embedDir;
  for (let i = 0; i < n; i++) {
    const t = types[i];
    if (t === 'L' || t === 'R' || t === 'AL') {
      prevStrong = t;
      if (t === 'AL') types[i] = 'R';
    } else if (t === 'EN' && prevStrong === 'AL') {
      types[i] = 'AN';
    }
  }

  // W6 + W7: remaining separators/terminators become ON; EN after L becomes L.
  let prevDir: StrongDir = embedDir;
  for (let i = 0; i < n; i++) {
    const t = types[i];
    if (t === 'ES' || t === 'ET' || t === 'CS') types[i] = 'ON';
    else if (t === 'L' || t === 'R') prevDir = t;
    else if (t === 'EN' && prevDir === 'L') types[i] = 'L';
  }

  // N0 (BD16): resolve paired brackets ( ), [ ], { }.
  const stack: Array<{ idx: number; ch: string }> = [];
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const ch = units[i][0].ch;
    if (OPEN_BRACKETS.has(ch)) {
      if (stack.length >= MAX_BRACKET_STACK) {
        pairs.length = 0;
        break;
      }
      stack.push({ idx: i, ch });
    } else if (ch in MIRROR_BRACKETS) {
      const expectedOpen = MIRROR_BRACKETS[ch];
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].ch === expectedOpen) {
          pairs.push([stack[s].idx, i]);
          stack.length = s;
          break;
        }
      }
    }
  }
  pairs.sort((a, b) => a[0] - b[0]);

  for (const [openIdx, closeIdx] of pairs) {
    let foundEmbed = false;
    let foundOpposite = false;
    for (let k = openIdx + 1; k < closeIdx; k++) {
      const s = toNeutralStrong(types[k]);
      if (s === embedDir) {
        foundEmbed = true;
        break;
      }
      if (s !== null) foundOpposite = true;
    }
    if (foundEmbed) {
      types[openIdx] = embedDir;
      types[closeIdx] = embedDir;
    } else if (foundOpposite) {
      let contextDir: StrongDir = embedDir;
      for (let k = openIdx - 1; k >= 0; k--) {
        const s = toNeutralStrong(types[k]);
        if (s !== null) {
          contextDir = s;
          break;
        }
      }
      types[openIdx] = contextDir;
      types[closeIdx] = contextDir;
    }
  }

  // N1 + N2 (with sos = eos = embedDir since explicit embeddings are absent).
  for (let i = 0; i < n; i++) {
    if (types[i] !== 'WS' && types[i] !== 'ON') continue;
    let end = i + 1;
    while (end < n && (types[end] === 'WS' || types[end] === 'ON')) end++;
    const before =
      i > 0 ? (toNeutralStrong(types[i - 1]) ?? embedDir) : embedDir;
    const after =
      end < n ? (toNeutralStrong(types[end]) ?? embedDir) : embedDir;
    const resolved: StrongDir = before === after ? before : embedDir;
    for (let k = i; k < end; k++) types[k] = resolved;
    i = end - 1;
  }

  // I1 + I2: assign implicit levels (0..2).
  return types.map((t) =>
    baseLevel === 0
      ? t === 'R'
        ? 1
        : t === 'AN' || t === 'EN'
          ? 2
          : 0
      : t === 'L' || t === 'AN' || t === 'EN'
        ? 2
        : 1,
  );
}

function reorderBidiLine(
  units: StyledChar[][],
  levels: number[],
  baseLevel: 0 | 1,
  sawAnsi: boolean,
): string {
  // L1 (rules 1 & 4): reset tabs (S), whitespace preceding tabs, and trailing
  // whitespace at the end of each wrapped line to baseLevel.
  for (let i = 0; i < units.length; i++) {
    if (units[i][0].ch === '\t') {
      levels[i] = baseLevel;
      for (let k = i - 1; k >= 0 && WS_RE.test(units[k][0].ch); k--) {
        levels[k] = baseLevel;
      }
    }
  }
  for (let i = units.length - 1; i >= 0 && WS_RE.test(units[i][0].ch); i--) {
    levels[i] = baseLevel;
  }

  // L2: reverse contiguous sequences from highest level (2) down to 1.
  for (let targetLevel = 2; targetLevel >= 1; targetLevel--) {
    for (let i = 0; i < units.length; ) {
      if (levels[i] < targetLevel) {
        i++;
        continue;
      }
      let end = i + 1;
      while (end < units.length && levels[end] >= targetLevel) end++;
      for (let l = i, r = end - 1; l < r; l++, r--) {
        [units[l], units[r]] = [units[r], units[l]];
        [levels[l], levels[r]] = [levels[r], levels[l]];
      }
      i = end;
    }
  }

  // L4: mirror paired brackets at odd (RTL) resolved levels only.
  for (let i = 0; i < units.length; i++) {
    if (levels[i] % 2 === 1) {
      const mirror = MIRROR_BRACKETS[units[i][0].ch];
      if (mirror) {
        units[i] = [
          { ch: mirror, style: units[i][0].style },
          ...units[i].slice(1),
        ];
      }
    }
  }

  const visual = units.flat();
  if (!sawAnsi) return visual.map((c) => c.ch).join('');

  let out = '';
  let prevStyle = '';
  for (const { ch, style } of visual) {
    if (style !== prevStyle) {
      if (prevStyle) out += '\x1b[0m';
      out += style;
      prevStyle = style;
    }
    out += ch;
  }
  if (prevStyle) out += '\x1b[0m';
  return out;
}

const NATIVE_TERM_PROGRAMS = new Set(['apple_terminal', 'iterm.app', 'mintty']);
const NON_NATIVE_TERM_PROGRAMS = new Set(['vscode', 'ghostty', 'wezterm']);

/**
 * Returns true when the terminal natively performs BiDi reordering and Arabic
 * shaping (preventing double reversal). Honors GEMINI_NATIVE_RTL=1/0 overrides.
 */
export function hasNativeRtlSupport(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const override = env['GEMINI_NATIVE_RTL'];
  if (override === '1') return true;
  if (override === '0') return false;
  if (env['TMUX'] || env['STY']) return false;

  // Explicit TERM_PROGRAM takes precedence over inherited parent-shell vars.
  const termProgram = env['TERM_PROGRAM']?.toLowerCase() ?? '';
  if (NATIVE_TERM_PROGRAMS.has(termProgram)) return true;
  if (NON_NATIVE_TERM_PROGRAMS.has(termProgram)) return false;
  if (
    env['WT_SESSION'] ||
    env['ALACRITTY_WINDOW_ID'] ||
    env['KITTY_WINDOW_ID']
  ) {
    return false;
  }

  const vteVersion = Number.parseInt(env['VTE_VERSION'] ?? '', 10);
  return (
    (!Number.isNaN(vteVersion) && vteVersion >= 5800) ||
    Boolean(
      env['KONSOLE_VERSION'] ||
        env['MLTERM'] ||
        env['TERM']?.toLowerCase().startsWith('mlterm'),
    )
  );
}

/**
 * Shapes Perso-Arabic text and reorders BiDi lines for terminals without native BiDi.
 * Uses UAX #9 P2/P3 paragraph base direction before wrapping so LTR lines with
 * embedded RTL text preserve LTR clause order.
 */
export function formatRtlText(input: string, maxWidth?: number): string {
  if (!input || hasNativeRtlSupport() || !STRONG_RTL_RE.test(input)) {
    return input;
  }
  return input
    .split('\n')
    .flatMap((line) => {
      if (!STRONG_RTL_RE.test(line)) return [line];
      const { chars, sawAnsi } = parseStyledChars(line);
      const baseLevel = detectParagraphLevel(chars);
      // UAX #9 §3.4: resolve paragraph-level BiDi levels before line wrapping.
      const units = toBidiUnits(shapeStyledChars(chars));
      const levels = resolveBidiLevels(units, baseLevel);
      const wrapped =
        maxWidth && maxWidth > 0
          ? wrapBidiUnits(units, levels, maxWidth)
          : [{ units, levels }];
      return wrapped.map((wLine) =>
        reorderBidiLine(wLine.units, wLine.levels, baseLevel, sawAnsi),
      );
    })
    .join('\n');
}
