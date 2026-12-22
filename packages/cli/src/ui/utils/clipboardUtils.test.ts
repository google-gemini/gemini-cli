/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import { existsSync, statSync, type Stats } from 'node:fs';
import { execFile, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';

// Mock dependencies BEFORE imports
vi.mock('node:fs/promises');
vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
  statSync: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: vi.fn(),
  };
});
vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    spawnAsync: vi.fn(),
    debugLogger: {
      debug: vi.fn(),
      warn: vi.fn(),
    },
    Storage: class {
      getProjectTempDir = vi.fn(() => '/tmp/global');
      initialize = vi.fn(() => Promise.resolve(undefined));
    },
  };
});

import {
  cleanupOldClipboardImages,
  clipboardHasImage,
  saveClipboardImage,
  splitDragAndDropPaths,
  parsePastedPaths,
} from './clipboardUtils.js';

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

describe('clipboardUtils', () => {
  const MOCK_FILE_STATS = {
    isFile: () => true,
    size: 100,
    mtimeMs: Date.now(),
  } as unknown as Stats;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('XDG_SESSION_TYPE', '');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('DISPLAY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mockClipboardOutput(output: string | Buffer | Error) {
    vi.mocked(execFile).mockImplementationOnce(
      (_tool, _args, _options, callback) => {
        if (output instanceof Error) {
          callback?.(output, Buffer.alloc(0), Buffer.alloc(0));
        } else {
          callback?.(null, Buffer.from(output), Buffer.alloc(0));
        }
        return {} as ChildProcess;
      },
    );
  }

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64',
  );
  // 1x1, bottom-up, 24-bit BMP with a single red pixel and one padding byte.
  const bmp = Buffer.alloc(58);
  bmp.write('BM');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1, 18);
  bmp.writeInt32LE(1, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp[56] = 255;

  describe('clipboardHasImage (Linux)', () => {
    beforeEach(() => mockPlatform('linux'));

    it.each([
      ['wayland', '', '', 'wl-paste'],
      ['x11', '', '', 'xclip'],
      ['', 'wayland-0', ':0', 'wl-paste'],
      ['tty', 'wayland-0', ':0', 'wl-paste'],
      ['', '', ':0', 'xclip'],
      ['x11', 'wayland-0', ':0', 'xclip'],
    ])(
      'detects images for session %s, Wayland %s, X11 %s',
      async (session, wayland, display, tool) => {
        vi.stubEnv('XDG_SESSION_TYPE', session);
        vi.stubEnv('WAYLAND_DISPLAY', wayland);
        vi.stubEnv('DISPLAY', display);
        mockClipboardOutput('image/bmp\ntext/plain');
        expect(await clipboardHasImage()).toBe(true);
        expect(execFile).toHaveBeenCalledWith(
          tool,
          expect.any(Array),
          expect.objectContaining({
            encoding: 'buffer',
            timeout: 3000,
            maxBuffer: 65536,
          }),
          expect.any(Function),
        );
      },
    );

    it('tries X11 when the Wayland tool cannot list targets', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('DISPLAY', ':0');
      mockClipboardOutput(new Error('wl-paste unavailable'));
      mockClipboardOutput('image/png');
      expect(await clipboardHasImage()).toBe(true);
      expect(vi.mocked(execFile).mock.calls.map(([tool]) => tool)).toEqual([
        'wl-paste',
        'xclip',
      ]);
    });

    it('does not try a different display when the preferred clipboard contains text', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('DISPLAY', ':0');
      mockClipboardOutput('text/plain');
      expect(await clipboardHasImage()).toBe(false);
      expect(execFile).toHaveBeenCalledTimes(1);
    });

    it('returns false if the only tool fails', async () => {
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      mockClipboardOutput(new Error('wl-paste unavailable'));
      expect(await clipboardHasImage()).toBe(false);
    });

    it('does not invoke a clipboard tool in a headless session', async () => {
      expect(await clipboardHasImage()).toBe(false);
      expect(execFile).not.toHaveBeenCalled();
    });
  });

  describe('saveClipboardImage (Linux)', () => {
    const mockTargetDir = '/tmp/target';
    const mockTempDir = path.join('/tmp/global', 'images');
    const writeFile = vi.fn();
    const close = vi.fn();

    beforeEach(() => {
      mockPlatform('linux');
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.mocked(fs.mkdir).mockResolvedValue(undefined);
      vi.mocked(fs.unlink).mockResolvedValue(undefined);
      writeFile.mockResolvedValue(undefined);
      close.mockResolvedValue(undefined);
      vi.mocked(fs.open).mockResolvedValue({
        writeFile,
        close,
      } as unknown as fs.FileHandle);
    });

    it('prefers the PNG target when both PNG and BMP are available', async () => {
      mockClipboardOutput('image/bmp\nimage/png');
      mockClipboardOutput(png);
      const result = await saveClipboardImage(mockTargetDir);
      expect(result).toContain(mockTempDir);
      expect(result).toMatch(/clipboard-.*\.png$/);
      expect(execFile).toHaveBeenLastCalledWith(
        'wl-paste',
        ['--no-newline', '--type', 'image/png'],
        expect.objectContaining({
          maxBuffer: 20 * 1024 * 1024,
          timeout: expect.any(Number),
        }),
        expect.any(Function),
      );
      expect(writeFile).toHaveBeenCalledWith(png);
      expect(fs.open).toHaveBeenCalledWith(result, 'wx');
      expect(close).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['wl-paste', 'image/bmp'],
      ['xclip', 'image/bmp'],
      ['xclip', 'image/x-bmp'],
      ['wl-paste', 'IMAGE/BMP;foo=bar'],
    ])('converts BMP offered by %s as %s to PNG', async (tool, target) => {
      if (tool === 'xclip') {
        vi.stubEnv('WAYLAND_DISPLAY', '');
        vi.stubEnv('DISPLAY', ':0');
      }
      mockClipboardOutput(target);
      mockClipboardOutput(bmp);
      const result = await saveClipboardImage(mockTargetDir);
      expect(result).toMatch(/\.png$/);
      const args =
        tool === 'wl-paste'
          ? ['--no-newline', '--type', target]
          : ['-selection', 'clipboard', '-t', target, '-o'];
      expect(execFile).toHaveBeenLastCalledWith(
        tool,
        args,
        expect.objectContaining({ maxBuffer: 64 * 1024 * 1024 }),
        expect.any(Function),
      );
      const saved = writeFile.mock.calls[0][0] as Buffer;
      expect(saved.subarray(0, 8)).toEqual(png.subarray(0, 8));
      expect(saved.readUInt32BE(16)).toBe(1);
      expect(saved.readUInt32BE(20)).toBe(1);
    });

    it('tries BMP when the advertised PNG cannot be read', async () => {
      mockClipboardOutput('image/png\nimage/bmp');
      mockClipboardOutput(new Error('PNG unavailable'));
      mockClipboardOutput(bmp);
      expect(await saveClipboardImage(mockTargetDir)).toMatch(/\.png$/);
      expect(execFile).toHaveBeenCalledTimes(3);
    });

    it('tries BMP when a PNG target returns bytes with an invalid PNG signature', async () => {
      mockClipboardOutput('image/png\nimage/bmp');
      mockClipboardOutput(bmp);
      mockClipboardOutput(bmp);
      expect(await saveClipboardImage(mockTargetDir)).toMatch(/\.png$/);
      expect(writeFile.mock.calls[0][0].subarray(0, 8)).toEqual(
        png.subarray(0, 8),
      );
    });

    it('tries X11 when Wayland advertises an image but the payload cannot be read', async () => {
      vi.stubEnv('DISPLAY', ':0');
      mockClipboardOutput('image/bmp');
      mockClipboardOutput(new Error('Wayland image read failed'));
      mockClipboardOutput('image/png');
      mockClipboardOutput(png);
      expect(await saveClipboardImage(mockTargetDir)).toMatch(/\.png$/);
      expect(vi.mocked(execFile).mock.calls.map(([tool]) => tool)).toEqual([
        'wl-paste',
        'wl-paste',
        'xclip',
        'xclip',
      ]);
      expect(writeFile).toHaveBeenCalledWith(png);
    });

    it('does not paste an image from a secondary display for a text selection', async () => {
      vi.stubEnv('DISPLAY', ':0');
      mockClipboardOutput('text/plain');
      expect(await saveClipboardImage(mockTargetDir)).toBeNull();
      expect(execFile).toHaveBeenCalledTimes(1);
      expect(fs.open).not.toHaveBeenCalled();
    });

    it.each([
      Buffer.alloc(0),
      Buffer.from('malformed BMP'),
      new Error('maxBuffer exceeded'),
    ])(
      'does not create a file for a malformed or unavailable BMP',
      async (output) => {
        mockClipboardOutput('image/bmp');
        mockClipboardOutput(output);
        expect(await saveClipboardImage(mockTargetDir)).toBeNull();
        expect(fs.open).not.toHaveBeenCalled();
      },
    );

    it('removes a partially written image when writing fails', async () => {
      mockClipboardOutput('image/png');
      mockClipboardOutput(png);
      writeFile.mockRejectedValueOnce(new Error('disk full'));
      expect(await saveClipboardImage(mockTargetDir)).toBeNull();
      expect(close).toHaveBeenCalled();
      expect(fs.unlink).toHaveBeenCalledWith(
        vi.mocked(fs.open).mock.calls[0][0],
      );
    });

    it('does not overwrite an existing file if exclusive creation fails', async () => {
      mockClipboardOutput('image/png');
      mockClipboardOutput(png);
      vi.mocked(fs.open).mockRejectedValueOnce(new Error('EEXIST'));
      expect(await saveClipboardImage(mockTargetDir)).toBeNull();
      expect(writeFile).not.toHaveBeenCalled();
      expect(fs.unlink).not.toHaveBeenCalled();
    });

    it('uses distinct destinations for concurrent clipboard captures', async () => {
      mockClipboardOutput('image/png');
      mockClipboardOutput('image/png');
      mockClipboardOutput(png);
      mockClipboardOutput(png);
      const [first, second] = await Promise.all([
        saveClipboardImage(mockTargetDir),
        saveClipboardImage(mockTargetDir),
      ]);
      expect(first).toMatch(/\.png$/);
      expect(second).toMatch(/\.png$/);
      expect(first).not.toEqual(second);
    });

    it('does not run clipboard commands without a display', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', '');
      expect(await saveClipboardImage(mockTargetDir)).toBeNull();
      expect(execFile).not.toHaveBeenCalled();
    });
  });

  // Stateless functions continue to use static imports
  describe('cleanupOldClipboardImages', () => {
    const mockTargetDir = '/tmp/target';
    it('should not throw errors', async () => {
      // Should handle missing directories gracefully
      await expect(
        cleanupOldClipboardImages(mockTargetDir),
      ).resolves.not.toThrow();
    });

    it('should complete without errors on valid directory', async () => {
      await expect(
        cleanupOldClipboardImages(mockTargetDir),
      ).resolves.not.toThrow();
    });
  });

  describe('splitDragAndDropPaths', () => {
    describe('in posix', () => {
      beforeEach(() => mockPlatform('linux'));

      it.each([
        ['empty string', '', []],
        ['single path no spaces', '/path/to/image.png', ['/path/to/image.png']],
        [
          'simple space-separated paths',
          '/img1.png /img2.png',
          ['/img1.png', '/img2.png'],
        ],
        [
          'three paths',
          '/a.png /b.jpg /c.heic',
          ['/a.png', '/b.jpg', '/c.heic'],
        ],
        ['escaped spaces', '/my\\ image.png', ['/my image.png']],
        [
          'multiple paths with escaped spaces',
          '/my\\ img1.png /my\\ img2.png',
          ['/my img1.png', '/my img2.png'],
        ],
        [
          'multiple escaped spaces',
          '/path/to/my\\ cool\\ image.png',
          ['/path/to/my cool image.png'],
        ],
        [
          'consecutive spaces',
          '/img1.png   /img2.png',
          ['/img1.png', '/img2.png'],
        ],
        [
          'trailing/leading whitespace',
          '  /img1.png /img2.png  ',
          ['/img1.png', '/img2.png'],
        ],
        ['whitespace only', '   ', []],
        ['quoted path with spaces', '"/my image.png"', ['/my image.png']],
        [
          'mixed quoted and unquoted',
          '"/my img1.png" /my\\ img2.png',
          ['/my img1.png', '/my img2.png'],
        ],
        [
          'quoted with escaped quotes',
          "'/derp/my '\\''cool'\\'' image.png'",
          ["/derp/my 'cool' image.png"],
        ],
      ])('should escape %s', (_, input, expected) => {
        expect([...splitDragAndDropPaths(input)]).toEqual(expected);
      });
    });

    describe('in windows', () => {
      beforeEach(() => mockPlatform('win32'));

      it.each([
        ['double quoted path', '"C:\\my image.png"', ['C:\\my image.png']],
        [
          'multiple double quoted paths',
          '"C:\\img 1.png" "D:\\img 2.png"',
          ['C:\\img 1.png', 'D:\\img 2.png'],
        ],
        ['unquoted path', 'C:\\img.png', ['C:\\img.png']],
        [
          'mixed quoted and unquoted',
          '"C:\\img 1.png" D:\\img2.png',
          ['C:\\img 1.png', 'D:\\img2.png'],
        ],
        ['single quoted path', "'C:\\my image.png'", ['C:\\my image.png']],
        [
          'mixed single and double quoted',
          '"C:\\img 1.png" \'D:\\img 2.png\'',
          ['C:\\img 1.png', 'D:\\img 2.png'],
        ],
      ])('should split %s', (_, input, expected) => {
        expect([...splitDragAndDropPaths(input)]).toEqual(expected);
      });
    });
  });

  describe('parsePastedPaths', () => {
    it('should return null for empty string', () => {
      const result = parsePastedPaths('');
      expect(result).toBe(null);
    });

    it('should add @ prefix to single valid path', () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(statSync).mockReturnValue(MOCK_FILE_STATS);
      const result = parsePastedPaths('/path/to/file.txt');
      expect(result).toBe('@/path/to/file.txt ');
    });

    it('should return null for single invalid path', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      const result = parsePastedPaths('/path/to/file.txt');
      expect(result).toBe(null);
    });

    it('should add @ prefix to all valid paths', () => {
      const validPaths = new Set(['/path/to/file1.txt', '/path/to/file2.txt']);
      vi.mocked(existsSync).mockImplementation((p) =>
        validPaths.has(p as string),
      );
      vi.mocked(statSync).mockReturnValue(MOCK_FILE_STATS);

      const result = parsePastedPaths('/path/to/file1.txt /path/to/file2.txt');
      expect(result).toBe('@/path/to/file1.txt @/path/to/file2.txt ');
    });

    it('should return null if any path is invalid', () => {
      vi.mocked(existsSync).mockImplementation((p) =>
        (p as string).endsWith('.txt'),
      );
      vi.mocked(statSync).mockReturnValue(MOCK_FILE_STATS);

      const result = parsePastedPaths('/valid/file.txt /invalid/file.jpg');
      expect(result).toBe(null);
    });

    it('should return null if no paths are valid', () => {
      vi.mocked(existsSync).mockReturnValue(false);
      const result = parsePastedPaths('/path/to/file1.txt /path/to/file2.txt');
      expect(result).toBe(null);
    });

    describe('in posix', () => {
      beforeEach(() => {
        mockPlatform('linux');
      });

      it('should handle paths with escaped spaces', () => {
        const validPaths = new Set(['/path/to/my file.txt', '/other/path.txt']);
        vi.mocked(existsSync).mockImplementation((p) =>
          validPaths.has(p as string),
        );
        vi.mocked(statSync).mockReturnValue(MOCK_FILE_STATS);

        const result = parsePastedPaths(
          '/path/to/my\\ file.txt /other/path.txt',
        );
        expect(result).toBe('@/path/to/my\\ file.txt @/other/path.txt ');
      });

      it('should unescape paths before validation', () => {
        const validPaths = new Set(['/my file.txt', '/other.txt']);
        const validatedPaths: string[] = [];
        vi.mocked(existsSync).mockImplementation((p) => {
          validatedPaths.push(p as string);
          return validPaths.has(p as string);
        });
        vi.mocked(statSync).mockReturnValue(MOCK_FILE_STATS);

        parsePastedPaths('/my\\ file.txt /other.txt');
        // First checks entire string, then individual unescaped segments
        expect(validatedPaths).toEqual([
          '/my\\ file.txt /other.txt',
          '/my file.txt',
          '/other.txt',
        ]);
      });

      it('should handle single path with unescaped spaces from copy-paste', () => {
        vi.mocked(existsSync).mockReturnValue(true);
        vi.mocked(statSync).mockReturnValue(MOCK_FILE_STATS);

        const result = parsePastedPaths('/path/to/my file.txt');
        expect(result).toBe('@/path/to/my\\ file.txt ');
      });

      it('should handle single-quoted with escaped quote', () => {
        const validPaths = new Set([
          "/usr/test/my file with 'single quotes'.txt",
        ]);
        const validatedPaths: string[] = [];
        vi.mocked(existsSync).mockImplementation((p) => {
          validatedPaths.push(p as string);
          return validPaths.has(p as string);
        });
        vi.mocked(statSync).mockReturnValue(MOCK_FILE_STATS);

        const result = parsePastedPaths(
          "'/usr/test/my file with '\\''single quotes'\\''.txt'",
        );
        expect(result).toBe(
          "@/usr/test/my\\ file\\ with\\ \\'single\\ quotes\\'.txt ",
        );

        expect(validatedPaths).toEqual([
          "/usr/test/my file with 'single quotes'.txt",
        ]);
      });
    });

    describe('in windows', () => {
      beforeEach(() => mockPlatform('win32'));

      it('should handle Windows path', () => {
        vi.mocked(existsSync).mockReturnValue(true);
        vi.mocked(statSync).mockReturnValue(MOCK_FILE_STATS);

        const result = parsePastedPaths('C:\\Users\\file.txt');
        expect(result).toBe('@C:\\Users\\file.txt ');
      });

      it('should handle Windows path with unescaped spaces', () => {
        vi.mocked(existsSync).mockReturnValue(true);
        vi.mocked(statSync).mockReturnValue(MOCK_FILE_STATS);

        const result = parsePastedPaths('C:\\My Documents\\file.txt');
        expect(result).toBe('@"C:\\My Documents\\file.txt" ');
      });
      it('should handle multiple Windows paths', () => {
        const validPaths = new Set(['C:\\file1.txt', 'D:\\file2.txt']);
        vi.mocked(existsSync).mockImplementation((p) =>
          validPaths.has(p as string),
        );
        vi.mocked(statSync).mockReturnValue(MOCK_FILE_STATS);

        const result = parsePastedPaths('C:\\file1.txt D:\\file2.txt');
        expect(result).toBe('@C:\\file1.txt @D:\\file2.txt ');
      });

      it('should handle Windows UNC path', () => {
        vi.mocked(existsSync).mockReturnValue(true);
        vi.mocked(statSync).mockReturnValue(MOCK_FILE_STATS);

        const result = parsePastedPaths('\\\\server\\share\\file.txt');
        expect(result).toBe('@\\\\server\\share\\file.txt ');
      });
    });
  });
});
