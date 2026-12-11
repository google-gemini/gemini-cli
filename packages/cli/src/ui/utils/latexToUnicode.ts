/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Converts common LaTeX-style syntax in model output into terminal-friendly
 * Unicode (and lightweight markdown where appropriate).
 *
 * Terminals cannot natively render LaTeX, but model responses — especially for
 * math, CS, and algorithms — frequently include constructs like `$\{P_0,
 * \dots, P_n\}$` or `$\to$`. Left as-is, the raw backslash commands show up
 * verbatim and make the output look broken.
 *
 * This function is a conservative, lossy post-processor that handles the
 * common cases and leaves anything it does not recognise untouched, so that
 * legitimate backslash content (e.g. Windows paths, regex examples) is not
 * mangled.
 *
 * See issue #25656.
 */

// Greek letters, lower and upper case, plus the common "var" variants.
const GREEK_LETTERS: Readonly<Record<string, string>> = Object.freeze({
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  omicron: 'ο',
  pi: 'π',
  rho: 'ρ',
  sigma: 'σ',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Alpha: 'Α',
  Beta: 'Β',
  Gamma: 'Γ',
  Delta: 'Δ',
  Epsilon: 'Ε',
  Zeta: 'Ζ',
  Eta: 'Η',
  Theta: 'Θ',
  Iota: 'Ι',
  Kappa: 'Κ',
  Lambda: 'Λ',
  Mu: 'Μ',
  Nu: 'Ν',
  Xi: 'Ξ',
  Omicron: 'Ο',
  Pi: 'Π',
  Rho: 'Ρ',
  Sigma: 'Σ',
  Tau: 'Τ',
  Upsilon: 'Υ',
  Phi: 'Φ',
  Chi: 'Χ',
  Psi: 'Ψ',
  Omega: 'Ω',
  varepsilon: 'ε',
  vartheta: 'ϑ',
  varphi: 'φ',
  varrho: 'ϱ',
  varsigma: 'ς',
  varpi: 'ϖ',
});

// Named LaTeX commands → Unicode. Covers arrows, relations, set theory,
// logic, large operators, and a handful of common decorations. Anything not
// listed here is deliberately left untouched.
const LATEX_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
  // Arrows
  to: '→',
  rightarrow: '→',
  Rightarrow: '⇒',
  leftarrow: '←',
  Leftarrow: '⇐',
  leftrightarrow: '↔',
  Leftrightarrow: '⇔',
  mapsto: '↦',
  longrightarrow: '⟶',
  longleftarrow: '⟵',
  longleftrightarrow: '⟷',
  uparrow: '↑',
  downarrow: '↓',
  Uparrow: '⇑',
  Downarrow: '⇓',
  hookrightarrow: '↪',
  hookleftarrow: '↩',

  // Ellipses
  dots: '…',
  ldots: '…',
  cdots: '⋯',
  vdots: '⋮',
  ddots: '⋱',

  // Arithmetic / comparison
  times: '×',
  cdot: '·',
  div: '÷',
  pm: '±',
  mp: '∓',
  ast: '∗',
  leq: '≤',
  le: '≤',
  geq: '≥',
  ge: '≥',
  neq: '≠',
  ne: '≠',
  ll: '≪',
  gg: '≫',
  approx: '≈',
  equiv: '≡',
  sim: '∼',
  simeq: '≃',
  cong: '≅',
  propto: '∝',

  // Set theory
  in: '∈',
  notin: '∉',
  ni: '∋',
  subset: '⊂',
  supset: '⊃',
  subseteq: '⊆',
  supseteq: '⊇',
  cup: '∪',
  cap: '∩',
  setminus: '∖',
  emptyset: '∅',
  varnothing: '∅',

  // Logic
  forall: '∀',
  exists: '∃',
  nexists: '∄',
  neg: '¬',
  lnot: '¬',
  land: '∧',
  wedge: '∧',
  lor: '∨',
  vee: '∨',
  oplus: '⊕',
  otimes: '⊗',
  implies: '⟹',
  iff: '⟺',

  // Large operators
  sum: '∑',
  prod: '∏',
  coprod: '∐',
  int: '∫',
  iint: '∬',
  iiint: '∭',
  oint: '∮',

  // Calculus
  partial: '∂',
  nabla: '∇',
  infty: '∞',

  // Misc letters / constants
  ell: 'ℓ',
  hbar: 'ℏ',
  Re: 'ℜ',
  Im: 'ℑ',
  aleph: 'ℵ',
  beth: 'ℶ',

  // Brackets / delimiters
  lbrace: '{',
  rbrace: '}',
  lbrack: '[',
  rbrack: ']',
  langle: '⟨',
  rangle: '⟩',
  lceil: '⌈',
  rceil: '⌉',
  lfloor: '⌊',
  rfloor: '⌋',

  // Geometry / misc
  perp: '⊥',
  parallel: '∥',
  angle: '∠',
  triangle: '△',
  square: '□',
  circ: '∘',
  bullet: '•',
  star: '⋆',
  prime: '′',
  dag: '†',
  ddag: '‡',
  therefore: '∴',
  because: '∵',
  top: '⊤',
  bot: '⊥',

  // Operator names (`\log`, `\sin`, …) render in LaTeX as upright text. In a
  // terminal the closest equivalent is the lowercase word itself.
  log: 'log',
  ln: 'ln',
  lg: 'lg',
  exp: 'exp',
  sin: 'sin',
  cos: 'cos',
  tan: 'tan',
  cot: 'cot',
  sec: 'sec',
  csc: 'csc',
  arcsin: 'arcsin',
  arccos: 'arccos',
  arctan: 'arctan',
  sinh: 'sinh',
  cosh: 'cosh',
  tanh: 'tanh',
  max: 'max',
  min: 'min',
  sup: 'sup',
  inf: 'inf',
  lim: 'lim',
  limsup: 'lim sup',
  liminf: 'lim inf',
  arg: 'arg',
  det: 'det',
  dim: 'dim',
  ker: 'ker',
  gcd: 'gcd',
  deg: 'deg',
  hom: 'hom',
  mod: 'mod',
  bmod: 'mod',
  pmod: 'mod',

  // Whitespace commands — render as visible space so layout is roughly right.
  quad: '  ',
  qquad: '    ',
  // These are all "thin-space" style commands in LaTeX; render as a single
  // space so the surrounding tokens don't jam together.
  ',': ' ',
  ';': ' ',
  ':': ' ',
  '!': '',
});

// Unicode subscript mappings (digits, operators, and the common letters that
// have full-height subscript glyphs in Unicode).
const SUBSCRIPT_MAP: Readonly<Record<string, string>> = Object.freeze({
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
  '=': '₌',
  '(': '₍',
  ')': '₎',
  a: 'ₐ',
  e: 'ₑ',
  h: 'ₕ',
  i: 'ᵢ',
  j: 'ⱼ',
  k: 'ₖ',
  l: 'ₗ',
  m: 'ₘ',
  n: 'ₙ',
  o: 'ₒ',
  p: 'ₚ',
  r: 'ᵣ',
  s: 'ₛ',
  t: 'ₜ',
  u: 'ᵤ',
  v: 'ᵥ',
  x: 'ₓ',
});

// Unicode superscript mappings. A superset of subscripts — most letters have
// superscript glyphs.
const SUPERSCRIPT_MAP: Readonly<Record<string, string>> = Object.freeze({
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  '=': '⁼',
  '(': '⁽',
  ')': '⁾',
  a: 'ᵃ',
  b: 'ᵇ',
  c: 'ᶜ',
  d: 'ᵈ',
  e: 'ᵉ',
  f: 'ᶠ',
  g: 'ᵍ',
  h: 'ʰ',
  i: 'ⁱ',
  j: 'ʲ',
  k: 'ᵏ',
  l: 'ˡ',
  m: 'ᵐ',
  n: 'ⁿ',
  o: 'ᵒ',
  p: 'ᵖ',
  r: 'ʳ',
  s: 'ˢ',
  t: 'ᵗ',
  u: 'ᵘ',
  v: 'ᵛ',
  w: 'ʷ',
  x: 'ˣ',
  y: 'ʸ',
  z: 'ᶻ',
});

// Math-like operand and operator patterns for recognizing basic algebra
// without LaTeX commands or sub/superscripts (e.g. `$a = b$`, `$x + y$`,
// `$$x + y = z$$`, `$x - y$`, `$3 > 2$`).
//
// An atom is a single-letter variable (optionally with a numeric coefficient
// like `2x`) or an integer/decimal number. Lookaround boundaries exclude
// multi-letter words, snake_case/env vars (`MY_x`, `GEMINI_API_KEY`),
// PowerShell scopes (`env:A`), dotted segments (`1.2.3`, `a.b`), and
// angle-bracket placeholders (`<x>`, `<placeholder>`).
const MATH_ATOM_SRC = String.raw`(?:\d+(?:\.\d+)?[A-Za-z]?|[A-Za-z])`;
const MATH_LHS_SRC = String.raw`(?:(?<![A-Za-z0-9_:.<])${MATH_ATOM_SRC}|[(,]\s*${MATH_ATOM_SRC}\s*\))`;
const MATH_RHS_SRC = String.raw`(?:\(\s*)?-?${MATH_ATOM_SRC}(?![A-Za-z0-9_:.>])`;
const MATH_RHS_NO_UNARY_SRC = String.raw`(?:\(\s*-?)?${MATH_ATOM_SRC}(?![A-Za-z0-9_:.>])`;
const MATH_OPERATOR_REGEX = new RegExp(
  `${MATH_LHS_SRC}(?:\\s*(?:[<>!]=|[+*=<>])\\s*|\\s+-\\s+)${MATH_RHS_SRC}`,
);
const MATH_TIGHT_MINUS_REGEX = new RegExp(
  `${MATH_LHS_SRC}-${MATH_RHS_NO_UNARY_SRC}`,
);

function isKnownLatexCommand(name: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(GREEK_LETTERS, name) ||
    Object.prototype.hasOwnProperty.call(LATEX_COMMANDS, name)
  );
}

/**
 * Returns true if `inner` contains a standalone LaTeX command outside a
 * Windows drive-letter prefix or path segment — either a braced command
 * (`\mathbb{R}`, `\frac{a}{b}`) or a known symbol/operator command (`\to`,
 * `\alpha`, `\in`).
 */
function hasStandaloneLatexCommand(inner: string): boolean {
  const regex =
    /(?<![A-Za-z0-9_:.\\)\]])\\([A-Za-z]+)(?![A-Za-z])(?:(?:\[[^\]]*\])?(\{)|(?!\\|\.[A-Za-z0-9]))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(inner)) !== null) {
    if (match[2] || isKnownLatexCommand(match[1])) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if `inner` contains a Windows UNC or drive-letter path,
 * without misclassifying LaTeX function signatures like
 * `f:\Omega \to \mathbb{R}`, `f:\mathbb{R} \to \mathbb{R}`, or
 * `\phi:\mathcal{X}`.
 */
function hasWindowsPath(inner: string): boolean {
  // UNC path, e.g. `\\server\share\log`.
  if (/\\\\[A-Za-z0-9_.-]+\\/.test(inner)) {
    return true;
  }

  // Drive-letter prefix `X:\` where `X` is a standalone letter (excludes
  // multi-letter commands before `:`, such as `\phi:\mathcal{X}`).
  const driveRegex = /(?<![A-Za-z0-9_\\])[A-Za-z]:\\/g;
  let hasOtherLatexCommand: boolean | undefined;
  let match: RegExpExecArray | null;

  while ((match = driveRegex.exec(inner)) !== null) {
    const after = inner.slice(match.index + match[0].length);

    // Braced LaTeX command after colon, e.g. `f:\mathbb{R}`, `f:\mathcal{X}`,
    // `f:\frac{a}{b}`, `f:\sqrt[3]{x}`.
    if (/^[A-Za-z]+(?:\[[^\]]*\])?\{/.test(after)) {
      continue;
    }

    // Known unbraced LaTeX command after colon (e.g. `f:\Omega` in
    // `f:\Omega \to \mathbb{R}`), exempted only when `inner` also contains
    // another standalone LaTeX command — keeping bare drive roots like
    // `C:\Pi` or `C:\log` inside prose protected.
    const cmdMatch = /^([A-Za-z]+)(?![A-Za-z\\]|\.[A-Za-z0-9])/.exec(after);
    if (cmdMatch && isKnownLatexCommand(cmdMatch[1])) {
      hasOtherLatexCommand ??= hasStandaloneLatexCommand(inner);
      if (hasOtherLatexCommand) {
        continue;
      }
    }

    return true;
  }

  return false;
}

/**
 * Returns true if `inner` (text between `$...$` or `$$...$$`) looks like
 * LaTeX math rather than prose, currency, Windows paths, or shell/env vars.
 */
function hasMathContent(inner: string): boolean {
  // Single variable, e.g. `$x$` or `$$ x $$`.
  if (/^\s*[A-Za-z]\s*$/.test(inner)) {
    return true;
  }

  // Exclude Windows drive-letter or UNC paths from matching as LaTeX commands.
  const windowsPath = hasWindowsPath(inner);

  // Explicit LaTeX command (`\alpha`, `\to`, `\frac`) or escaped math special
  // (`\{`, `\\`, `\,`, ...).
  const hasLatexCommand =
    !windowsPath && /\\[A-Za-z]+(?![A-Za-z\\]|\.[A-Za-z0-9])/.test(inner);
  const hasLatexEscape =
    /(?<!\\)\\[{}[\]_%&#$|,;:!]/.test(inner) ||
    (!windowsPath && /(?<!\\)\\\\(?!\\)/.test(inner));

  // Subscript or superscript:
  // - Braced form: `_{...}` or `^{...}`
  // - Superscript single char: `^2`, `^n`, `^Q`, `^+`, etc.
  // - Subscript single char: `_0`..`_9` or a single letter `_i` that is NOT
  //   part of a snake_case / env-var identifier (not preceded by 2+ letters
  //   like `MY_x` or `GEMINI_API_KEY`, and not followed by another word char).
  const hasSubOrSuper =
    /[_^]\{[^{}]+\}/.test(inner) ||
    /\^[A-Za-z0-9+\-=()]/.test(inner) ||
    /(?<![A-Za-z]{2})_(?:[0-9]|[A-Za-z](?![A-Za-z0-9_]))/.test(inner);

  // Basic algebra with an operator/relation between math-like operands
  // (e.g. `a = b`, `x + y`, `x - y`, `3 > 2`). Tight subtraction without spaces
  // (e.g. `x-y`, `n-1`) is only matched when `inner` contains no multi-letter
  // words, keeping hyphenated prose (`current-pid`), numeric ranges (`5-10`),
  // and dates (`2026-12-09`) inside bash `$$` prose intact.
  const hasMathOperator =
    !windowsPath &&
    (MATH_OPERATOR_REGEX.test(inner) ||
      (!/[A-Za-z]{2,}/.test(inner) && MATH_TIGHT_MINUS_REGEX.test(inner)));

  return hasLatexCommand || hasLatexEscape || hasSubOrSuper || hasMathOperator;
}

/**
 * Strips `$...$` and `$$...$$` math delimiters when the delimiters and inner
 * content look like math, applying the full set of math-mode conversions
 * (including sub/superscripts) to the inner text. The goal is to handle model
 * output without eating dollar signs that appear in ordinary prose (prices,
 * shell/PowerShell variables, bash `$$`, etc.).
 *
 * Display math (`$$...$$`) is only converted when the inner text looks like
 * math (`hasMathContent`), so prose containing two bash `$$` PID references
 * is left untouched.
 *
 * Inline math (`$...$`) follows Pandoc-like delimiter rules in addition to
 * `hasMathContent`:
 *   - opening `$` must not be escaped (`\$`), adjacent to another `$`, or
 *     immediately followed by whitespace;
 *   - closing `$` must not be escaped, immediately preceded by whitespace, or
 *     immediately followed by a letter, digit, `_`, `{`, or `$`.
 *
 * Together these keep shell variables (`$GEMINI_API_KEY`, `$MY_x`,
 * `$env:FOO`), bash `$$`, and currency (`$5.99`, `$5 to $10`) intact while
 * still converting real math (`$x_1$`, `$\alpha + \beta$`, `$x$`).
 */
function stripMathDelimiters(text: string): string {
  // Display math first: match exact `$$...$$` pairs (not `$$$` or `\$$`),
  // converting only when the inner text actually looks like math.
  let out = text.replace(
    /(?<![\\$])\$\$(?!\$)([^$]+)(?<!\\)\$\$(?!\$)/g,
    (match, inner: string) => {
      if (hasMathContent(inner)) {
        return applyMathModeConversions(inner);
      }
      return match;
    },
  );

  // Inline math: single unescaped `$...$` on a single line, with Pandoc-like
  // boundary checks so shell/env vars (`$FOO_BAR ... $BAZ_QUX`,
  // `$MY_x ... $MY_y`, `$env:FOO ... $env:BAR`) and leftover bash `$$` are
  // never paired.
  out = out.replace(
    /(?<![\\$])\$(?!\$)(?!\s)([^$\n]+)(?<![\s\\])\$(?![A-Za-z0-9_{$])/g,
    (match, inner: string) => {
      if (hasMathContent(inner)) {
        return applyMathModeConversions(inner);
      }
      return match;
    },
  );

  return out;
}

/**
 * Converts `\textbf{..}`, `\textit{..}`, `\emph{..}`, `\text{..}`,
 * `\mathrm{..}`, `\mathbf{..}`, `\mathit{..}`, `\mathsf{..}`, `\mathtt{..}`,
 * and `\operatorname{..}` into markdown-equivalent wrappers or plain text so
 * the regular inline parser picks them up downstream.
 *
 * Only handles a single level of nesting (no inner braces) — this keeps the
 * regex bounded and avoids catastrophic backtracking on adversarial input.
 */
function convertTextFormatting(text: string): string {
  let out = text;
  out = out.replace(
    /\\(?:textbf|mathbf)\{([^{}]*)\}/g,
    (_, inner: string) => `**${inner}**`,
  );
  out = out.replace(
    /\\(?:textit|emph|mathit)\{([^{}]*)\}/g,
    (_, inner: string) => `*${inner}*`,
  );
  out = out.replace(
    /\\(?:text|mathrm|mathsf|mathtt|mathbb|mathcal|mathfrak|operatorname)\{([^{}]*)\}/g,
    (_, inner: string) => inner,
  );
  return out;
}

/**
 * Handles `\frac{a}{b}` → `(a)/(b)` and `\sqrt{x}` → `√(x)`.
 * Only a single level of braces is supported.
 */
function convertFractionsAndRoots(text: string): string {
  let out = text;
  out = out.replace(
    /\\frac\{([^{}]*)\}\{([^{}]*)\}/g,
    (_, num: string, den: string) => `(${num})/(${den})`,
  );
  out = out.replace(
    /\\sqrt\[([^\]]*)\]\{([^{}]*)\}/g,
    (_, index: string, radicand: string) => `${index}√(${radicand})`,
  );
  out = out.replace(
    /\\sqrt\{([^{}]*)\}/g,
    (_, radicand: string) => `√(${radicand})`,
  );
  return out;
}

/**
 * Converts escaped single-character specials (`\{` → `{`, `\_` → `_`, etc.).
 * Runs before command lookup so `\{` is not misread as a command named `{`.
 */
function convertEscapedSpecials(text: string, inMathMode: boolean): string {
  // The set is intentionally narrow: only characters that have meaning in
  // LaTeX and also appear unescaped in plain text. We do not unescape `\\`
  // (line break) here — it is handled separately. Outside math mode, avoid
  // unescaping right after a Windows drive prefix (`C:\$Recycle.Bin`) or
  // double backslash (`\\$`).
  const specialPattern = inMathMode
    ? /\\([{}[\]_%&#$|])/g
    : /(?<![A-Za-z]:)(?<!\\)\\([{}[\]_%&#$|])/g;
  let out = text.replace(specialPattern, (_, ch: string) => ch);
  // `\ ` (backslash + space) is LaTeX for a non-breaking space; just keep it
  // as a regular space so words do not collide.
  out = out.replace(/\\ /g, ' ');
  return out;
}

/**
 * Converts named commands (alphabetic control sequences) to Unicode. Anything
 * not in the tables is left as-is so unrelated backslash content
 * (e.g. Windows paths) is not disturbed.
 *
 * Outside math mode, also skips path-like contexts where a backslash sequence
 * is adjacent to a drive prefix, another path segment, or a file extension
 * (e.g. `C:\app\log\server.log`, `C:\Program Files\Pi\app.exe`, `.\log\file`).
 */
function convertNamedCommands(text: string, inMathMode: boolean): string {
  const pattern = inMathMode
    ? /\\([A-Za-z]+)(?![A-Za-z])/g
    : /(?<![A-Za-z0-9_:.\\)\]])\\([A-Za-z]+)(?![A-Za-z\\]|\.[A-Za-z0-9])/g;
  return text.replace(
    pattern,
    (match, name: string) =>
      GREEK_LETTERS[name] ?? LATEX_COMMANDS[name] ?? match,
  );
}

/**
 * Converts the short-form punctuation commands `\,`, `\;`, `\:`, `\!` used
 * for spacing in LaTeX. These are handled separately from alphabetic commands
 * because the regex for the latter only matches letters.
 */
function convertPunctuationCommands(text: string, inMathMode: boolean): string {
  // `\,`, `\;`, `\:` all render as a single space; `\!` is a negative space
  // and is stripped. Outside math mode, skip drive-root / UNC prefixes.
  const pattern = inMathMode
    ? /\\([,;:!])/g
    : /(?<![A-Za-z]:)(?<!\\)\\([,;:!])/g;
  return text.replace(pattern, (_, ch: string) => {
    switch (ch) {
      case ',':
      case ';':
      case ':':
        return ' ';
      case '!':
        return '';
      default:
        return ch;
    }
  });
}

/**
 * Converts the `\\` line-break command (used inside math environments and
 * tables) to a literal newline. Must run after `\` specials but before any
 * other regex that might see a lingering backslash.
 */
function convertLineBreaks(text: string): string {
  return text.replace(/\\\\/g, '\n');
}

/**
 * Converts subscripts and superscripts to Unicode where every character in
 * the operand maps. If any character has no mapping the whole operand is
 * left alone, to avoid "half-converted" output that looks worse than no
 * conversion.
 */
function convertSubSuperScripts(text: string): string {
  // Braced form first: x_{...}, x^{...}. We only support BMP characters (the
  // mapping tables are ASCII-only), so iterating with `Array.from` over code
  // units is safe and keeps the lint rule against splitting strings happy.
  const charsOf = (s: string): string[] => Array.from(s);

  let out = text.replace(/_\{([^{}]+)\}/g, (match, inner: string) => {
    const chars = charsOf(inner);
    if (chars.every((c) => SUBSCRIPT_MAP[c] !== undefined)) {
      return chars.map((c) => SUBSCRIPT_MAP[c]).join('');
    }
    return match;
  });
  out = out.replace(/\^\{([^{}]+)\}/g, (match, inner: string) => {
    const chars = charsOf(inner);
    if (chars.every((c) => SUPERSCRIPT_MAP[c] !== undefined)) {
      return chars.map((c) => SUPERSCRIPT_MAP[c]).join('');
    }
    return match;
  });

  // Single-character form: x_0, x^2. Only convert when the character actually
  // has a mapping — leaves `file_name` and `foo^bar` alone.
  out = out.replace(
    /([A-Za-z0-9)\]])_([A-Za-z0-9+\-=()])/g,
    (match, base: string, c: string) => {
      const sub = SUBSCRIPT_MAP[c];
      return sub ? `${base}${sub}` : match;
    },
  );
  out = out.replace(
    /([A-Za-z0-9)\]])\^([A-Za-z0-9+\-=()])/g,
    (match, base: string, c: string) => {
      const sup = SUPERSCRIPT_MAP[c];
      return sup ? `${base}${sup}` : match;
    },
  );

  return out;
}

/**
 * Applies the full set of conversions that make sense inside a LaTeX math
 * region (i.e. text that was originally wrapped in `$...$`). This includes
 * sub/superscripts, which are NOT safe to apply to arbitrary prose because
 * they would mangle identifiers like `file_name`.
 */
function applyMathModeConversions(text: string): string {
  let out = text;
  out = convertTextFormatting(out);
  out = convertFractionsAndRoots(out);
  out = convertEscapedSpecials(out, true);
  out = convertLineBreaks(out);
  out = convertNamedCommands(out, true);
  out = convertPunctuationCommands(out, true);
  out = convertSubSuperScripts(out);
  return out;
}

/**
 * Applies conversions that are safe to run on arbitrary prose — anything
 * keyed off explicit LaTeX tokens like `\alpha`, `\textbf{...}`, `\to`. Does
 * NOT touch standalone `_` or `^` so identifiers and snake_case names are
 * preserved.
 */
function applyProseConversions(text: string): string {
  let out = text;
  out = convertTextFormatting(out);
  out = convertFractionsAndRoots(out);
  out = convertEscapedSpecials(out, false);
  // Deliberately NOT running convertLineBreaks here: outside math delimiters
  // `\\` is far more likely to be a Windows UNC path (`\\server\share`) or an
  // escaped backslash in code-like prose than a LaTeX line break. Legitimate
  // LaTeX line breaks belong inside `$...$` or `$$...$$` and are handled by
  // applyMathModeConversions. See PR #25802 review.
  out = convertNamedCommands(out, false);
  out = convertPunctuationCommands(out, false);
  return out;
}

/**
 * Top-level entry point. Two-phase conversion:
 *
 *   1. Strip `$...$` / `$$...$$` math regions, applying math-mode conversions
 *      (including sub/superscripts) to the inner text. The heuristic for
 *      "this dollar pair is math" runs against the ORIGINAL input so that
 *      model-authored LaTeX is recognised before any tokens are rewritten.
 *
 *   2. Run prose-safe conversions over the remaining text, catching
 *      unwrapped LaTeX tokens (`\alpha`, `\to`, `\textbf{...}`) that the
 *      model emitted outside math delimiters.
 *
 * Short-circuits on input that has no LaTeX markers at all (`\` or `$`) so
 * the hot rendering path stays cheap for ordinary prose.
 */
export function convertLatexToUnicode(input: string): string {
  if (!input) return input;
  // Fast path: if there's no backslash and no dollar sign, there's nothing to
  // convert. This keeps the hot rendering path inexpensive for ordinary text.
  if (input.indexOf('\\') === -1 && input.indexOf('$') === -1) {
    return input;
  }

  let text = input;
  text = stripMathDelimiters(text);
  text = applyProseConversions(text);
  return text;
}
