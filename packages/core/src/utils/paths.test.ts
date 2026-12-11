/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  escapePath,
  unescapePath,
  isSubpath,
  tildeifyPath,
  shortenPath,
  normalizePath,
  resolveToRealPath,
  makeRelative,
  deduplicateAbsolutePaths,
  toAbsolutePath,
  toPathKey,
  isTrustedSystemPath,
  resolveDefensiveToolPath,
  hasBlockedPathSegment,
  stripExtendedLengthPrefix,
  getIdeConnectionDir,
} from './paths.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  const mockRealpath = (p: string) => p;
  const mockedFs = {
    ...(actual as object),
    realpathSync: mockRealpath,
  };
  Object.defineProperty(mockRealpath, 'native', {
    value: (p: string) => mockedFs.realpathSync(p),
    writable: true,
    configurable: true,
  });
  return mockedFs;
});

const mockPlatform = (platform: string) => {
  vi.stubGlobal(
    'process',
    Object.create(process, {
      platform: {
        get: () => platform,
      },
    }),
  );
};

describe('escapePath', () => {
  afterEach(() => vi.unstubAllGlobals());

  describe('in posix', () => {
    beforeEach(() => mockPlatform('linux'));

    it.each([
      ['spaces', 'my file.txt', 'my\\ file.txt'],
      ['tabs', 'file\twith\ttabs.txt', 'file\\\twith\\\ttabs.txt'],
      ['parentheses', 'file(1).txt', 'file\\(1\\).txt'],
      ['square brackets', 'file[backup].txt', 'file\\[backup\\].txt'],
      ['curly braces', 'file{temp}.txt', 'file\\{temp\\}.txt'],
      ['semicolons', 'file;name.txt', 'file\\;name.txt'],
      ['ampersands', 'file&name.txt', 'file\\&name.txt'],
      ['pipes', 'file|name.txt', 'file\\|name.txt'],
      ['asterisks', 'file*.txt', 'file\\*.txt'],
      ['question marks', 'file?.txt', 'file\\?.txt'],
      ['dollar signs', 'file$name.txt', 'file\\$name.txt'],
      ['backticks', 'file`name.txt', 'file\\`name.txt'],
      ['single quotes', "file'name.txt", "file\\'name.txt"],
      ['double quotes', 'file"name.txt', 'file\\"name.txt'],
      ['hash symbols', 'file#name.txt', 'file\\#name.txt'],
      ['exclamation marks', 'file!name.txt', 'file\\!name.txt'],
      ['tildes', 'file~name.txt', 'file\\~name.txt'],
      [
        'less than and greater than signs',
        'file<name>.txt',
        'file\\<name\\>.txt',
      ],
      [
        'multiple special characters',
        'my file (backup) [v1.2].txt',
        'my\\ file\\ \\(backup\\)\\ \\[v1.2\\].txt',
      ],
      ['normal file', 'normalfile.txt', 'normalfile.txt'],
      ['normal path', 'path/to/normalfile.txt', 'path/to/normalfile.txt'],
      [
        'real world example 1',
        'My Documents/Project (2024)/file [backup].txt',
        'My\\ Documents/Project\\ \\(2024\\)/file\\ \\[backup\\].txt',
      ],
      [
        'real world example 2',
        'file with $special &chars!.txt',
        'file\\ with\\ \\$special\\ \\&chars\\!.txt',
      ],
      ['empty string', '', ''],
      [
        'all special chars',
        ' ()[]{};&|*?$`\'"#!<>',
        '\\ \\(\\)\\[\\]\\{\\}\\;\\&\\|\\*\\?\\$\\`\\\'\\"\\#\\!\\<\\>',
      ],
    ])('should escape %s', (_, input, expected) => {
      expect(escapePath(input)).toBe(expected);
    });
  });

  describe('in windows', () => {
    beforeEach(() => mockPlatform('win32'));

    it.each([
      [
        'spaces',
        'C:\\path with spaces\\file.txt',
        '"C:\\path with spaces\\file.txt"',
      ],
      ['parentheses', 'file(1).txt', '"file(1).txt"'],
      ['special chars', 'file&name.txt', '"file&name.txt"'],
      ['caret', 'file^name.txt', '"file^name.txt"'],
      ['normal path', 'C:\\path\\to\\file.txt', 'C:\\path\\to\\file.txt'],
    ])('should escape %s', (_, input, expected) => {
      expect(escapePath(input)).toBe(expected);
    });
  });
});

describe('unescapePath', () => {
  afterEach(() => vi.unstubAllGlobals());

  describe('in posix', () => {
    beforeEach(() => mockPlatform('linux'));

    it.each([
      ['spaces', 'my\\ file.txt', 'my file.txt'],
      ['tabs', 'file\\\twith\\\ttabs.txt', 'file\twith\ttabs.txt'],
      ['parentheses', 'file\\(1\\).txt', 'file(1).txt'],
      ['square brackets', 'file\\[backup\\].txt', 'file[backup].txt'],
      ['curly braces', 'file\\{temp\\}.txt', 'file{temp}.txt'],
      [
        'multiple special characters',
        'my\\ file\\ \\(backup\\)\\ \\[v1.2\\].txt',
        'my file (backup) [v1.2].txt',
      ],
      ['normal file', 'normalfile.txt', 'normalfile.txt'],
      ['normal path', 'path/to/normalfile.txt', 'path/to/normalfile.txt'],
      ['empty string', '', ''],
    ])('should unescape %s', (_, input, expected) => {
      expect(unescapePath(input)).toBe(expected);
    });

    it.each([
      'my file.txt',
      'file(1).txt',
      'file[backup].txt',
      'My Documents/Project (2024)/file [backup].txt',
      'file with $special &chars!.txt',
      ' ()[]{};&|*?$`\'"#!~<>',
      'file\twith\ttabs.txt',
    ])('should unescape escaped %s', (input) => {
      expect(unescapePath(escapePath(input))).toBe(input);
    });
  });

  describe('in windows', () => {
    beforeEach(() => mockPlatform('win32'));

    it.each([
      [
        'quoted path',
        '"C:\\path with spaces\\file.txt"',
        'C:\\path with spaces\\file.txt',
      ],
      ['unquoted path', 'C:\\path\\to\\file.txt', 'C:\\path\\to\\file.txt'],
      ['partially quoted', '"C:\\path', '"C:\\path'],
      ['empty string', '', ''],
    ])('should unescape %s', (_, input, expected) => {
      expect(unescapePath(input)).toBe(expected);
    });

    it.each([
      'C:\\path\\to\\file.txt',
      'C:\\path with spaces\\file.txt',
      'file(1).txt',
      'file&name.txt',
    ])('should unescape escaped %s', (input) => {
      expect(unescapePath(escapePath(input))).toBe(input);
    });
  });
});

describe('isSubpath', () => {
  it('should return true for a direct subpath', () => {
    expect(isSubpath('/a/b', '/a/b/c')).toBe(true);
  });

  it('should return true for the same path', () => {
    expect(isSubpath('/a/b', '/a/b')).toBe(true);
  });

  it('should return false for a parent path', () => {
    expect(isSubpath('/a/b/c', '/a/b')).toBe(false);
  });

  it('should return false for a completely different path', () => {
    expect(isSubpath('/a/b', '/x/y')).toBe(false);
  });

  it('should handle relative paths', () => {
    expect(isSubpath('a/b', 'a/b/c')).toBe(true);
    expect(isSubpath('a/b', 'a/c')).toBe(false);
  });

  it('should handle paths with ..', () => {
    expect(isSubpath('/a/b', '/a/b/../b/c')).toBe(true);
    expect(isSubpath('/a/b', '/a/c/../b')).toBe(true);
  });

  it('should handle root paths', () => {
    expect(isSubpath('/', '/a')).toBe(true);
    expect(isSubpath('/a', '/')).toBe(false);
  });

  it('should handle trailing slashes', () => {
    expect(isSubpath('/a/b/', '/a/b/c')).toBe(true);
    expect(isSubpath('/a/b', '/a/b/c/')).toBe(true);
    expect(isSubpath('/a/b/', '/a/b/c/')).toBe(true);
  });
});

describe.skipIf(process.platform !== 'win32')('isSubpath on Windows', () => {
  afterEach(() => vi.unstubAllGlobals());

  beforeEach(() => mockPlatform('win32'));

  it('should return true for a direct subpath on Windows', () => {
    expect(isSubpath('C:\\Users\\Test', 'C:\\Users\\Test\\file.txt')).toBe(
      true,
    );
  });

  it('should return true for the same path on Windows', () => {
    expect(isSubpath('C:\\Users\\Test', 'C:\\Users\\Test')).toBe(true);
  });

  it('should return false for a parent path on Windows', () => {
    expect(isSubpath('C:\\Users\\Test\\file.txt', 'C:\\Users\\Test')).toBe(
      false,
    );
  });

  it('should return false for a different drive on Windows', () => {
    expect(isSubpath('C:\\Users\\Test', 'D:\\Users\\Test')).toBe(false);
  });

  it('should be case-insensitive for drive letters on Windows', () => {
    expect(isSubpath('c:\\Users\\Test', 'C:\\Users\\Test\\file.txt')).toBe(
      true,
    );
  });

  it('should be case-insensitive for path components on Windows', () => {
    expect(isSubpath('C:\\Users\\Test', 'c:\\users\\test\\file.txt')).toBe(
      true,
    );
  });

  it('should handle mixed slashes on Windows', () => {
    expect(isSubpath('C:/Users/Test', 'C:\\Users\\Test\\file.txt')).toBe(true);
  });

  it('should handle trailing slashes on Windows', () => {
    expect(isSubpath('C:\\Users\\Test\\', 'C:\\Users\\Test\\file.txt')).toBe(
      true,
    );
  });

  it('should handle relative paths correctly on Windows', () => {
    expect(isSubpath('Users\\Test', 'Users\\Test\\file.txt')).toBe(true);
    expect(isSubpath('Users\\Test\\file.txt', 'Users\\Test')).toBe(false);
  });
});

describe.skipIf(process.platform !== 'darwin')('isSubpath on Darwin', () => {
  afterEach(() => vi.unstubAllGlobals());

  beforeEach(() => mockPlatform('darwin'));

  it('should be case-insensitive for path components on Darwin', () => {
    expect(isSubpath('/PROJECT', '/project/src')).toBe(true);
  });

  it('should return true for a direct subpath on Darwin', () => {
    expect(isSubpath('/Users/Test', '/Users/Test/file.txt')).toBe(true);
  });
});

describe('tildeifyPath', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe('on POSIX', () => {
    beforeEach(() => {
      mockPlatform('linux');
      vi.stubEnv('GEMINI_CLI_HOME', '/Users/al');
    });

    it('should replace the exact home directory with ~', () => {
      expect(tildeifyPath('/Users/al')).toBe('~');
    });

    it('should replace the home directory with a trailing slash with ~/', () => {
      expect(tildeifyPath('/Users/al/')).toBe('~/');
    });

    it('should replace descendant paths under the home directory', () => {
      expect(tildeifyPath('/Users/al/proj')).toBe('~/proj');
      expect(tildeifyPath('/Users/al/Documents/app/index.ts')).toBe(
        '~/Documents/app/index.ts',
      );
    });

    it('should leave sibling directories sharing the home prefix unchanged', () => {
      expect(tildeifyPath('/Users/albert')).toBe('/Users/albert');
      expect(tildeifyPath('/Users/albert/proj')).toBe('/Users/albert/proj');
      expect(tildeifyPath('/Users/al-work/proj')).toBe('/Users/al-work/proj');
      expect(tildeifyPath('/Users/al2/proj')).toBe('/Users/al2/proj');
    });

    it('should not treat backslashes as path separators on POSIX', () => {
      expect(tildeifyPath('/Users/al\\bert')).toBe('/Users/al\\bert');
    });

    it('should handle a trailing slash in GEMINI_CLI_HOME', () => {
      vi.stubEnv('GEMINI_CLI_HOME', '/Users/al/');
      expect(tildeifyPath('/Users/al')).toBe('~');
      expect(tildeifyPath('/Users/al/proj')).toBe('~/proj');
      expect(tildeifyPath('/Users/albert/proj')).toBe('/Users/albert/proj');
    });

    it('should not tildeify paths when home directory is filesystem root /', () => {
      vi.stubEnv('GEMINI_CLI_HOME', '/');
      expect(tildeifyPath('/usr/local/bin')).toBe('/usr/local/bin');
      expect(tildeifyPath('/')).toBe('/');
    });

    it('should remain case-sensitive on Linux', () => {
      vi.stubEnv('GEMINI_CLI_HOME', '/Users/Al');
      expect(tildeifyPath('/users/al/proj')).toBe('/users/al/proj');
    });

    it('should leave unrelated, relative, and empty paths unchanged', () => {
      expect(tildeifyPath('/var/log/syslog')).toBe('/var/log/syslog');
      expect(tildeifyPath('relative/path')).toBe('relative/path');
      expect(tildeifyPath('')).toBe('');
    });
  });

  describe('on Darwin', () => {
    beforeEach(() => {
      mockPlatform('darwin');
      vi.stubEnv('GEMINI_CLI_HOME', '/Users/Al');
    });

    it('should match the macOS home prefix case-insensitively', () => {
      expect(tildeifyPath('/users/al')).toBe('~');
      expect(tildeifyPath('/users/al/Proj')).toBe('~/Proj');
    });

    it('should leave sibling directories sharing a case-insensitive prefix unchanged', () => {
      expect(tildeifyPath('/users/albert')).toBe('/users/albert');
      expect(tildeifyPath('/users/albert/Proj')).toBe('/users/albert/Proj');
    });
  });

  describe('on Windows', () => {
    beforeEach(() => {
      mockPlatform('win32');
      vi.stubEnv('GEMINI_CLI_HOME', 'C:\\Users\\Al');
    });

    it('should replace the exact home directory with ~', () => {
      expect(tildeifyPath('C:\\Users\\Al')).toBe('~');
    });

    it('should replace descendant paths using backslashes', () => {
      expect(tildeifyPath('C:\\Users\\Al\\proj')).toBe('~\\proj');
      expect(tildeifyPath('C:\\Users\\Al\\Documents\\app')).toBe(
        '~\\Documents\\app',
      );
    });

    it('should replace descendant paths using forward slashes', () => {
      expect(tildeifyPath('C:/Users/Al/proj')).toBe('~/proj');
    });

    it('should match the Windows home prefix case-insensitively', () => {
      expect(tildeifyPath('c:\\users\\al\\proj')).toBe('~\\proj');
      expect(tildeifyPath('c:/USERS/al')).toBe('~');
    });

    it('should leave sibling directories sharing the home prefix unchanged', () => {
      expect(tildeifyPath('C:\\Users\\Albert')).toBe('C:\\Users\\Albert');
      expect(tildeifyPath('C:\\Users\\Albert\\proj')).toBe(
        'C:\\Users\\Albert\\proj',
      );
      expect(tildeifyPath('C:/Users/Albert/proj')).toBe('C:/Users/Albert/proj');
      expect(tildeifyPath('C:\\Users\\Al-work\\proj')).toBe(
        'C:\\Users\\Al-work\\proj',
      );
    });

    it('should handle trailing separators in GEMINI_CLI_HOME', () => {
      vi.stubEnv('GEMINI_CLI_HOME', 'C:\\Users\\Al\\');
      expect(tildeifyPath('C:\\Users\\Al')).toBe('~');
      expect(tildeifyPath('C:\\Users\\Al\\proj')).toBe('~\\proj');
      expect(tildeifyPath('C:\\Users\\Albert\\proj')).toBe(
        'C:\\Users\\Albert\\proj',
      );
    });

    it('should not tildeify paths when home directory is a Windows drive root', () => {
      vi.stubEnv('GEMINI_CLI_HOME', 'C:\\');
      expect(tildeifyPath('C:\\Windows\\System32')).toBe(
        'C:\\Windows\\System32',
      );
      expect(tildeifyPath('C:\\')).toBe('C:\\');
    });

    it('should handle UNC home paths without matching sibling UNC directories', () => {
      vi.stubEnv('GEMINI_CLI_HOME', '\\\\server\\share\\Al');
      expect(tildeifyPath('\\\\server\\share\\Al\\proj')).toBe('~\\proj');
      expect(tildeifyPath('\\\\server\\share\\Albert\\proj')).toBe(
        '\\\\server\\share\\Albert\\proj',
      );
    });
  });
});

describe('shortenPath', () => {
  describe.skipIf(process.platform === 'win32')('on POSIX', () => {
    it('should not shorten a path that is shorter than maxLen', () => {
      const p = '/path/to/file.txt';
      expect(shortenPath(p, 40)).toBe(p);
    });

    it('should not shorten a path that is equal to maxLen', () => {
      const p = '/path/to/file.txt';
      expect(shortenPath(p, p.length)).toBe(p);
    });

    it('should shorten a long path, keeping start and end from a short limit', () => {
      const p = '/path/to/a/very/long/directory/name/file.txt';
      expect(shortenPath(p, 25)).toBe('/path/.../name/file.txt');
    });

    it('should shorten a long path, keeping more from the end from a longer limit', () => {
      const p = '/path/to/a/very/long/directory/name/file.txt';
      expect(shortenPath(p, 35)).toBe('/path/.../directory/name/file.txt');
    });

    it('should handle deep paths where few segments from the end fit', () => {
      const p = '/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/u/v/w/x/y/z/file.txt';
      expect(shortenPath(p, 20)).toBe('/a/.../y/z/file.txt');
    });

    it('should handle deep paths where many segments from the end fit', () => {
      const p = '/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/u/v/w/x/y/z/file.txt';
      expect(shortenPath(p, 45)).toBe(
        '/a/.../l/m/n/o/p/q/r/s/t/u/v/w/x/y/z/file.txt',
      );
    });

    it('should handle a long filename in the root when it needs shortening', () => {
      const p = '/a-very-long-filename-that-needs-to-be-shortened.txt';
      expect(shortenPath(p, 40)).toBe(
        '/a-very-long-filen...o-be-shortened.txt',
      );
    });

    it('should handle root path', () => {
      const p = '/';
      expect(shortenPath(p, 10)).toBe('/');
    });

    it('should handle a path with one long segment after root', () => {
      const p = '/a-very-long-directory-name';
      expect(shortenPath(p, 20)).toBe('/a-very-...ory-name');
    });

    it('should handle a path with just a long filename (no root)', () => {
      const p = 'a-very-long-filename-that-needs-to-be-shortened.txt';
      expect(shortenPath(p, 40)).toBe(
        'a-very-long-filena...o-be-shortened.txt',
      );
    });

    it('should fallback to truncating earlier segments while keeping the last intact', () => {
      const p = '/abcdef/fghij.txt';
      const result = shortenPath(p, 10);
      expect(result).toBe('/fghij.txt');
      expect(result.length).toBeLessThanOrEqual(10);
    });

    it('should fallback by truncating start and middle segments when needed', () => {
      const p = '/averylongcomponentname/another/short.txt';
      const result = shortenPath(p, 25);
      expect(result).toBe('/averylo.../.../short.txt');
      expect(result.length).toBeLessThanOrEqual(25);
    });

    it('should show only the last segment when maxLen is tiny', () => {
      const p = '/foo/bar/baz.txt';
      const result = shortenPath(p, 8);
      expect(result).toBe('/baz.txt');
      expect(result.length).toBeLessThanOrEqual(8);
    });

    it('should fall back to simple truncation when the last segment exceeds maxLen', () => {
      const longFile = 'x'.repeat(60) + '.txt';
      const p = `/really/long/${longFile}`;
      const result = shortenPath(p, 50);
      expect(result).toBe('/really/long/xxxxxxxxxx...xxxxxxxxxxxxxxxxxxx.txt');
      expect(result.length).toBeLessThanOrEqual(50);
    });

    it('should handle relative paths without a root', () => {
      const p = 'foo/bar/baz/qux.txt';
      const result = shortenPath(p, 18);
      expect(result).toBe('foo/.../qux.txt');
      expect(result.length).toBeLessThanOrEqual(18);
    });

    it('should ignore empty segments created by repeated separators', () => {
      const p = '/foo//bar///baz/verylongname.txt';
      const result = shortenPath(p, 20);
      expect(result).toBe('.../verylongname.txt');
      expect(result.length).toBeLessThanOrEqual(20);
    });
  });

  describe.skipIf(process.platform !== 'win32')('on Windows', () => {
    it('should not shorten a path that is shorter than maxLen', () => {
      const p = 'C\\Users\\Test\\file.txt';
      expect(shortenPath(p, 40)).toBe(p);
    });

    it('should not shorten a path that is equal to maxLen', () => {
      const p = 'C\\path\\to\\file.txt';
      expect(shortenPath(p, p.length)).toBe(p);
    });

    it('should shorten a long path, keeping start and end from a short limit', () => {
      const p = 'C\\path\\to\\a\\very\\long\\directory\\name\\file.txt';
      expect(shortenPath(p, 30)).toBe('C\\...\\directory\\name\\file.txt');
    });

    it('should shorten a long path, keeping more from the end from a longer limit', () => {
      const p = 'C\\path\\to\\a\\very\\long\\directory\\name\\file.txt';
      expect(shortenPath(p, 42)).toBe(
        'C\\...\\a\\very\\long\\directory\\name\\file.txt',
      );
    });

    it('should handle deep paths where few segments from the end fit', () => {
      const p =
        'C\\a\\b\\c\\d\\e\\f\\g\\h\\i\\j\\k\\l\\m\\n\\o\\p\\q\\r\\s\\t\\u\\v\\w\\x\\y\\z\\file.txt';
      expect(shortenPath(p, 22)).toBe('C\\...\\w\\x\\y\\z\\file.txt');
    });

    it('should handle deep paths where many segments from the end fit', () => {
      const p =
        'C\\a\\b\\c\\d\\e\\f\\g\\h\\i\\j\\k\\l\\m\\n\\o\\p\\q\\r\\s\\t\\u\\v\\w\\x\\y\\z\\file.txt';
      expect(shortenPath(p, 47)).toBe(
        'C\\...\\k\\l\\m\\n\\o\\p\\q\\r\\s\\t\\u\\v\\w\\x\\y\\z\\file.txt',
      );
    });

    it('should handle a long filename in the root when it needs shortening', () => {
      const p = 'C\\a-very-long-filename-that-needs-to-be-shortened.txt';
      expect(shortenPath(p, 40)).toBe(
        'C\\a-very-long-file...o-be-shortened.txt',
      );
    });

    it('should handle root path', () => {
      const p = 'C\\';
      expect(shortenPath(p, 10)).toBe('C\\');
    });

    it('should handle a path with one long segment after root', () => {
      const p = 'C\\a-very-long-directory-name';
      expect(shortenPath(p, 22)).toBe('C\\a-very-...tory-name');
    });

    it('should handle a path with just a long filename (no root)', () => {
      const p = 'a-very-long-filename-that-needs-to-be-shortened.txt';
      expect(shortenPath(p, 40)).toBe(
        'a-very-long-filena...o-be-shortened.txt',
      );
    });

    it('should fallback to truncating earlier segments while keeping the last intact', () => {
      const p = 'C\\abcdef\\fghij.txt';
      const result = shortenPath(p, 15);
      expect(result).toBe('C\\...\\fghij.txt');
      expect(result.length).toBeLessThanOrEqual(15);
    });

    it('should fallback by truncating start and middle segments when needed', () => {
      const p = 'C\\averylongcomponentname\\another\\short.txt';
      const result = shortenPath(p, 30);
      expect(result).toBe('C\\...\\another\\short.txt');
      expect(result.length).toBeLessThanOrEqual(30);
    });

    it('should show only the last segment for tiny maxLen values', () => {
      const p = 'C\\foo\\bar\\baz.txt';
      const result = shortenPath(p, 12);
      expect(result).toBe('...\\baz.txt');
      expect(result.length).toBeLessThanOrEqual(12);
    });

    it('should keep the drive prefix when space allows', () => {
      const p = 'C\\foo\\bar\\baz.txt';
      const result = shortenPath(p, 14);
      expect(result).toBe('C\\...\\baz.txt');
      expect(result.length).toBeLessThanOrEqual(14);
    });

    it('should fall back when the last segment exceeds maxLen on Windows', () => {
      const longFile = 'x'.repeat(60) + '.txt';
      const p = `C\\really\\long\\${longFile}`;
      const result = shortenPath(p, 40);
      expect(result).toBe('C\\really\\long\\xxxx...xxxxxxxxxxxxxx.txt');
      expect(result.length).toBeLessThanOrEqual(40);
    });

    it('should handle UNC paths with limited space', () => {
      const p = '\\server\\share\\deep\\path\\file.txt';
      const result = shortenPath(p, 25);
      expect(result).toBe('\\server\\...\\path\\file.txt');
      expect(result.length).toBeLessThanOrEqual(25);
    });

    it('should collapse UNC paths further when maxLen shrinks', () => {
      const p = '\\server\\share\\deep\\path\\file.txt';
      const result = shortenPath(p, 18);
      expect(result).toBe('\\s...\\...\\file.txt');
      expect(result.length).toBeLessThanOrEqual(18);
    });
  });
});

describe('resolveToRealPath', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    {
      description:
        'should return path as-is if no special characters or protocol',
      input: path.resolve('simple', 'path'),
      expected: path.resolve('simple', 'path'),
    },
    {
      description: 'should remove file:// protocol',
      input: pathToFileURL(path.resolve('path', 'to', 'file')).toString(),
      expected: path.resolve('path', 'to', 'file'),
    },
    {
      description: 'should decode URI components',
      input: path.resolve('path', 'to', 'some folder').replace(/ /g, '%20'),
      expected: path.resolve('path', 'to', 'some folder'),
    },
    {
      description: 'should handle both file protocol and encoding',
      input: pathToFileURL(path.resolve('path', 'to', 'My Project')).toString(),
      expected: path.resolve('path', 'to', 'My Project'),
    },
  ])('$description', ({ input, expected }) => {
    expect(resolveToRealPath(input)).toBe(expected);
  });

  it('should return decoded path even if fs.realpathSync fails with ENOENT', () => {
    vi.spyOn(fs, 'realpathSync').mockImplementationOnce(() => {
      const err = new Error('File not found') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    });

    const p = path.resolve('path', 'to', 'New Project');
    const input = pathToFileURL(p).toString();
    const expected = p;

    expect(resolveToRealPath(input)).toBe(expected);
  });

  it('should return decoded path even if fs.realpathSync fails with EISDIR', () => {
    vi.spyOn(fs, 'realpathSync').mockImplementationOnce(() => {
      const err = new Error(
        'Illegal operation on a directory',
      ) as NodeJS.ErrnoException;
      err.code = 'EISDIR';
      throw err;
    });

    const p = path.resolve('path', 'to', 'New Project');
    const input = pathToFileURL(p).toString();
    const expected = p;

    expect(resolveToRealPath(input)).toBe(expected);
  });

  it('should recursively resolve symlinks for non-existent child paths', () => {
    const parentPath = path.resolve('/some/parent/path');
    const resolvedParentPath = path.resolve('/resolved/parent/path');
    const childPath = path.resolve(parentPath, 'child', 'file.txt');
    const expectedPath = path.resolve(resolvedParentPath, 'child', 'file.txt');

    vi.spyOn(fs, 'realpathSync').mockImplementation((p) => {
      const pStr = p.toString();
      if (pStr === parentPath) {
        return resolvedParentPath;
      }
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    });

    expect(resolveToRealPath(childPath)).toBe(expectedPath);
  });

  it('should prevent infinite recursion on malicious symlink structures', () => {
    const maliciousPath = path.resolve('malicious', 'symlink');

    vi.spyOn(fs, 'realpathSync').mockImplementation(() => {
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    });

    vi.spyOn(fs, 'lstatSync').mockImplementation(
      () => ({ isSymbolicLink: () => true }) as fs.Stats,
    );

    vi.spyOn(fs, 'readlinkSync').mockImplementation(() =>
      ['..', 'malicious', 'symlink'].join(path.sep),
    );

    expect(() => resolveToRealPath(maliciousPath)).toThrow(
      /Infinite recursion detected/,
    );
  });

  describe('on Windows realpathSync.native prefixes', () => {
    beforeEach(() => {
      mockPlatform('win32');
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should strip long path prefix \\\\?\\', () => {
      vi.spyOn(fs.realpathSync, 'native').mockReturnValueOnce(
        '\\\\?\\C:\\foo\\bar',
      );
      expect(resolveToRealPath('C:\\foo\\bar')).toBe('C:\\foo\\bar');
    });

    it('should strip UNC long path prefix \\\\?\\UNC\\ and keep UNC slash structure', () => {
      vi.spyOn(fs.realpathSync, 'native').mockReturnValueOnce(
        '\\\\?\\UNC\\server\\share\\foo',
      );
      expect(resolveToRealPath('\\\\server\\share\\foo')).toBe(
        '\\\\server\\share\\foo',
      );
    });

    it('should strip lowercase UNC long path prefix \\\\?\\unc\\ case-insensitively', () => {
      vi.spyOn(fs.realpathSync, 'native').mockReturnValueOnce(
        '\\\\?\\unc\\server\\share\\foo',
      );
      expect(resolveToRealPath('\\\\server\\share\\foo')).toBe(
        '\\\\server\\share\\foo',
      );
    });
  });
});

describe('stripExtendedLengthPrefix', () => {
  it('strips \\\\?\\ prefix', () => {
    expect(stripExtendedLengthPrefix('\\\\?\\C:\\foo\\bar')).toBe(
      'C:\\foo\\bar',
    );
  });

  it('strips \\\\?\\UNC\\ prefix and replaces with \\\\', () => {
    expect(
      stripExtendedLengthPrefix('\\\\?\\UNC\\server\\share\\foo\\bar'),
    ).toBe('\\\\server\\share\\foo\\bar');
  });

  it('preserves normal paths without extended prefixes', () => {
    expect(stripExtendedLengthPrefix('C:\\foo\\bar')).toBe('C:\\foo\\bar');
    expect(stripExtendedLengthPrefix('/foo/bar')).toBe('/foo/bar');
    expect(stripExtendedLengthPrefix('\\\\server\\share\\file')).toBe(
      '\\\\server\\share\\file',
    );
  });
});

describe('makeRelative', () => {
  describe.skipIf(process.platform === 'win32')('on POSIX', () => {
    it('should return relative path if targetPath is already relative', () => {
      expect(makeRelative('foo/bar', '/root')).toBe('foo/bar');
    });

    it('should return relative path from root to target', () => {
      const root = '/Users/test/project';
      const target = '/Users/test/project/src/file.ts';
      expect(makeRelative(target, root)).toBe('src/file.ts');
    });

    it('should return "." if target and root are the same', () => {
      const root = '/Users/test/project';
      expect(makeRelative(root, root)).toBe('.');
    });

    it('should handle parent directories with ..', () => {
      const root = '/Users/test/project/src';
      const target = '/Users/test/project/docs/readme.md';
      expect(makeRelative(target, root)).toBe('../docs/readme.md');
    });
  });

  describe.skipIf(process.platform !== 'win32')('on Windows', () => {
    it('should return relative path if targetPath is already relative', () => {
      expect(makeRelative('foo/bar', 'C:\\root')).toBe('foo/bar');
    });

    it('should return relative path from root to target', () => {
      const root = 'C:\\Users\\test\\project';
      const target = 'C:\\Users\\test\\project\\src\\file.ts';
      expect(makeRelative(target, root)).toBe('src\\file.ts');
    });

    it('should return "." if target and root are the same', () => {
      const root = 'C:\\Users\\test\\project';
      expect(makeRelative(root, root)).toBe('.');
    });

    it('should handle parent directories with ..', () => {
      const root = 'C:\\Users\\test\\project\\src';
      const target = 'C:\\Users\\test\\project\\docs\\readme.md';
      expect(makeRelative(target, root)).toBe('..\\docs\\readme.md');
    });
  });
});

describe('toAbsolutePath', () => {
  it('should resolve a relative path to an absolute path', () => {
    const result = toAbsolutePath('some/relative/path');
    expect(result).toMatch(/^\/|^[A-Za-z]:\//);
  });

  it('should convert all backslashes to forward slashes', () => {
    const result = toAbsolutePath(path.resolve('some', 'path'));
    expect(result).not.toContain('\\');
  });

  describe.skipIf(process.platform !== 'darwin')(
    'on Darwin (case-preserving)',
    () => {
      beforeEach(() => mockPlatform('darwin'));
      afterEach(() => vi.unstubAllGlobals());

      it('should preserve the original casing of every segment', () => {
        const result = toAbsolutePath('/Users/Sandy/Memory/MEMORY.md');
        expect(result).toBe('/Users/Sandy/Memory/MEMORY.md');
      });
    },
  );

  describe.skipIf(
    process.platform === 'win32' || process.platform === 'darwin',
  )('on Linux', () => {
    it('should preserve case', () => {
      const result = toAbsolutePath('/usr/Local/Bin');
      expect(result).toBe('/usr/Local/Bin');
    });
  });

  describe.skipIf(process.platform === 'win32')('on POSIX', () => {
    it('should preserve literal backslashes in filenames', () => {
      expect(toAbsolutePath('/home/user/Projects\\sibling')).toBe(
        '/home/user/Projects\\sibling',
      );
    });
  });
});

describe('normalizePath', () => {
  it('should resolve a relative path to an absolute path', () => {
    const result = normalizePath('some/relative/path');
    expect(result).toMatch(/^\/|^[a-z]:\//);
  });

  it('should convert all backslashes to forward slashes', () => {
    const result = normalizePath(path.resolve('some', 'path'));
    expect(result).not.toContain('\\');
  });

  describe.skipIf(process.platform === 'win32')('on POSIX', () => {
    it('should preserve literal backslashes so sibling directories do not match as subpaths', () => {
      const parent = normalizePath('/home/user/Projects');
      const siblingWithBackslash = normalizePath('/home/user/Projects\\other');
      expect(siblingWithBackslash).toContain('\\');
      expect(isSubpath(parent, siblingWithBackslash)).toBe(false);
    });

    it('should preserve trailing backslashes in toPathKey', () => {
      expect(toPathKey('/tmp/dir\\')).not.toBe(toPathKey('/tmp/dir'));
    });
  });

  describe.skipIf(process.platform !== 'win32')('on Windows', () => {
    it('should lowercase the entire path', () => {
      const result = normalizePath('C:\\Users\\TEST');
      expect(result).toBe(result.toLowerCase());
    });

    it('should normalize drive letters to lowercase', () => {
      const result = normalizePath('C:\\');
      expect(result).toMatch(/^c:\//);
    });

    it('should handle mixed separators', () => {
      const result = normalizePath('C:/Users\\Test/file.txt');
      expect(result).not.toContain('\\');
      expect(result).toMatch(/^c:\/users\/test\/file\.txt$/);
    });
  });

  describe.skipIf(process.platform !== 'darwin')('on Darwin', () => {
    beforeEach(() => mockPlatform('darwin'));
    afterEach(() => vi.unstubAllGlobals());

    it('should lowercase the entire path', () => {
      const result = normalizePath('/Users/TEST');
      expect(result).toBe('/users/test');
    });
  });

  describe.skipIf(
    process.platform === 'win32' || process.platform === 'darwin',
  )('on Linux', () => {
    it('should preserve case', () => {
      const result = normalizePath('/usr/Local/Bin');
      expect(result).toContain('Local');
      expect(result).toContain('Bin');
    });

    it('should use forward slashes', () => {
      const result = normalizePath('/usr/local/bin');
      expect(result).toBe('/usr/local/bin');
    });
  });

  describe('deduplicateAbsolutePaths', () => {
    it('should return an empty array if no paths are provided', () => {
      expect(deduplicateAbsolutePaths(undefined)).toEqual([]);
      expect(deduplicateAbsolutePaths(null)).toEqual([]);
      expect(deduplicateAbsolutePaths([])).toEqual([]);
    });

    it('should deduplicate paths using their normalized identity', () => {
      const paths = ['/workspace/foo', '/workspace/foo/'];
      expect(deduplicateAbsolutePaths(paths)).toEqual(['/workspace/foo']);
    });

    it('should handle case-insensitivity on Windows and macOS', () => {
      mockPlatform('win32');
      const paths = ['/workspace/foo', '/Workspace/Foo'];
      expect(deduplicateAbsolutePaths(paths)).toEqual(['/workspace/foo']);

      mockPlatform('darwin');
      const macPaths = ['/tmp/foo', '/Tmp/Foo'];
      expect(deduplicateAbsolutePaths(macPaths)).toEqual(['/tmp/foo']);

      mockPlatform('linux');
      const linuxPaths = ['/tmp/foo', '/tmp/FOO'];
      expect(deduplicateAbsolutePaths(linuxPaths)).toEqual([
        '/tmp/foo',
        '/tmp/FOO',
      ]);
    });

    it('should throw an error if a path is not absolute', () => {
      const paths = ['relative/path'];
      expect(() => deduplicateAbsolutePaths(paths)).toThrow(
        'Path must be absolute: relative/path',
      );
    });
  });

  describe('toPathKey', () => {
    it('should normalize paths and strip trailing slashes', () => {
      expect(toPathKey('/foo/bar//baz/')).toBe(path.normalize('/foo/bar/baz'));
    });

    it('should convert paths to lowercase on Windows and macOS', () => {
      mockPlatform('win32');
      expect(toPathKey('/Workspace/Foo')).toBe(
        path.normalize('/workspace/foo'),
      );
      // Ensure drive roots are preserved
      expect(toPathKey('C:\\')).toBe('c:\\');

      mockPlatform('darwin');
      expect(toPathKey('/Tmp/Foo')).toBe(path.normalize('/tmp/foo'));

      mockPlatform('linux');
      expect(toPathKey('/Tmp/Foo')).toBe(path.normalize('/Tmp/Foo'));
    });
  });

  describe('isTrustedSystemPath', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it('should reject paths in the current working directory', () => {
      const cwd = process.cwd();
      expect(isTrustedSystemPath(path.join(cwd, 'bin/rg'))).toBe(false);
      expect(isTrustedSystemPath(cwd)).toBe(false);
    });

    it('should not reject paths if the current working directory is the root directory', () => {
      mockPlatform('linux');
      const originalCwd = process.cwd;
      process.cwd = vi.fn().mockReturnValue('/');
      expect(isTrustedSystemPath('/usr/bin/rg')).toBe(true);
      process.cwd = originalCwd;
    });

    it('should not reject paths if the current working directory is a Windows root directory', () => {
      mockPlatform('win32');
      vi.stubEnv('SystemRoot', 'C:\\Windows');
      const originalCwd = process.cwd;
      process.cwd = vi.fn().mockReturnValue('C:\\');
      expect(isTrustedSystemPath('C:\\Windows\\System32\\rg.exe')).toBe(true);
      process.cwd = originalCwd;
      vi.unstubAllEnvs();
    });

    it('should allow trusted paths on Windows', () => {
      mockPlatform('win32');
      vi.stubEnv('SystemRoot', 'C:\\Windows');
      vi.stubEnv('ProgramFiles', 'C:\\Program Files');
      vi.stubEnv('ProgramFiles(x86)', 'C:\\Program Files (x86)');

      expect(isTrustedSystemPath('C:\\Windows\\System32\\rg.exe')).toBe(true);
      expect(isTrustedSystemPath('C:\\Program Files\\ripgrep\\rg.exe')).toBe(
        true,
      );
      expect(
        isTrustedSystemPath('C:\\Program Files (x86)\\ripgrep\\rg.exe'),
      ).toBe(true);

      // Case insensitive
      expect(isTrustedSystemPath('c:\\windows\\system32\\rg.exe')).toBe(true);

      // Untrusted paths
      expect(isTrustedSystemPath('D:\\Downloads\\rg.exe')).toBe(false);
      expect(isTrustedSystemPath('C:\\Users\\User\\rg.exe')).toBe(false);
    });

    it('should allow trusted paths on macOS and Linux', () => {
      mockPlatform('darwin');

      expect(isTrustedSystemPath('/usr/bin/rg')).toBe(true);
      expect(isTrustedSystemPath('/bin/rg')).toBe(true);
      expect(isTrustedSystemPath('/usr/local/bin/rg')).toBe(true);
      expect(isTrustedSystemPath('/opt/homebrew/bin/rg')).toBe(true);
      expect(
        isTrustedSystemPath('/opt/homebrew/Cellar/ripgrep/13.0.0/bin/rg'),
      ).toBe(true);
      expect(
        isTrustedSystemPath('/usr/local/Cellar/ripgrep/13.0.0/bin/rg'),
      ).toBe(true);
      expect(isTrustedSystemPath('/usr/sbin/rg')).toBe(true);
      expect(isTrustedSystemPath('/sbin/rg')).toBe(true);

      // Untrusted paths
      expect(isTrustedSystemPath('/home/user/bin/rg')).toBe(false);
      expect(isTrustedSystemPath('/tmp/rg')).toBe(false);
      expect(isTrustedSystemPath('/Library/rg')).toBe(false);
    });

    it('should allow trusted paths on Android (Termux)', () => {
      mockPlatform('android');
      vi.stubEnv('PREFIX', '/data/data/com.termux/files/usr');

      expect(
        isTrustedSystemPath('/data/data/com.termux/files/usr/bin/rg'),
      ).toBe(true);
      expect(isTrustedSystemPath('/system/bin/rg')).toBe(true);
      expect(isTrustedSystemPath('/system/xbin/rg')).toBe(true);

      // Custom PREFIX (e.g. multi-user / work profile)
      vi.stubEnv('PREFIX', '/data/user/10/com.termux/files/usr');
      expect(
        isTrustedSystemPath('/data/user/10/com.termux/files/usr/bin/rg'),
      ).toBe(true);

      // Untrusted paths on Android
      expect(isTrustedSystemPath('/sdcard/Download/rg')).toBe(false);
      expect(isTrustedSystemPath('/data/local/tmp/rg')).toBe(false);
      expect(
        isTrustedSystemPath('/data/data/com.termux/files/home/bin/rg'),
      ).toBe(false);
    });

    it('should allow default Termux paths on Android when PREFIX is not set', () => {
      mockPlatform('android');
      vi.stubEnv('PREFIX', '');

      expect(
        isTrustedSystemPath('/data/data/com.termux/files/usr/bin/rg'),
      ).toBe(true);
    });

    it('should ignore untrusted or malicious PREFIX values on Android', () => {
      mockPlatform('android');

      // Relative path / traversal attempt
      vi.stubEnv('PREFIX', '../../tmp');
      expect(isTrustedSystemPath('/tmp/bin/rg')).toBe(false);
      expect(isTrustedSystemPath('../../tmp/bin/rg')).toBe(false);

      // Path traversal attempt via absolute path
      vi.stubEnv('PREFIX', '/data/data/com.termux/../../tmp');
      expect(isTrustedSystemPath('/tmp/bin/rg')).toBe(false);

      // User-writable or arbitrary directory
      vi.stubEnv('PREFIX', '/sdcard/Download');
      expect(isTrustedSystemPath('/sdcard/Download/bin/rg')).toBe(false);

      vi.stubEnv('PREFIX', '/tmp');
      expect(isTrustedSystemPath('/tmp/bin/rg')).toBe(false);

      // Malicious package name prefixing com.termux
      vi.stubEnv('PREFIX', '/data/data/com.termux.malicious/files/usr');
      expect(
        isTrustedSystemPath('/data/data/com.termux.malicious/files/usr/bin/rg'),
      ).toBe(false);

      // Termux path outside /files/usr (e.g. home directory)
      vi.stubEnv('PREFIX', '/data/data/com.termux/files/home');
      expect(
        isTrustedSystemPath('/data/data/com.termux/files/home/bin/rg'),
      ).toBe(false);

      // Falls back to safe default
      expect(
        isTrustedSystemPath('/data/data/com.termux/files/usr/bin/rg'),
      ).toBe(true);
    });

    it('should allow 1P internal hermetic execution paths', () => {
      mockPlatform('linux');

      expect(isTrustedSystemPath('/google/bin/rg')).toBe(true);
      expect(
        isTrustedSystemPath(
          '/google/src/cloud/user/workspace/bazel-out/k8-fastbuild/bin/rg',
        ),
      ).toBe(true);
      expect(
        isTrustedSystemPath(
          '/google/src/cloud/user/workspace/blaze-out/k8-opt/bin/rg',
        ),
      ).toBe(true);
    });

    describe('in secure hermetic environments', () => {
      const originalCwd = process.cwd;
      const cwd = '/sandbox';

      beforeEach(() => {
        mockPlatform('linux');
        process.cwd = vi.fn().mockReturnValue(cwd);
      });

      afterEach(() => {
        process.cwd = originalCwd;
        vi.unstubAllEnvs();
      });

      it('should reject paths in the CWD by default', () => {
        expect(isTrustedSystemPath(path.join(cwd, 'bin/rg'))).toBe(false);
      });

      it.each([
        ['TEST_SRCDIR', '/mock/runfiles'],
        ['BAZEL_TEST', '1'],
        ['TEST_WORKSPACE', 'my_workspace'],
        ['RUNFILES_DIR', '/mock/runfiles'],
      ])('should bypass CWD rejection when %s is set', (envVar, value) => {
        vi.stubEnv(envVar, value);
        expect(isTrustedSystemPath(path.join(cwd, 'bin/rg'))).toBe(true);
      });
    });
  });

  describe('resolveDefensiveToolPath', () => {
    it('should sanitize paths by stripping null bytes', () => {
      const targetDir = '/workspace';
      const filePathWithNull = 'src/index.ts\0.exe';
      const result = resolveDefensiveToolPath(filePathWithNull, targetDir);
      expect(result).toBe('src/index.ts.exe');
    });

    it('should sanitize @ prefixed paths by stripping null bytes', () => {
      const targetDir = '/workspace';
      const filePathWithNull = '@/components/Button.tsx\0';
      const result = resolveDefensiveToolPath(filePathWithNull, targetDir);
      expect(result).toBe('components/Button.tsx');
    });
  });

  describe('hasBlockedPathSegment', () => {
    it('should identify standard blocked segments', () => {
      expect(hasBlockedPathSegment('src/.git/config')).toBe(true);
      expect(hasBlockedPathSegment('.env')).toBe(true);
      expect(hasBlockedPathSegment('node_modules/lodash')).toBe(true);
      expect(hasBlockedPathSegment('safe/path/here')).toBe(false);
    });

    it('should block .env variants while allowing safe templates', () => {
      expect(hasBlockedPathSegment('.env.local')).toBe(true);
      expect(hasBlockedPathSegment('.env.production')).toBe(true);
      expect(hasBlockedPathSegment('config/.env.stage')).toBe(true);
      expect(hasBlockedPathSegment('.env.development.local')).toBe(true);
      expect(hasBlockedPathSegment('.env.example')).toBe(false);
      expect(hasBlockedPathSegment('.env.sample')).toBe(false);
      expect(hasBlockedPathSegment('.env.template')).toBe(false);
      expect(hasBlockedPathSegment('.env.dist')).toBe(false);
      expect(hasBlockedPathSegment('docs/.env.example')).toBe(false);
    });

    it('should identify NTFS 8.3 short name (SFN) blocked segments', () => {
      expect(hasBlockedPathSegment('git~1/config')).toBe(true);
      expect(hasBlockedPathSegment('gi1a2b~1/config')).toBe(true);
      expect(hasBlockedPathSegment('env~1')).toBe(true);
      expect(hasBlockedPathSegment('ENV~1.LOC')).toBe(true);
      expect(hasBlockedPathSegment('env~1.loc')).toBe(true);
      expect(hasBlockedPathSegment('en1a2b~1.pro')).toBe(true);
      expect(hasBlockedPathSegment('node_m~1/lodash')).toBe(true);
    });

    it('should block standard and SFN patterns for gha-creds-*.json', () => {
      expect(hasBlockedPathSegment('gha-creds-1234.json')).toBe(true);
      expect(hasBlockedPathSegment('gha-cr~1.json')).toBe(true);
      expect(hasBlockedPathSegment('gh1a2b~1.json')).toBe(true);
      expect(hasBlockedPathSegment('gha-cr~1.jso')).toBe(true);
      expect(hasBlockedPathSegment('gh1a2b~1.jso')).toBe(true);
    });
  });

  describe('getIdeConnectionDir', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('should return a per-UID single-level directory under tmpdir when process.getuid is available', () => {
      vi.stubGlobal(
        'process',
        Object.create(process, {
          getuid: { value: () => 6001 },
        }),
      );
      expect(getIdeConnectionDir('/tmp')).toBe(
        path.join('/tmp', 'gemini-ide-6001'),
      );
    });

    it('should handle root UID 0 without falling back to shared directory', () => {
      vi.stubGlobal(
        'process',
        Object.create(process, {
          getuid: { value: () => 0 },
        }),
      );
      expect(getIdeConnectionDir('/tmp')).toBe(
        path.join('/tmp', 'gemini-ide-0'),
      );
    });

    it('should fall back to gemini/ide under tmpdir when process.getuid is undefined (Windows)', () => {
      vi.stubGlobal(
        'process',
        Object.create(process, {
          getuid: { value: undefined },
        }),
      );
      expect(getIdeConnectionDir('C:\\Temp')).toBe(
        path.join('C:\\Temp', 'gemini', 'ide'),
      );
    });
  });
});
