/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  parsePosixSandboxDenials,
  createSandboxDenialCache,
} from './sandboxDenialUtils.js';
import type { ShellExecutionResult } from '../../services/shellExecutionService.js';

describe('parsePosixSandboxDenials', () => {
  it('should detect file system denial and extract paths', () => {
    const parsed = parsePosixSandboxDenials({
      output: 'ls: /root: Operation not permitted',
    } as unknown as ShellExecutionResult);
    expect(parsed).toBeDefined();
    expect(parsed?.filePaths).toContain('/root');
  });

  it('should detect network denial', () => {
    const parsed = parsePosixSandboxDenials({
      output: 'curl: (6) Could not resolve host: google.com',
    } as unknown as ShellExecutionResult);
    expect(parsed).toBeDefined();
    expect(parsed?.network).toBe(true);
  });

  it('should use fallback heuristic for absolute paths', () => {
    const parsed = parsePosixSandboxDenials({
      output:
        'operation not permitted\nsome error happened with /some/path/to/file',
    } as unknown as ShellExecutionResult);
    expect(parsed).toBeDefined();
    expect(parsed?.filePaths).toContain('/some/path/to/file');
  });

  it('should return undefined if no denial detected', () => {
    const parsed = parsePosixSandboxDenials({
      output: 'hello world',
    } as unknown as ShellExecutionResult);
    expect(parsed).toBeUndefined();
  });

  it('should detect npm specific file system denials', () => {
    const output = `
npm verbose logfile could not be created: Error: EPERM: operation not permitted, open '/Users/galzahavi/.npm/_logs/2026-04-01T02_47_18_624Z-debug-0.log'
    `;
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed).toBeDefined();
    expect(parsed?.filePaths).toContain(
      '/Users/galzahavi/.npm/_logs/2026-04-01T02_47_18_624Z-debug-0.log',
    );
  });

  it('should detect npm specific path errors', () => {
    const output = `
npm error code EPERM
npm error syscall open
npm error path /Users/galzahavi/.npm/_cacache/tmp/ccf579a2
    `;
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed).toBeDefined();
    expect(parsed?.filePaths).toContain(
      '/Users/galzahavi/.npm/_cacache/tmp/ccf579a2',
    );
  });

  it('should detect network denials with ENOTFOUND', () => {
    const output = `
npm http fetch GET https://registry.npmjs.org/2 attempt 1 failed with ENOTFOUND
    `;
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed).toBeDefined();
    expect(parsed?.network).toBe(true);
  });

  it('should detect non-verbose npm path errors', () => {
    const output = `
npm ERR! code EPERM
npm ERR! syscall open
npm ERR! path /Users/galzahavi/.npm/_cacache/tmp/ccf579a2
    `;
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed).toBeDefined();
    expect(parsed?.filePaths).toContain(
      '/Users/galzahavi/.npm/_cacache/tmp/ccf579a2',
    );
  });

  it('should detect pnpm specific network errors', () => {
    const output = `
ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/nonexistent: Not Found
    `;
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed).toBeDefined();
    expect(parsed?.network).toBe(true);
  });

  it('should detect pnpm specific file system errors', () => {
    const output = `
EACCES: permission denied, mkdir '/Users/galzahavi/.pnpm-store/v3'
    `;
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed).toBeDefined();
    expect(parsed?.filePaths).toContain('/Users/galzahavi/.pnpm-store/v3');
  });

  it('should detect Python PermissionError and extract path accurately', () => {
    const output = `Caught exception: [Errno 13] Permission denied: '/etc/test_sandbox_denial'
Traceback (most recent call last):
  File "/usr/local/google/home/davidapierce/gemini-cli/repro_sandbox.py", line 9, in <module>
    raise e
  File "/usr/local/google/home/davidapierce/gemini-cli/repro_sandbox.py", line 5, in <module>
    with open('/etc/test_sandbox_denial', 'w') as f:
         ~~~~^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
PermissionError: [Errno 13] Permission denied: '/etc/test_sandbox_denial'`;

    const parsed = parsePosixSandboxDenials({
      output,
      exitCode: 1,
      error: null,
    } as unknown as ShellExecutionResult);

    expect(parsed?.filePaths).toEqual(['/etc/test_sandbox_denial']);
  });

  it('should detect new keywords like "access denied" and "forbidden"', () => {
    const parsed1 = parsePosixSandboxDenials({
      output: 'Access denied to /var/log/syslog',
      exitCode: 1,
      error: null,
    } as unknown as ShellExecutionResult);
    expect(parsed1?.filePaths).toContain('/var/log/syslog');

    const parsed2 = parsePosixSandboxDenials({
      output: 'Forbidden: access to /root/secret is not allowed',
      exitCode: 1,
      error: null,
    } as unknown as ShellExecutionResult);
    expect(parsed2?.filePaths).toContain('/root/secret');
  });

  it('should detect read-only file system error', () => {
    const parsed = parsePosixSandboxDenials({
      output: 'rm: cannot remove /mnt/usb/test: Read-only file system',
      exitCode: 1,
      error: null,
    } as unknown as ShellExecutionResult);
    expect(parsed?.filePaths).toContain('/mnt/usb/test');
  });

  it.each([
    [
      'a quoted path with a space',
      "Error: EPERM: operation not permitted, open '/Users/u/Library/Application Support/App/new.txt'",
      '/Users/u/Library/Application Support/App/new.txt',
    ],
    [
      'a quoted path with a space on a read-only file system',
      "Error: EROFS: read-only file system, open '/home/u/My Files/new.txt'",
      '/home/u/My Files/new.txt',
    ],
    [
      'a quoted path with a space after another system call',
      "Error: EPERM: operation not permitted, mkdir '/Users/u/My Files/new'",
      '/Users/u/My Files/new',
    ],
    [
      'a quoted path with an apostrophe',
      'touch: cannot touch "/home/u/it\'s here/new.txt": Permission denied',
      "/home/u/it's here/new.txt",
    ],
    [
      'an unquoted path with a space',
      'touch: /Users/u/Library/Application Support/App/new.txt: Operation not permitted',
      '/Users/u/Library/Application Support/App/new.txt',
    ],
    [
      'an unquoted path that ends in a name with a space',
      'ls: /Users/u/Library/Application Support: Operation not permitted',
      '/Users/u/Library/Application Support',
    ],
    [
      'an unquoted path with a space before other words',
      'could not open /Users/u/My Files/new.txt for writing: Permission denied',
      '/Users/u/My Files/new.txt',
    ],
    [
      'an unquoted path with a space after a syscall name',
      'open /Users/u/Library/Application Support/gh/config.yml: operation not permitted',
      '/Users/u/Library/Application Support/gh/config.yml',
    ],
    [
      'an npm path line with a space',
      'npm error code EPERM\nnpm error path /Users/u/Library/Application Support/npm/_cacache',
      '/Users/u/Library/Application Support/npm/_cacache',
    ],
    [
      'a quoted path in a non-Latin script',
      "PermissionError: [Errno 13] Permission denied: '/home/u/Документы/new.txt'",
      '/home/u/Документы/new.txt',
    ],
    [
      'an unquoted path in a non-Latin script',
      '/usr/local/bin/bash: line 1: /home/u/データ/new.txt: Permission denied',
      '/home/u/データ/new.txt',
    ],
    [
      'a path with a combining mark',
      "Error: EACCES: permission denied, open '/Users/jose\u0301/new.txt'",
      '/Users/jose\u0301/new.txt',
    ],
    [
      'a path in typographic quotes',
      'mkdir: cannot create directory ‘/home/u/Documents/new’: Read-only file system',
      '/home/u/Documents/new',
    ],
    [
      'only the denied path when two paths are listed',
      'mv: rename /Users/u/a b to /Users/u/My Files/b: Operation not permitted',
      '/Users/u/My Files/b',
    ],
  ])('should extract %s in full', (_description, output, expected) => {
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed?.filePaths).toEqual([expected]);
  });

  it.each([
    [
      'a Node.js error',
      "Error: EPERM: operation not permitted, copyfile '/work/a.txt' -> '/Users/u/My Files/b.txt'",
      ['/work/a.txt', '/Users/u/My Files/b.txt'],
    ],
    [
      'a Node.js error on a read-only file system',
      "Error: EROFS: read-only file system, rename '/work/a.txt' -> '/home/u/b.txt'",
      ['/work/a.txt', '/home/u/b.txt'],
    ],
    [
      'a Python error',
      "PermissionError: [Errno 13] Permission denied: '/work/a.txt' -> '/home/u/b.txt'",
      ['/work/a.txt', '/home/u/b.txt'],
    ],
    [
      'a GNU mv error',
      "mv: cannot move '/home/u/a.txt' to '/work/b.txt': Permission denied",
      ['/home/u/a.txt', '/work/b.txt'],
    ],
    [
      'a GNU ln error',
      "ln: failed to create hard link '/home/u/b.txt' => '/work/a.txt': Permission denied",
      ['/home/u/b.txt', '/work/a.txt'],
    ],
  ])('should extract both paths of %s', (_description, output, expected) => {
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed?.filePaths).toEqual(expected);
  });

  it.each([
    [
      'a quote inside a quoted path',
      "Error: EACCES: permission denied, open '/home/u/it's here/new.txt'",
    ],
    [
      'a space in a path without a clear end',
      'Access denied to /Users/u/My Files/new.txt',
    ],
  ])('should not report a shortened path for %s', (_description, output) => {
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed).toBeDefined();
    expect(parsed?.filePaths).toBeUndefined();
  });

  it('should reject paths with directory traversal', () => {
    const output = 'ls: /etc/shadow/../../etc/passwd: Operation not permitted';
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed?.filePaths || []).not.toContain(
      '/etc/shadow/../../etc/passwd',
    );
  });

  it('should reject home-relative paths with directory traversal', () => {
    const output = "Operation not permitted, open '~/../../etc/shadow'";
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed?.filePaths || []).not.toContain('~/../../etc/shadow');
  });

  it('should reject paths with null bytes', () => {
    const output = "Operation not permitted, open '/etc/passwd\0/foo'";
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed?.filePaths || []).not.toContain('/etc/passwd\0/foo');
  });

  it('should reject paths with internal tildes', () => {
    const output = "Operation not permitted, open '/home/user/~/config'";
    const parsed = parsePosixSandboxDenials({
      output,
    } as unknown as ShellExecutionResult);
    expect(parsed?.filePaths || []).not.toContain('/home/user/~/config');
  });

  it('should suppress redundant denials if cache is provided', () => {
    const cache = createSandboxDenialCache();
    const result = {
      output: 'ls: /root: Operation not permitted',
    } as unknown as ShellExecutionResult;

    // First call: should process
    const parsed1 = parsePosixSandboxDenials(result, cache);
    expect(parsed1).toBeDefined();

    // Second call: should be suppressed
    const parsed2 = parsePosixSandboxDenials(result, cache);
    expect(parsed2).toBeUndefined();
  });

  it('should not suppress denials if no cache is provided', () => {
    const result = {
      output: 'ls: /root: Operation not permitted',
    } as unknown as ShellExecutionResult;

    const parsed1 = parsePosixSandboxDenials(result);
    expect(parsed1).toBeDefined();

    const parsed2 = parsePosixSandboxDenials(result);
    expect(parsed2).toBeDefined();
  });
});
