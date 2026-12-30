/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { LRUCache } from 'mnemonist';
import { type ParsedSandboxDenial } from '../../services/sandboxManager.js';
import type { ShellExecutionResult } from '../../services/shellExecutionService.js';
import { isValidPathString } from '../../utils/paths.js';

/**
 * Type for the sandbox denial error cache.
 * Stores normalized error output to prevent redundant processing.
 */
export type SandboxDenialCache = LRUCache<string, boolean>;

/**
 * Creates a new sandbox denial cache with a standard LRU policy.
 */
export function createSandboxDenialCache(maxSize = 10): SandboxDenialCache {
  return new LRUCache<string, boolean>(maxSize);
}

/**
 * Sanitizes extracted paths to prevent path traversal vulnerabilities.
 * Filters out paths containing '..' or null bytes.
 */
export function sanitizeExtractedPath(p: string): string | undefined {
  if (!isValidPathString(p)) return undefined;

  // Reject paths with directory traversal components
  const parts = p.split(/[/\\]/);
  if (parts.includes('..')) {
    return undefined;
  }

  // Reject paths with internal tildes (tilde should only be at the beginning)
  if (p.indexOf('~') > 0) {
    return undefined;
  }

  // Basic normalization without resolving symlinks or accessing the file system
  let normalized = p;

  // Collapse multiple slashes
  normalized = normalized.replace(/\/+/g, '/');

  // Remove single dot segments
  normalized = normalized.replace(/\/\.\//g, '/');

  // Remove trailing slashes (unless it's exactly '/')
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }

  return normalized;
}

const DENIAL =
  '(?:operation not permitted|permission denied|read-only file system)';
const GAP = String.raw`[ \t\r:,[\]]*`;

// A quoted path runs to its closing quote, so it can contain spaces. GNU tools
// print typographic quotes in UTF-8 locales. The lookarounds skip a name that
// contains a quote itself, because its end is ambiguous.
const QUOTED_PATH = String.raw`(?:(?<!')'([/~][^'\n]*)'|"([/~][^"\n]*)"|‘([/~][^’\n]*)’)(?![\p{L}\p{N}$\\])`;

// Some messages name a source and a destination, for example `'/a' -> '/b'` in
// Node.js and Python, or `'/a' to '/b'` and `'/b' => '/a'` in GNU tools. Either
// one can be the denied path, so both are extracted.
const QUOTED_PATHS = String.raw`${QUOTED_PATH}(?: (?:->|=>|to|from) ${QUOTED_PATH})?`;

// Text up to the next `: `. A space before `/` or `~` starts another path.
const PATH_TEXT = String.raw`(?:(?!:\s|[ \t][/~])[^\n])*`;

// In `tool: /path: message` both ends are known, so the path can contain spaces.
const PATH_AFTER_COLON = String.raw`(?:^|:[ \t]+)([/~]${PATH_TEXT}):`;

// In `could not open /path for writing: message` the words after the last slash
// may not belong to the path, so it ends at the first space there.
const PATH_IN_TEXT = String.raw`(?:^|[ \t[])([/~](?:${PATH_TEXT}/)?[^\s/:,\]'"]*)(?:[ \t][^\n/:]*)?`;

// `\w` is ASCII-only, so letters, marks and digits are matched by Unicode property.
const PATH_CHARS = String.raw`\p{L}\p{M}\p{N}_.\-`;

// Where the end is not known, an unquoted path ends at whitespace. If the next
// word contains a slash, the space is probably part of the path, so the path is
// skipped instead of cut.
const UNQUOTED_END = String.raw`(?=$|[\s"'’)\]:,;])(?![ \t]+[^\s/~]+/)`;

/** Formats in which tools name the path they were denied. */
const DENIED_PATH_FORMATS = [
  // format: /path: operation not permitted or '/path' to '/path': permission denied
  String.raw`(?:${QUOTED_PATHS}|${PATH_AFTER_COLON}|${PATH_IN_TEXT})${GAP}${DENIAL}`,
  // format: operation not permitted, open '/path' or Permission denied: '/path' -> '/path'
  String.raw`${DENIAL}[^'"‘\n]{0,80}${QUOTED_PATHS}`,
  // format: operation not permitted, open /path
  String.raw`${DENIAL}${GAP}\w+${GAP}([/~](?:[${PATH_CHARS}/:~]*[${PATH_CHARS}/~])?)${UNQUOTED_END}`,
  // format: npm error path /path or npm ERR! path /path
  String.raw`npm[\s!]*[a-z]*err[a-z!]*[\s!]+path[\s!]*([/~][^\n]*?)[ \t\r]*$`,
  // format: FileNotFoundError: [Errno 2] No such file or directory: '/path' (sometimes returned in sandbox denials if directory is hidden)
  String.raw`filenotfounderror[^'"‘\n]{0,80}${QUOTED_PATHS}`,
].map((format) => new RegExp(format, 'gimu'));

// Any absolute path with at least two segments.
const ANY_PATH_FORMAT = new RegExp(
  String.raw`(?=['"‘\s[\]]?/[^/\n]+/[^/\n])(?:${QUOTED_PATH}|(?:^|[\s[\]])((?:/[${PATH_CHARS}]+){2,})${UNQUOTED_END})`,
  'gmu',
);

/**
 * Common POSIX-style sandbox denial detection.
 * Used by macOS and Linux sandbox managers.
 */
export function parsePosixSandboxDenials(
  result: ShellExecutionResult,
  cache?: SandboxDenialCache,
): ParsedSandboxDenial | undefined {
  const output = result.output || '';
  const errorOutput = result.error?.message;
  const fullText = output + '\n' + (errorOutput || '');
  const combined = fullText.toLowerCase();

  // Cache by the first 200 characters of the error to handle variable data (timestamps, PIDs)
  const cacheKey = combined.trim().slice(0, 200);
  if (cacheKey && cache?.has(cacheKey)) {
    return undefined;
  }

  const isFileDenial = [
    'operation not permitted',
    'permission denied',
    'eperm',
    'eacces',
    'vim:e303',
    'should be read/write',
    'sandbox_apply',
    'sandbox: ',
    'access denied',
    'read-only file system',
    'permissionerror',
    'fs.permissiondenied',
    'forbidden',
    'system.unauthorizedaccessexception',
  ].some((keyword) => combined.includes(keyword));

  const isNetworkDenial = [
    'error connecting to',
    'network is unreachable',
    'could not resolve host',
    'connection refused',
    'no address associated with hostname',
    'econnrefused',
    'enotfound',
    'etimedout',
    'econnreset',
    'network error',
    'getaddrinfo',
    'socket hang up',
    'connect-timeout',
    'err_pnpm_fetch',
    'err_pnpm_no_matching_version',
    "syscall: 'listen'",
    'socketexception',
    'networkaccessdenied',
  ].some((keyword) => combined.includes(keyword));

  if (!isFileDenial && !isNetworkDenial) {
    return undefined;
  }

  const filePaths = new Set<string>();
  const addPaths = (format: RegExp) => {
    for (const match of fullText.matchAll(format)) {
      for (const path of match.slice(1)) {
        const sanitized = path && sanitizeExtractedPath(path);
        if (sanitized) filePaths.add(sanitized);
      }
    }
  };

  // Extract denied paths (POSIX absolute paths or home-relative paths starting with ~)
  DENIED_PATH_FORMATS.forEach(addPaths);

  // Fallback heuristic: look for any absolute path in the output if it was a file denial
  if (isFileDenial && filePaths.size === 0) {
    addPaths(ANY_PATH_FORMAT);
  }

  if (cacheKey && cache) {
    cache.set(cacheKey, true);
  }

  return {
    network: isNetworkDenial || undefined,
    filePaths: filePaths.size > 0 ? Array.from(filePaths) : undefined,
  };
}
