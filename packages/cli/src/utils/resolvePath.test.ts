/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { homedir as coreHomedir } from '@google/gemini-cli-core';
import { resolvePath } from './resolvePath.js';

vi.mock('node:os', () => ({
  homedir: vi.fn(),
}));

vi.mock('@google/gemini-cli-core', () => ({
  homedir: vi.fn(() => os.homedir()),
}));

describe('resolvePath', () => {
  beforeEach(() => {
    vi.mocked(os.homedir).mockReturnValue('/home/user');
  });

  it.each([
    ['', ''],
    ['/foo/bar', path.normalize('/foo/bar')],
    ['~/foo', path.join('/home/user', 'foo')],
    ['~', path.normalize('/home/user')],
    ['%userprofile%/foo', path.join('/home/user', 'foo')],
    ['%USERPROFILE%/foo', path.join('/home/user', 'foo')],
  ])('resolvePath(%s) should return %s', (input, expected) => {
    expect(resolvePath(input)).toBe(expected);
  });

  it('should handle path normalization', () => {
    expect(resolvePath('/foo//bar/../baz')).toBe(path.normalize('/foo/baz'));
  });

  describe('on Windows', () => {
    const originalPlatform = process.platform;

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {
        value: 'win32',
        configurable: true,
      });
      vi.mocked(os.homedir).mockReturnValue('C:\\Users\\user');
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    });

    it.each([
      ['~\\policies\\custom.toml', 'C:\\Users\\user\\policies\\custom.toml'],
      ['~\\', 'C:\\Users\\user\\'],
      ['~', 'C:\\Users\\user'],
      ['~/nested/dir/file.txt', 'C:\\Users\\user\\nested\\dir\\file.txt'],
      ['~\\foo\\..\\bar', 'C:\\Users\\user\\bar'],
      ['%USERPROFILE%\\custom\\path', 'C:\\Users\\user\\custom\\path'],
      ['%userprofile%/custom/path', 'C:\\Users\\user\\custom\\path'],
      ['~foo', '~foo'],
      ['relative\\path', 'relative\\path'],
    ])('on Windows, resolvePath(%s) should return %s', (input, expected) => {
      expect(resolvePath(input)).toBe(expected);
    });
  });

  describe('on POSIX', () => {
    const originalPlatform = process.platform;

    beforeEach(() => {
      Object.defineProperty(process, 'platform', {
        value: 'linux',
        configurable: true,
      });
      vi.mocked(os.homedir).mockReturnValue('/home/user');
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    });

    it.each([
      ['~\\policies\\custom.toml', '~\\policies\\custom.toml'],
      ['~\\foo', '~\\foo'],
      ['~/foo', '/home/user/foo'],
      ['~', '/home/user'],
      ['~foo', '~foo'],
      ['%userprofile%/foo', '/home/user/foo'],
      ['/foo/bar', '/foo/bar'],
    ])('on POSIX, resolvePath(%s) should return %s', (input, expected) => {
      expect(resolvePath(input)).toBe(expected);
    });
  });

  describe('when GEMINI_CLI_HOME differs from real home', () => {
    beforeEach(() => {
      vi.stubEnv('GEMINI_CLI_HOME', '/custom/gemini-cli-home');
      vi.mocked(coreHomedir).mockReturnValue('/custom/gemini-cli-home');
      vi.mocked(os.homedir).mockReturnValue('/home/user');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.mocked(coreHomedir).mockImplementation(() => os.homedir());
    });

    it('should expand ~/projects and ~ to os.homedir() instead of GEMINI_CLI_HOME', () => {
      expect(resolvePath('~/projects')).toBe(
        path.join('/home/user', 'projects'),
      );
      expect(resolvePath('~')).toBe(path.normalize('/home/user'));
    });

    it('should expand %userprofile% paths to os.homedir() instead of GEMINI_CLI_HOME', () => {
      expect(resolvePath('%userprofile%/projects')).toBe(
        path.join('/home/user', 'projects'),
      );
      expect(resolvePath('%USERPROFILE%/projects')).toBe(
        path.join('/home/user', 'projects'),
      );
    });
  });
});
