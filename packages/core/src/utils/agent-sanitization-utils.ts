/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Sensitive key patterns used for redaction.
 */
export const SENSITIVE_KEY_PATTERNS = [
  'password',
  'pwd',
  'apikey',
  'api_key',
  'api-key',
  'token',
  'secret',
  'credential',
  'auth',
  'authorization',
  'access_token',
  'access_key',
  'refresh_token',
  'session_id',
  'cookie',
  'passphrase',
  'privatekey',
  'private_key',
  'private-key',
  'secret_key',
  'client_secret',
  'client_id',
];

const NORMALIZED_SENSITIVE_KEY_PATTERNS: readonly string[] = Array.from(
  new Set(
    SENSITIVE_KEY_PATTERNS.map((pattern) => pattern.replace(/[-_]/g, '')),
  ),
);

const DEFAULT_MAX_SANITIZE_DEPTH = 20;
const MAX_PEM_HEADER_LENGTH = 64;
// RFC 7468 PEM labels start with a space followed by an uppercase ASCII header
// (e.g. ` RSA PRIVATE KEY`, ` X.509 CERTIFICATE`), avoiding lowercase prose.
const VALID_PEM_HEADER_REGEX = /^ [A-Z0-9][A-Z0-9 ._-]*$/;

/**
 * Redacts inline PEM blocks (including truncated blocks missing `-----END`)
 * in strictly O(N) time by accumulating output chunks instead of rebuilding
 * the string on each block.
 */
function redactPemBlocks(input: string): string {
  let searchFrom = 0;
  let lastCopied = 0;
  let chunks: string[] | null = null;

  while (searchFrom < input.length) {
    const startIndex = input.indexOf('-----BEGIN', searchFrom);
    if (startIndex === -1) {
      break;
    }

    const endOfBegin = input.indexOf('-----', startIndex + 10);
    if (endOfBegin === -1) {
      break; // No closing dashes for the BEGIN header
    }

    const headerLabel = input.slice(startIndex + 10, endOfBegin);
    const isValidPemHeader =
      headerLabel.length > 0 &&
      headerLabel.length <= MAX_PEM_HEADER_LENGTH &&
      VALID_PEM_HEADER_REGEX.test(headerLabel);

    if (!isValidPemHeader) {
      // Advance past this non-PEM header without skipping any subsequent
      // valid PEM blocks (note endOfBegin may itself start the next -----BEGIN).
      searchFrom = endOfBegin;
      continue;
    }

    if (!chunks) {
      chunks = [];
    }

    // Find the END header
    const endHeaderStart = input.indexOf('-----END', endOfBegin + 5);
    if (endHeaderStart === -1) {
      chunks.push(input.slice(lastCopied, startIndex), '[REDACTED_PEM]');
      return chunks.join('');
    }

    const endHeaderEnd = input.indexOf('-----', endHeaderStart + 8);
    if (endHeaderEnd === -1) {
      chunks.push(input.slice(lastCopied, startIndex), '[REDACTED_PEM]');
      return chunks.join('');
    }

    chunks.push(input.slice(lastCopied, startIndex), '[REDACTED_PEM]');
    lastCopied = endHeaderEnd + 5;
    searchFrom = lastCopied;
  }

  if (!chunks) {
    return input;
  }
  chunks.push(input.slice(lastCopied));
  return chunks.join('');
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isUrlSchemeChar(code: number): boolean {
  return (
    isAsciiAlpha(code) ||
    (code >= 48 && code <= 57) || // 0-9
    code === 43 || // +
    code === 45 || // -
    code === 46 // .
  );
}

function isUrlAuthDelimiter(ch: string): boolean {
  return (
    ch === '/' ||
    ch === '"' ||
    ch === "'" ||
    ch === '`' ||
    ch === '<' ||
    ch === '>' ||
    ch.trim() === ''
  );
}

/**
 * Redacts embedded credentials in URLs (e.g. `scheme://user:pass@host`) in
 * strictly O(N) time without regex backtracking.
 */
function redactUrlCredentials(input: string): string {
  let searchFrom = 0;
  let lastCopied = 0;
  let chunks: string[] | null = null;

  while (searchFrom < input.length) {
    const sepIndex = input.indexOf('://', searchFrom);
    if (sepIndex === -1) {
      break;
    }

    // Verify there is a valid scheme suffix ([a-zA-Z][a-zA-Z0-9+.-]*) before
    // '://'. Since '/' and ':' are not scheme characters, backward scans for
    // distinct '://' occurrences never overlap (O(N) total).
    let hasSchemeAlpha = false;
    for (let j = sepIndex - 1; j >= 0; j--) {
      const code = input.charCodeAt(j);
      if (!isUrlSchemeChar(code)) {
        break;
      }
      if (isAsciiAlpha(code)) {
        hasSchemeAlpha = true;
        break;
      }
    }

    const authStart = sepIndex + 3;
    if (!hasSchemeAlpha) {
      searchFrom = authStart;
      continue;
    }

    // Scan authority portion after '://' for `user:pass@` where user excludes
    // `/`, whitespace, `:`, `@`, quotes, `<`, `>` and pass is non-empty and
    // excludes `/`, whitespace, `@`, quotes, `<`, `>`.
    let colonIndex = -1;
    let atIndex = -1;
    let i = authStart;
    while (i < input.length) {
      const ch = input[i];
      if (ch === '@') {
        if (colonIndex !== -1 && i > colonIndex + 1) {
          atIndex = i;
        }
        break;
      }
      if (isUrlAuthDelimiter(ch)) {
        break;
      }
      if (ch === ':' && colonIndex === -1) {
        colonIndex = i;
      }
      i++;
    }

    if (atIndex !== -1) {
      if (!chunks) {
        chunks = [];
      }
      chunks.push(input.slice(lastCopied, authStart), '[REDACTED]:[REDACTED]@');
      lastCopied = atIndex + 1;
      searchFrom = lastCopied;
    } else if (
      i < input.length &&
      input[i] === '/' &&
      i > authStart &&
      input[i - 1] === ':'
    ) {
      // Preserve a nested '://' starting at `i - 1` (e.g. `http://a:http://u:p@h`).
      searchFrom = i - 1;
    } else {
      searchFrom = Math.max(authStart, i);
    }
  }

  if (!chunks) {
    return input;
  }
  chunks.push(input.slice(lastCopied));
  return chunks.join('');
}

const KNOWN_SECRET_TOKEN_REGEX =
  /\b(?:AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z._-]+|sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,})\b/g;

const URL_SAFE_KEY_PATTERNS = Array.from(
  new Set(
    SENSITIVE_KEY_PATTERNS.map((p) => p.replace(/[-_]/g, '(?:[-_]|%2D|%5F)?')),
  ),
);
const URL_SAFE_KEY_PATTERN = URL_SAFE_KEY_PATTERNS.join('|');
const URL_ENCODED_DELIMITER_REGEX = /%3[ad]/i;

const KEY_IDENTIFIER_SEGMENT = '(?:[A-Za-z0-9_-]|%[0-9A-Fa-f]{2}){0,32}';
const DOUBLE_QUOTED_VALUE = String.raw`"(?:[^"\\\r\n]|\\[^\r\n])*(?:"|\\?(?=\r|\n|$))`;
const SINGLE_QUOTED_VALUE = String.raw`'(?:[^'\\\r\n]|\\[^\r\n])*(?:'|\\?(?=\r|\n|$))`;
const UNQUOTED_VALUE_PATTERN = `[^\\s"'<>\\r\\n]+(?:[ \\t]+(?![A-Za-z0-9_.-]+(?:=|:))[^\\s=:<>\\r\\n]+)*`;
// Match the opening `\"` of nested JSON strings here and advance past the rest
// with `findEscapedDoubleQuotedEnd` in strictly O(N) time without nested regexes.
const VALUE_PATTERN = String.raw`(?:\\"|${DOUBLE_QUOTED_VALUE}|${SINGLE_QUOTED_VALUE}|${UNQUOTED_VALUE_PATTERN})`;

const KEY_WITH_DELIMITER_REGEX = new RegExp(
  String.raw`(?<![A-Za-z0-9_%-])((?:--)?(\\"|["'])?${KEY_IDENTIFIER_SEGMENT}(?:${URL_SAFE_KEY_PATTERN})${KEY_IDENTIFIER_SEGMENT}\2[ \t]*(?:[:=]|%3A|%3D)[ \t]*)${VALUE_PATTERN}`,
  'gi',
);

/**
 * Finds the exclusive end index of an escaped double-quoted nested JSON string
 * starting at `start` (immediately after the opening `\"`), in strictly O(N) time.
 */
function findEscapedDoubleQuotedEnd(input: string, start: number): number {
  let i = start;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '"' || ch === '\r' || ch === '\n') {
      return i;
    }
    if (ch === '\\') {
      let backslashes = 0;
      while (
        i + backslashes < input.length &&
        input[i + backslashes] === '\\'
      ) {
        backslashes += 1;
      }
      const afterIdx = i + backslashes;
      if (afterIdx >= input.length) {
        return afterIdx;
      }
      if (input[afterIdx] === '"') {
        // In double-encoded JSON, closing `\"` has 1, 5, 9, ... backslashes
        // (`backslashes % 4 === 1`), while `\\\"` (`3, 7, ...`) is an escaped
        // inner quote. Even counts precede an unescaped outer `"`, so stop before it.
        if (backslashes % 4 === 1) {
          return afterIdx + 1;
        }
        if (backslashes % 4 === 3) {
          i = afterIdx + 1;
          continue;
        }
        return afterIdx;
      }
      i = afterIdx;
      continue;
    }
    i += 1;
  }
  return i;
}

function redactKeyValueDelimiters(input: string): string {
  if (
    !input.includes(':') &&
    !input.includes('=') &&
    !(input.includes('%') && URL_ENCODED_DELIMITER_REGEX.test(input))
  ) {
    return input;
  }

  let lastCopied = 0;
  let chunks: string[] | null = null;
  let match: RegExpExecArray | null;

  KEY_WITH_DELIMITER_REGEX.lastIndex = 0;
  try {
    while ((match = KEY_WITH_DELIMITER_REGEX.exec(input)) !== null) {
      const prefix = match[1];
      const valueStart = match.index + prefix.length;
      let matchEnd = match.index + match[0].length;
      if (input.startsWith('\\"', valueStart)) {
        matchEnd = findEscapedDoubleQuotedEnd(input, valueStart + 2);
        KEY_WITH_DELIMITER_REGEX.lastIndex = matchEnd;
      }
      if (!chunks) {
        chunks = [];
      }
      chunks.push(input.slice(lastCopied, valueStart), '[REDACTED]');
      lastCopied = matchEnd;
    }
  } finally {
    KEY_WITH_DELIMITER_REGEX.lastIndex = 0;
  }

  if (!chunks) {
    return input;
  }
  chunks.push(input.slice(lastCopied));
  return chunks.join('');
}

const TOKEN_VALUE_PATTERN = `[A-Za-z0-9._\\-/+=]{8,}`;
const SPACE_KEYWORDS = [...URL_SAFE_KEY_PATTERNS, 'bearer'];
// Drop probe branches implied by a shorter separator-free keyword
// (e.g. `access_token` is implied by `token`, `authorization` by `auth`).
const SIMPLE_KEYWORD_LITERALS = [...SENSITIVE_KEY_PATTERNS, 'bearer'].filter(
  (p) => !p.includes('_') && !p.includes('-'),
);
const SENSITIVE_KEYWORD_PROBE_REGEX = new RegExp(
  Array.from(
    new Set(
      [...SENSITIVE_KEY_PATTERNS, 'bearer']
        .filter(
          (p) =>
            !SIMPLE_KEYWORD_LITERALS.some(
              (lit) => lit !== p && p.includes(lit),
            ),
        )
        .map((p) => p.replace(/[-_]/g, '(?:[-_]|%2D|%5F)?')),
    ),
  ).join('|'),
  'i',
);
const SPACE_SEPARATED_REGEX = new RegExp(
  `\\b((?:--)?(?:${SPACE_KEYWORDS.join('|')})(?:[ \\t]*:[ \\t]*bearer)?[ \\t]+)(${TOKEN_VALUE_PATTERN})`,
  'gi',
);

// Zero-backtracking token scanner + O(1) suffix check to guarantee strictly O(N) redaction.
const PATH_TOKEN_REGEX = /(?:[a-zA-Z]:(?=[/\\]))?[^\s"'`<>|=:([,;)\]]+/g;
const SENSITIVE_FILE_EXT_SUFFIX_REGEX = /[^/\\.]\.(?:key|pem|p12|pfx)$/i;
const SENSITIVE_FILE_EXT_PROBE_REGEX =
  /[^/\\.]\.(?:key|pem|p12|pfx)(?:$|[\s"'`<>|=:([,;)\].?!])/i;

/**
 * Checks whether an object key or parameter name matches a sensitive pattern.
 */
export function isSensitiveKey(key: string): boolean {
  // Decode key to handle URL-encoded sensitive keys (e.g., api%5fkey)
  let decodedKey = key;
  if (key.includes('%')) {
    try {
      decodedKey = decodeURIComponent(key);
    } catch {
      // Ignore decoding errors
    }
  }
  const keyNormalized = decodedKey.toLowerCase().replace(/[-_]/g, '');
  return NORMALIZED_SENSITIVE_KEY_PATTERNS.some((pattern) =>
    keyNormalized.includes(pattern),
  );
}

function sanitizeToolArgsInternal(
  args: unknown,
  depth: number,
  maxDepth: number,
  seen: WeakSet<object>,
): unknown {
  if (typeof args === 'string') {
    return sanitizeErrorMessage(args);
  }
  if (typeof args !== 'object' || args === null) {
    return args;
  }
  if (seen.has(args)) {
    return '[TRUNCATED: circular reference]';
  }
  if (depth >= maxDepth) {
    return '[TRUNCATED: max depth reached]';
  }

  seen.add(args);
  try {
    if (Array.isArray(args)) {
      return args.map((item) =>
        sanitizeToolArgsInternal(item, depth + 1, maxDepth, seen),
      );
    }

    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      const nextValue = isSensitiveKey(key)
        ? '[REDACTED]'
        : sanitizeToolArgsInternal(value, depth + 1, maxDepth, seen);
      Object.defineProperty(sanitized, key, {
        value: nextValue,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    return sanitized;
  } finally {
    seen.delete(args);
  }
}

/**
 * Sanitizes tool arguments by recursively redacting sensitive fields.
 * Supports nested objects and arrays with cycle and depth protection.
 */
export function sanitizeToolArgs(
  args: unknown,
  maxDepth = DEFAULT_MAX_SANITIZE_DEPTH,
): unknown {
  return sanitizeToolArgsInternal(args, 0, maxDepth, new WeakSet<object>());
}

/**
 * Sanitizes error messages by redacting potential sensitive data patterns.
 * Uses single-line value matching and linear-time patterns to avoid ReDoS
 * and prevent multi-line over-redaction.
 */
export function sanitizeErrorMessage(message: string): string {
  if (!message) return message;

  let sanitized = message;

  // 1. Redact inline PEM content, including truncated blocks missing -----END
  sanitized = redactPemBlocks(sanitized);

  // 2. Redact URLs with embedded credentials (e.g. postgres://user:pass@host)
  if (sanitized.includes('://') && sanitized.includes('@')) {
    sanitized = redactUrlCredentials(sanitized);
  }

  // 3. Redact known high-confidence token formats (Google API/OAuth keys, OpenAI/Anthropic/Slack/GitHub tokens, AWS keys, JWTs)
  sanitized = sanitized.replace(KNOWN_SECRET_TOKEN_REGEX, '[REDACTED]');

  // 4 & 5. Skip key-value and space-separated keyword scans when no sensitive keyword appears
  if (SENSITIVE_KEYWORD_PROBE_REGEX.test(sanitized)) {
    // 4. Handle key-value pairs with delimiters (=, :, CLI-style --flag, suffixed keys)
    sanitized = redactKeyValueDelimiters(sanitized);

    // 5. Handle space-separated sensitive keywords (e.g. "password mypass", "--api-key secret")
    if (sanitized.includes(' ') || sanitized.includes('\t')) {
      sanitized = sanitized.replace(SPACE_SEPARATED_REGEX, '$1[REDACTED]');
    }
  }

  // 6. Handle sensitive key/certificate file path redaction (zero-backtracking token scan),
  // preserving trailing sentence punctuation (., ?, !).
  if (SENSITIVE_FILE_EXT_PROBE_REGEX.test(sanitized)) {
    sanitized = sanitized.replace(PATH_TOKEN_REGEX, (token) => {
      let end = token.length;
      while (
        end > 0 &&
        (token[end - 1] === '.' ||
          token[end - 1] === '?' ||
          token[end - 1] === '!')
      ) {
        end -= 1;
      }
      const coreToken = end === token.length ? token : token.slice(0, end);
      if (!SENSITIVE_FILE_EXT_SUFFIX_REGEX.test(coreToken)) {
        return token;
      }
      const trailingPunctuation = token.slice(end);
      return `/path/to/[REDACTED].key${trailingPunctuation}`;
    });
  }

  return sanitized;
}

/**
 * Sanitizes LLM thought content by redacting sensitive data patterns.
 */
export function sanitizeThoughtContent(text: string): string {
  return sanitizeErrorMessage(text);
}
