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

  // Extract denied paths (POSIX absolute paths or home-relative paths starting with ~)
  const quotedPath = /(?:'[/~][^'\r\n]*'|"[/~][^"\r\n]*"|‘[/~][^’\r\n]*’)/
    .source;
  // Stop at diagnostic separators like "bash: line 1:", but allow colons in timestamps.
  const barePath = /[/~](?:[^:\r\n,'"‘’[\]]|:(?!\s))*?/.source;
  const pathEnd = /(?=[ \t]*$|:(?=\s)|[,\]'"’])/.source;
  const trailingPath = `(${quotedPath}|${barePath}${pathEnd})`;
  const regexes = [
    // format: tool: /path: permission denied
    new RegExp(
      String.raw`(?:^|[ \t])(${quotedPath}|${barePath})[ \t:,'"[\]]*(?:operation not permitted|permission denied|read-only file system)`,
      'gim',
    ),
    // format: operation not permitted, open '/path' or EACCES: permission denied, mkdir '/path'
    new RegExp(
      String.raw`(?:(?:operation not permitted|permission denied)[ \t:,\[\]]*open|eacces[ \t:,\[\]]*permission denied[ \t:,\[\]]*\w+)[ \t:,\[\]]*${trailingPath}`,
      'gim',
    ),
    // format: npm error path /path or npm ERR! path /path
    new RegExp(
      String.raw`npm[ \t!]*[a-z]*err[a-z!]*[ \t!]+path[ \t!]*${trailingPath}`,
      'gim',
    ),
    // Python exceptions and Node errors with a quoted path after the diagnostic
    new RegExp(
      String.raw`(?:permissionerror|filenotfounderror|error:[ \t]*eacces:[ \t]*permission denied)[^'"‘\r\n]*(${quotedPath})`,
      'gi',
    ),
  ];

  let matchedPath = false;
  for (const regex of regexes) {
    let match;
    while ((match = regex.exec(fullText)) !== null) {
      matchedPath = true;
      const value = match[1];
      const sanitized = sanitizeExtractedPath(
        /^['"‘]/.test(value) ? value.slice(1, -1) : value,
      );
      if (sanitized) filePaths.add(sanitized);
    }
  }

  // Fallback heuristic: look for any absolute path in the output if it was a file denial
  // Never retry a rejected path as a shorter prefix.
  if (isFileDenial && !matchedPath) {
    const fallbackRegex =
      /(?:^|[\s"'[\]])(\/[\p{L}\p{M}\p{N}_.-]+(?:\/[\p{L}\p{M}\p{N}_.-]+)+)(?:$|[\s"'[\]:])/giu;
    let m;
    while ((m = fallbackRegex.exec(fullText)) !== null) {
      const sanitized = sanitizeExtractedPath(m[1]);
      if (sanitized) filePaths.add(sanitized);
    }
  }

  if (cacheKey && cache) {
    cache.set(cacheKey, true);
  }

  return {
    network: isNetworkDenial || undefined,
    filePaths: filePaths.size > 0 ? Array.from(filePaths) : undefined,
  };
}
