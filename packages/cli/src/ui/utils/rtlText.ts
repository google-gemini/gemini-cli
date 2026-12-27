/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

const RTL_CHAR_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const ANSI_ESCAPE_SRC =
  '\\x1b(?:\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|\\[[0-9;?]*[ -/]*[@-~])';
// eslint-disable-next-line no-control-regex
const SGR_CODE_RE = /^\x1b\[[0-9;]*m$/;

type Forms = readonly [
  isolated: string,
  initial: string,
  medial: string,
  final: string,
];

// Arabic Presentation Forms-B/A: [isolated, initial, medial, final]
const ARABIC_FORMS: Record<number, Forms> = {
  // Standard Arabic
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
  0x0679: ['\uFB66', '\uFB68', '\uFB69', '\uFB67'], // ٹ
  0x067e: ['\uFB56', '\uFB58', '\uFB59', '\uFB57'], // پ
  0x0686: ['\uFB7A', '\uFB7C', '\uFB7D', '\uFB7B'], // چ
  0x0688: ['\uFB88', '\uFB88', '\uFB89', '\uFB89'], // ڈ
  0x0691: ['\uFB8C', '\uFB8C', '\uFB8D', '\uFB8D'], // ڑ
  0x0698: ['\uFB8A', '\uFB8A', '\uFB8B', '\uFB8B'], // ژ
  0x06a9: ['\uFB8E', '\uFB90', '\uFB91', '\uFB8F'], // ک
  0x06af: ['\uFB92', '\uFB94', '\uFB95', '\uFB93'], // گ
  0x06ba: ['\uFB9E', '\uFB9E', '\uFB9F', '\uFB9F'], // ں
  0x06be: ['\uFBAA', '\uFBAC', '\uFBAD', '\uFBAB'], // ھ
  0x06c1: ['\uFBA6', '\uFBA8', '\uFBA9', '\uFBA7'], // ہ
  0x06cc: ['\uFBFC', '\uFBFE', '\uFBFF', '\uFBFD'], // ی
  0x06d2: ['\uFBAE', '\uFBAE', '\uFBAF', '\uFBAF'], // ے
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

const MIRROR_BRACKETS: Record<string, string> = {
  '(': ')',
  ')': '(',
  '[': ']',
  ']': '[',
  '{': '}',
  '}': '{',
};

function isTransparentMark(cp: number): boolean {
  return (
    (cp >= 0x0610 && cp <= 0x061a) ||
    (cp >= 0x064b && cp <= 0x065f) ||
    cp === 0x0670 ||
    (cp >= 0x06d6 && cp <= 0x06dc) ||
    (cp >= 0x06df && cp <= 0x06e4) ||
    (cp >= 0x06e7 && cp <= 0x06e8) ||
    (cp >= 0x06ea && cp <= 0x06ed)
  );
}

function canJoinPrev(cp: number): boolean {
  if (cp === 0x200d) return true;
  return cp in ARABIC_FORMS && !RIGHT_JOIN_ONLY.has(cp) && cp !== 0x0621;
}

function canJoinNext(cp: number): boolean {
  if (cp === 0x200d) return true;
  return cp in ARABIC_FORMS && cp !== 0x0621;
}

function findPrevNonTransparent(chars: string[], idx: number): number {
  for (let i = idx - 1; i >= 0; i--) {
    const cp = chars[i].codePointAt(0)!;
    if (!isTransparentMark(cp)) return cp;
  }
  return -1;
}

function findNextNonTransparent(chars: string[], idx: number): number {
  for (let i = idx + 1; i < chars.length; i++) {
    const cp = chars[i].codePointAt(0)!;
    if (!isTransparentMark(cp)) return cp;
  }
  return -1;
}

function isLtrRunChar(ch: string): boolean {
  return /[A-Za-z0-9._\-/+:@]/.test(ch);
}

function isRtlBaseChar(ch: string): boolean {
  return RTL_CHAR_RE.test(ch);
}

function applySgrUpdate(activeStyle: string, sgr: string): string {
  if (
    sgr === '\x1b[0m' ||
    sgr === '\x1b[m' ||
    sgr === '\x1b[39m' ||
    sgr === '\x1b[49m' ||
    sgr === '\x1b[22m' ||
    sgr === '\x1b[23m' ||
    sgr === '\x1b[24m' ||
    sgr === '\x1b[29m'
  ) {
    return '';
  }
  return activeStyle + sgr;
}

interface StyledChar {
  ch: string;
  style: string;
}

function parseStyledChars(line: string): {
  chars: StyledChar[];
  sawAnsi: boolean;
} {
  const re = new RegExp(ANSI_ESCAPE_SRC, 'g');
  const chars: StyledChar[] = [];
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
    const seq = m[0];
    if (SGR_CODE_RE.test(seq)) {
      sawAnsi = true;
      activeStyle = applySgrUpdate(activeStyle, seq);
    }
    lastIdx = m.index + seq.length;
  }
  if (lastIdx < line.length) {
    for (const ch of Array.from(line.slice(lastIdx))) {
      chars.push({ ch, style: activeStyle });
    }
  }
  return { chars, sawAnsi };
}

function shapeStyledChars(input: StyledChar[]): StyledChar[] {
  const raw = input.map((c) => c.ch);
  if (!ARABIC_CHAR_RE.test(raw.join(''))) return input;

  const out: StyledChar[] = [];
  for (let i = 0; i < input.length; i++) {
    const cp = raw[i].codePointAt(0)!;
    if (cp === 0x0644) {
      let j = i + 1;
      while (j < input.length && isTransparentMark(raw[j].codePointAt(0)!)) {
        j++;
      }
      if (j < input.length) {
        const nextCp = raw[j].codePointAt(0)!;
        const lig = LAM_ALEF[nextCp];
        if (lig) {
          const prevCp = findPrevNonTransparent(raw, i);
          const joined = prevCp !== -1 && canJoinPrev(prevCp);
          out.push({ ch: joined ? lig[1] : lig[0], style: input[i].style });
          for (let k = i + 1; k < j; k++) out.push(input[k]);
          i = j;
          continue;
        }
      }
    }
    const forms = ARABIC_FORMS[cp];
    if (!forms) {
      out.push(input[i]);
      continue;
    }
    const prevCp = findPrevNonTransparent(raw, i);
    const nextCp = findNextNonTransparent(raw, i);
    const joinPrev = prevCp !== -1 && canJoinPrev(prevCp);
    const joinNext =
      !RIGHT_JOIN_ONLY.has(cp) &&
      cp !== 0x0621 &&
      nextCp !== -1 &&
      canJoinNext(nextCp);
    let shapedCh = forms[0];
    if (joinPrev && joinNext) shapedCh = forms[2];
    else if (joinNext) shapedCh = forms[1];
    else if (joinPrev) shapedCh = forms[3];
    out.push({ ch: shapedCh, style: input[i].style });
  }
  return out;
}

function wrapStyledLine(chars: StyledChar[], maxWidth: number): StyledChar[][] {
  if (maxWidth <= 0 || chars.length <= maxWidth) return [chars];
  // Split into word tokens preserving spaces so logical wrapping keeps words intact
  const words: StyledChar[][] = [];
  let cur: StyledChar[] = [];
  for (const c of chars) {
    if (c.ch === ' ') {
      if (cur.length > 0) {
        words.push(cur);
        cur = [];
      }
    } else {
      cur.push(c);
    }
  }
  if (cur.length > 0) words.push(cur);

  const lines: StyledChar[][] = [];
  let line: StyledChar[] = [];
  for (const word of words) {
    if (line.length === 0) {
      line = [...word];
    } else if (line.length + 1 + word.length <= maxWidth) {
      line.push({ ch: ' ', style: '' }, ...word);
    } else {
      lines.push(line);
      line = [...word];
    }
  }
  if (line.length > 0) lines.push(line);
  return lines.length > 0 ? lines : [chars];
}

function reorderStyledRtlLine(chars: StyledChar[], sawAnsi: boolean): string {
  const shaped = shapeStyledChars(chars);
  type Run = { text: string; style: string };
  const runs: Run[] = [];
  let i = 0;
  while (i < shaped.length) {
    const { ch, style } = shaped[i];
    if (isLtrRunChar(ch)) {
      let j = i + 1;
      while (j < shaped.length && shaped[j].style === style) {
        if (isLtrRunChar(shaped[j].ch)) {
          j++;
        } else if (
          shaped[j].ch === ' ' &&
          j + 1 < shaped.length &&
          shaped[j + 1].style === style &&
          isLtrRunChar(shaped[j + 1].ch)
        ) {
          j++;
        } else {
          break;
        }
      }
      runs.push({
        text: shaped
          .slice(i, j)
          .map((c) => c.ch)
          .join(''),
        style,
      });
      i = j;
    } else {
      runs.push({ text: MIRROR_BRACKETS[ch] ?? ch, style });
      i++;
    }
  }

  const visualRuns = runs.reverse();
  if (!sawAnsi) {
    return visualRuns.map((r) => r.text).join('');
  }
  let out = '';
  let prevStyle = '';
  for (const r of visualRuns) {
    if (r.style !== prevStyle) {
      if (prevStyle !== '') out += '\x1b[0m';
      if (r.style !== '') out += r.style;
      prevStyle = r.style;
    }
    out += r.text;
  }
  if (prevStyle !== '') out += '\x1b[0m';
  return out;
}

/**
 * Shapes Perso-Arabic text and reorders RTL lines for terminals without native BiDi.
 * - Fast-path: returns input untouched if it contains no RTL characters.
 * - Respects GEMINI_NATIVE_RTL=1 as an opt-out bypass.
 * - Preserves SGR color codes (including chalk's \x1b[39m resets) and shapes across mid-word SGR splits.
 * - When maxWidth is provided, wraps logical text first before shaping/reordering each line.
 */
export function formatRtlText(input: string, maxWidth?: number): string {
  if (!input || process.env['GEMINI_NATIVE_RTL'] === '1') {
    return input;
  }
  if (!RTL_CHAR_RE.test(input)) {
    return input;
  }
  return input
    .split('\n')
    .flatMap((line) => {
      if (!isRtlBaseChar(line)) return [line];
      const { chars, sawAnsi } = parseStyledChars(line);
      const wrapped =
        maxWidth && maxWidth > 0 ? wrapStyledLine(chars, maxWidth) : [chars];
      return wrapped.map((wLine) => reorderStyledRtlLine(wLine, sawAnsi));
    })
    .join('\n');
}
