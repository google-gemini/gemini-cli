/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { IgnoreFileParser } from './ignoreFileParser.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { GEMINI_IGNORE_FILE_NAME } from '../config/constants.js';

describe('IgnoreFileParser', () => {
  let projectRoot: string;

  async function createTestFile(filePath: string, content = '') {
    const fullPath = path.join(projectRoot, filePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content);
  }

  beforeEach(async () => {
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ignore-file-test-'));
  });

  afterEach(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('Basic File Loading', () => {
    it('should identify paths ignored by a single ignore file', async () => {
      await createTestFile(
        GEMINI_IGNORE_FILE_NAME,
        'ignored.txt\n/ignored_dir/',
      );
      const parser = new IgnoreFileParser(projectRoot, GEMINI_IGNORE_FILE_NAME);

      expect(parser.isIgnored('ignored.txt', false)).toBe(true);
      expect(parser.isIgnored('ignored_dir/file.txt', false)).toBe(true);
      expect(parser.isIgnored('keep.txt', false)).toBe(false);
      expect(parser.isIgnored('ignored_dir', true)).toBe(true);
    });

    it('should handle missing or empty ignore files gracefully', () => {
      const parser = new IgnoreFileParser(projectRoot, 'nonexistent.ignore');
      expect(parser.isIgnored('any.txt', false)).toBe(false);
      expect(parser.hasPatterns()).toBe(false);
    });
  });

  describe('Multiple Ignore File Priority', () => {
    const primary = 'primary.ignore';
    const secondary = 'secondary.ignore';

    it('should prioritize patterns from the first file in the input list', async () => {
      // First file un-ignores, second file ignores
      await createTestFile(primary, '!important.log');
      await createTestFile(secondary, '*.log');

      const parser = new IgnoreFileParser(projectRoot, [primary, secondary]);

      expect(parser.isIgnored('other.log', false)).toBe(true);
      expect(parser.isIgnored('important.log', false)).toBe(false);
    });

    it('should return existing ignore file paths in priority order', async () => {
      await createTestFile(primary, 'pattern');
      await createTestFile(secondary, 'pattern');

      const parser = new IgnoreFileParser(projectRoot, [primary, secondary]);
      const paths = parser.getIgnoreFilePaths();
      // Implementation returns in reverse order of processing (first file = highest priority = last processed)
      expect(paths[0]).toBe(path.join(projectRoot, secondary));
      expect(paths[1]).toBe(path.join(projectRoot, primary));
    });

    it('should expand wildcard patterns across all files considering cross-file negations', async () => {
      await createTestFile(primary, '!build/keep.txt');
      await createTestFile(secondary, 'build/**');

      const parser = new IgnoreFileParser(projectRoot, [primary, secondary]);

      expect(parser.isIgnored('build/output.js', false)).toBe(true);
      expect(parser.isIgnored('build/keep.txt', false)).toBe(false);
      expect(parser.isIgnored('build', true)).toBe(false);
    });
  });

  describe('Direct Pattern Input (isPatterns = true)', () => {
    it('should use raw patterns passed directly in the constructor', () => {
      const parser = new IgnoreFileParser(
        projectRoot,
        ['*.tmp', '!safe.tmp'],
        true,
      );

      expect(parser.isIgnored('temp.tmp', false)).toBe(true);
      expect(parser.isIgnored('safe.tmp', false)).toBe(false);
    });

    it('should return provided patterns via getPatterns()', () => {
      const patterns = ['*.a', '*.b'];
      const parser = new IgnoreFileParser(projectRoot, patterns, true);
      expect(parser.getPatterns()).toEqual(patterns);
    });
  });

  describe('Absolute and Home-Directory Ignore File Paths', () => {
    it('should load and report an absolute ignore file path outside projectRoot', async () => {
      const externalDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'external-ignore-test-'),
      );
      try {
        const externalIgnorePath = path.join(externalDir, 'gemini-ignore');
        await fs.writeFile(externalIgnorePath, 'secret/\n*.key');

        const parser = new IgnoreFileParser(projectRoot, externalIgnorePath);

        expect(parser.hasPatterns()).toBe(true);
        expect(parser.isIgnored('secret/x.txt', false)).toBe(true);
        expect(parser.isIgnored('api.key', false)).toBe(true);
        expect(parser.isIgnored('public.txt', false)).toBe(false);
        expect(parser.getIgnoreFilePaths()).toEqual([externalIgnorePath]);
      } finally {
        await fs.rm(externalDir, { recursive: true, force: true });
      }
    });

    it('should expand leading ~/ using homedir when loading and reporting ignore files', async () => {
      const fakeHome = await fs.mkdtemp(
        path.join(os.tmpdir(), 'ignore-home-test-'),
      );
      const prevHome = process.env['GEMINI_CLI_HOME'];
      process.env['GEMINI_CLI_HOME'] = fakeHome;
      try {
        const homeIgnorePath = path.join(fakeHome, '.config', 'gemini-ignore');
        await fs.mkdir(path.dirname(homeIgnorePath), { recursive: true });
        await fs.writeFile(homeIgnorePath, 'credentials.json');

        const parser = new IgnoreFileParser(
          projectRoot,
          '~/.config/gemini-ignore',
        );

        expect(parser.hasPatterns()).toBe(true);
        expect(parser.isIgnored('credentials.json', false)).toBe(true);
        expect(parser.isIgnored('readme.md', false)).toBe(false);
        expect(parser.getIgnoreFilePaths()).toEqual([homeIgnorePath]);
      } finally {
        if (prevHome === undefined) {
          delete process.env['GEMINI_CLI_HOME'];
        } else {
          process.env['GEMINI_CLI_HOME'] = prevHome;
        }
        await fs.rm(fakeHome, { recursive: true, force: true });
      }
    });

    it('should preserve priority order when mixing absolute and relative ignore files', async () => {
      const externalDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'external-prio-test-'),
      );
      try {
        const externalPrimary = path.join(externalDir, 'global.ignore');
        await fs.writeFile(externalPrimary, '!secret/keep.txt');
        await createTestFile('local.ignore', 'secret/*.txt');

        const parser = new IgnoreFileParser(projectRoot, [
          externalPrimary,
          'local.ignore',
        ]);

        expect(parser.isIgnored('secret/drop.txt', false)).toBe(true);
        expect(parser.isIgnored('secret/keep.txt', false)).toBe(false);
        expect(parser.getIgnoreFilePaths()).toEqual([
          path.join(projectRoot, 'local.ignore'),
          externalPrimary,
        ]);
      } finally {
        await fs.rm(externalDir, { recursive: true, force: true });
      }
    });
  });
});
