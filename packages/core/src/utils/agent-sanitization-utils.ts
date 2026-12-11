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

const DEFAULT_MAX_SANITIZE_DEPTH = 20;
const MAX_PEM_HEADER_LENGTH = 64;
const VALID_PEM_HEADER_REGEX = /^[A-Za-z0-9 ._-]+$/;

const URL_CREDENTIALS_REGEX =
  /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@"'`<>]*):([^/\s@"'`<>]+)@/g;

const KNOWN_SECRET_TOKEN_REGEX =
  /\b(?:AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g;

const URL_SAFE_KEY_PATTERN = SENSITIVE_KEY_PATTERNS.map((p) =>
  p.replace(/[-_]/g, '(?:[-_]|%2D|%5F|%2d|%5f)?'),
).join('|');

const KEY_IDENTIFIER_SEGMENT = '(?:[A-Za-z0-9_-]|%[0-9A-Fa-f]{2}){0,32}';
const UNQUOTED_VALUE_PATTERN = `[^\\s"'<>\\r\\n]+(?:[ \\t]+(?![A-Za-z0-9_.-]+(?:=|:))[^\\s=:<>\\r\\n]+)*`;
const VALUE_PATTERN = `(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|${UNQUOTED_VALUE_PATTERN})`;

const KEY_WITH_DELIMITER_REGEX = new RegExp(
  `(?<![A-Za-z0-9_%-])((?:--)?(["'])?${KEY_IDENTIFIER_SEGMENT}(?:${URL_SAFE_KEY_PATTERN})${KEY_IDENTIFIER_SEGMENT}\\2[ \\t]*(?:[:=]|%3A|%3D)[ \\t]*)${VALUE_PATTERN}`,
  'gi',
);

const TOKEN_VALUE_PATTERN = `[A-Za-z0-9._\\-/+=]{8,}`;
const SPACE_KEYWORDS = [
  ...SENSITIVE_KEY_PATTERNS.map((p) =>
    p.replace(/[-_]/g, '(?:[-_]|%2D|%5F|%2d|%5f)?'),
  ),
  'bearer',
];
const SPACE_SEPARATED_REGEX = new RegExp(
  `\\b((?:--)?(?:${SPACE_KEYWORDS.join('|')})(?:[ \\t]*:[ \\t]*bearer)?[ \\t]+)(${TOKEN_VALUE_PATTERN})`,
  'gi',
);

// Zero-backtracking token scanner + O(1) suffix check to guarantee strictly O(N) redaction.
const PATH_TOKEN_REGEX = /(?:[a-zA-Z]:(?=[/\\]))?[^\s"'`<>|=:([,;)\]]+/g;
const SENSITIVE_FILE_EXT_SUFFIX_REGEX = /[^/\\.]\.(?:key|pem|p12|pfx)$/i;

/**
 * Checks whether an object key or parameter name matches a sensitive pattern.
 */
export function isSensitiveKey(key: string): boolean {
  // Decode key to handle URL-encoded sensitive keys (e.g., api%5fkey)
  let decodedKey = key;
  try {
    decodedKey = decodeURIComponent(key);
  } catch {
    // Ignore decoding errors
  }
  const keyNormalized = decodedKey.toLowerCase().replace(/[-_]/g, '');
  return SENSITIVE_KEY_PATTERNS.some((pattern) =>
    keyNormalized.includes(pattern.replace(/[-_]/g, '')),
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
  let startIndex = 0;
  while ((startIndex = sanitized.indexOf('-----BEGIN', startIndex)) !== -1) {
    const endOfBegin = sanitized.indexOf('-----', startIndex + 10);
    if (endOfBegin === -1) {
      break; // No closing dashes for the BEGIN header
    }

    const headerLabel = sanitized.slice(startIndex + 10, endOfBegin);
    const isValidPemHeader =
      headerLabel.length > 0 &&
      headerLabel.length <= MAX_PEM_HEADER_LENGTH &&
      VALID_PEM_HEADER_REGEX.test(headerLabel);

    if (!isValidPemHeader) {
      // Advance past this non-PEM header without skipping any subsequent
      // valid PEM blocks (note endOfBegin may itself start the next -----BEGIN).
      startIndex = endOfBegin;
      continue;
    }

    // Find the END header
    const endHeaderStart = sanitized.indexOf('-----END', endOfBegin + 5);
    if (endHeaderStart === -1) {
      sanitized = sanitized.slice(0, startIndex) + '[REDACTED_PEM]';
      break;
    }

    const endHeaderEnd = sanitized.indexOf('-----', endHeaderStart + 8);
    if (endHeaderEnd === -1) {
      sanitized = sanitized.slice(0, startIndex) + '[REDACTED_PEM]';
      break;
    }

    // We found a complete block. Replace it.
    const before = sanitized.substring(0, startIndex);
    const after = sanitized.substring(endHeaderEnd + 5);
    sanitized = before + '[REDACTED_PEM]' + after;

    // Resume searching after the redacted block
    startIndex = before.length + '[REDACTED_PEM]'.length;
  }

  // 2. Redact URLs with embedded credentials (e.g. postgres://user:pass@host)
  sanitized = sanitized.replace(
    URL_CREDENTIALS_REGEX,
    '$1[REDACTED]:[REDACTED]@',
  );

  // 3. Redact known high-confidence token formats (Google API keys, GitHub PATs, AWS keys, JWTs)
  sanitized = sanitized.replace(KNOWN_SECRET_TOKEN_REGEX, '[REDACTED]');

  // 4. Handle key-value pairs with delimiters (=, :, CLI-style --flag, suffixed keys)
  sanitized = sanitized.replace(KEY_WITH_DELIMITER_REGEX, '$1[REDACTED]');

  // 5. Handle space-separated sensitive keywords (e.g. "password mypass", "--api-key secret")
  sanitized = sanitized.replace(SPACE_SEPARATED_REGEX, '$1[REDACTED]');

  // 6. Handle sensitive key/certificate file path redaction (zero-backtracking token scan)
  sanitized = sanitized.replace(PATH_TOKEN_REGEX, (token) =>
    SENSITIVE_FILE_EXT_SUFFIX_REGEX.test(token)
      ? '/path/to/[REDACTED].key'
      : token,
  );

  return sanitized;
}

/**
 * Sanitizes LLM thought content by redacting sensitive data patterns.
 */
export function sanitizeThoughtContent(text: string): string {
  return sanitizeErrorMessage(text);
}
