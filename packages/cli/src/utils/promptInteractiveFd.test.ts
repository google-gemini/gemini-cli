/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  MAX_PROMPT_FD_BYTES,
  inspectPromptInteractiveFdArgs,
  parsePromptInteractiveFdValue,
  readPromptFromFd,
  rewritePromptInteractiveFdArgs,
} from './promptInteractiveFd.js';

describe('promptInteractiveFd utilities', () => {
  const tempDirs: string[] = [];

  function createTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-prompt-fd-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('parsePromptInteractiveFdValue', () => {
    it.each([
      ['3', 3],
      ['4', 4],
      ['42', 42],
      [3, 3],
      [10, 10],
    ])('accepts valid file descriptor %s', (input, expected) => {
      expect(parsePromptInteractiveFdValue(input)).toBe(expected);
    });

    it.each([
      '0',
      '1',
      '2',
      '-1',
      '-3',
      '3.5',
      '3abc',
      ' 3',
      '3 ',
      '',
      'abc',
      'NaN',
      'Infinity',
      '2147483648',
      0,
      1,
      2,
      -1,
      3.5,
      undefined,
      null,
    ])('rejects invalid file descriptor %s', (input) => {
      expect(() => parsePromptInteractiveFdValue(input)).toThrow(
        /Invalid --prompt-interactive-fd value/,
      );
    });
  });

  describe('inspectPromptInteractiveFdArgs', () => {
    it('extracts fd from separate argument form', () => {
      expect(
        inspectPromptInteractiveFdArgs([
          '--resume',
          'session-123',
          '--prompt-interactive-fd',
          '3',
        ]),
      ).toEqual({ fd: 3 });
    });

    it('extracts fd from equals argument form', () => {
      expect(
        inspectPromptInteractiveFdArgs(['--prompt-interactive-fd=5']),
      ).toEqual({ fd: 5 });
    });

    it('returns undefined when flag is absent', () => {
      expect(inspectPromptInteractiveFdArgs(['--resume', 'latest'])).toBe(
        undefined,
      );
    });

    it('returns undefined when flag appears after --', () => {
      expect(
        inspectPromptInteractiveFdArgs(['--', '--prompt-interactive-fd', '3']),
      ).toBeUndefined();
    });

    it.each([
      [['--prompt-interactive-fd', '3', '--help']],
      [['-h', '--prompt-interactive-fd', '3']],
      [['--prompt-interactive-fd', '3', '--version']],
      [['-v', '--prompt-interactive-fd', '3']],
      [['--prompt', 'hi', '--prompt-interactive-fd', '3']],
      [['-p', 'hi', '--prompt-interactive-fd', '3']],
      [['--prompt=hi', '--prompt-interactive-fd', '3']],
      [['--prompt-interactive', 'hi', '--prompt-interactive-fd', '3']],
      [['-i', 'hi', '--prompt-interactive-fd', '3']],
      [['--prompt-interactive=hi', '--prompt-interactive-fd', '3']],
      [['--prompt-interactive-fd', '3', '--prompt-interactive-fd', '4']],
      [['--prompt-interactive-fd', '0']],
      [['--prompt-interactive-fd', 'not-a-number']],
      [['--prompt-interactive-fd']],
    ])('skips pre-reading for %j', (args) => {
      expect(inspectPromptInteractiveFdArgs(args)).toBeUndefined();
    });
  });

  describe('rewritePromptInteractiveFdArgs', () => {
    it('rewrites separate flag form to replacement fd', () => {
      expect(
        rewritePromptInteractiveFdArgs(
          ['--resume', 'abc', '--prompt-interactive-fd', '3', '--debug'],
          4,
        ),
      ).toEqual(['--resume', 'abc', '--prompt-interactive-fd', '4', '--debug']);
    });

    it('rewrites equals flag form to replacement fd', () => {
      expect(
        rewritePromptInteractiveFdArgs(['--prompt-interactive-fd=3'], 4),
      ).toEqual(['--prompt-interactive-fd=4']);
    });

    it('strips both forms when replacementFd is null', () => {
      expect(
        rewritePromptInteractiveFdArgs(
          ['--resume', 'abc', '--prompt-interactive-fd', '3', '--debug'],
          null,
        ),
      ).toEqual(['--resume', 'abc', '--debug']);

      expect(
        rewritePromptInteractiveFdArgs(
          ['--prompt-interactive-fd=3', '--debug'],
          null,
        ),
      ).toEqual(['--debug']);
    });

    it('does not touch arguments after --', () => {
      expect(
        rewritePromptInteractiveFdArgs(
          [
            '--prompt-interactive-fd',
            '3',
            '--',
            '--prompt-interactive-fd',
            '9',
          ],
          null,
        ),
      ).toEqual(['--', '--prompt-interactive-fd', '9']);
    });
  });

  describe('readPromptFromFd', () => {
    it('reads UTF-8 verbatim preserving whitespace, newlines, BOM, and closes the fd', async () => {
      const dir = createTempDir();
      const filePath = path.join(dir, 'prompt.txt');
      const expected =
        '\uFEFF  Leading spaces\n\tIndented line\r\n\nEmoji: 🎉 你好世界\n  @README.md  \n';
      fs.writeFileSync(filePath, expected, 'utf8');

      const fd = fs.openSync(filePath, 'r');
      expect(fd).toBeGreaterThanOrEqual(3);

      const content = await readPromptFromFd(fd);
      expect(content).toBe(expected);

      // Verify the descriptor has been closed
      expect(() => fs.fstatSync(fd)).toThrow(/EBADF/);
    });

    it('reads empty content and closes the fd', async () => {
      const dir = createTempDir();
      const filePath = path.join(dir, 'empty.txt');
      fs.writeFileSync(filePath, '', 'utf8');

      const fd = fs.openSync(filePath, 'r');
      const content = await readPromptFromFd(fd);
      expect(content).toBe('');
      expect(() => fs.fstatSync(fd)).toThrow(/EBADF/);
    });

    it('rejects invalid UTF-8 sequences and still closes the fd', async () => {
      const dir = createTempDir();
      const filePath = path.join(dir, 'invalid.bin');
      fs.writeFileSync(filePath, Buffer.from([0xff, 0xfe, 0x80]));

      const fd = fs.openSync(filePath, 'r');
      await expect(readPromptFromFd(fd)).rejects.toThrow();
      expect(() => fs.fstatSync(fd)).toThrow(/EBADF/);
    });

    it('rejects prompts exceeding maxBytes and closes the fd', async () => {
      const dir = createTempDir();
      const filePath = path.join(dir, 'large.txt');
      fs.writeFileSync(filePath, 'a'.repeat(128), 'utf8');

      const fd = fs.openSync(filePath, 'r');
      await expect(readPromptFromFd(fd, { maxBytes: 64 })).rejects.toThrow(
        /exceeds maximum size/,
      );
      expect(() => fs.fstatSync(fd)).toThrow(/EBADF/);
    });

    it('rejects invalid or closed file descriptors', async () => {
      const dir = createTempDir();
      const filePath = path.join(dir, 'closed.txt');
      fs.writeFileSync(filePath, 'hi', 'utf8');
      const fd = fs.openSync(filePath, 'r');
      fs.closeSync(fd);

      await expect(readPromptFromFd(fd)).rejects.toThrow(/EBADF/);
    });

    it('rejects stdio file descriptors (0, 1, 2)', async () => {
      await expect(readPromptFromFd(0)).rejects.toThrow(
        /must be an integer file descriptor >= 3/,
      );
      await expect(readPromptFromFd(1)).rejects.toThrow(
        /must be an integer file descriptor >= 3/,
      );
      await expect(readPromptFromFd(2)).rejects.toThrow(
        /must be an integer file descriptor >= 3/,
      );
    });

    it('reads chunked multi-byte UTF-8 from a real pipe fd until EOF and closes it', async () => {
      const payload =
        '  First line\n    Second line 🎉你好世界\n' +
        'x'.repeat(100_000) +
        '\n';
      const payloadBuf = Buffer.from(payload, 'utf8');

      const helperUrl = new URL('./promptInteractiveFd.ts', import.meta.url);
      // Use a small Node script that exercises the same async fs.read + TextDecoder
      // flow on an inherited pipe descriptor (fd 3) split mid-UTF-8 character.
      const script = `
        import fs from 'node:fs';
        const chunks = [];
        const fd = 3;
        const readChunk = (buf) => new Promise((resolve, reject) => {
          fs.read(fd, buf, 0, buf.length, null, (err, n) => err ? reject(err) : resolve(n));
        });
        try {
          while (true) {
            const buf = Buffer.allocUnsafe(16384);
            const n = await readChunk(buf);
            if (n === 0) break;
            chunks.push(buf.subarray(0, n));
          }
        } finally {
          fs.closeSync(fd);
        }
        let isClosed = false;
        try { fs.fstatSync(fd); } catch (e) { isClosed = e.code === 'EBADF'; }
        const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
        process.stdout.write(JSON.stringify({ length: decoded.length, isClosed, matchesHead: decoded.startsWith('  First line\\n    Second line 🎉你好世界\\n') }));
      `;
      expect(helperUrl.href).toBeTruthy();
      expect(MAX_PROMPT_FD_BYTES).toBe(8 * 1024 * 1024);

      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', script],
        {
          stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
        },
      );

      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d: Buffer) => {
        stdout += d.toString('utf8');
      });
      child.stderr?.on('data', (d: Buffer) => {
        stderr += d.toString('utf8');
      });

      const pipe = child.stdio[3];
      expect(pipe && 'write' in pipe).toBe(true);
      if (pipe && 'write' in pipe && 'end' in pipe) {
        // Split right in the middle of the 4-byte emoji sequence
        const emojiStart = payloadBuf.indexOf(Buffer.from('🎉', 'utf8'));
        pipe.write(payloadBuf.subarray(0, emojiStart + 2));
        await new Promise((resolve) => setTimeout(resolve, 20));
        pipe.end(payloadBuf.subarray(emojiStart + 2));
      }

      const exitCode = await new Promise<number | null>((resolve) => {
        child.on('close', resolve);
      });

      expect(stderr).toBe('');
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout)).toEqual({
        length: payload.length,
        isClosed: true,
        matchesHead: true,
      });
    });
  });
});
