/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import {
  createWriteStream,
  existsSync,
  statSync,
  type Stats,
  type WriteStream,
} from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import EventEmitter from 'node:events';
import { PassThrough } from 'node:stream';
import * as path from 'node:path';

// Mock dependencies BEFORE imports
vi.mock('node:fs/promises');
vi.mock('node:fs', () => ({
  createWriteStream: vi.fn(),
  existsSync: vi.fn(),
  statSync: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn(),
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

const { realConvertBmpToPng } = await vi.hoisted(async () => {
  const actual =
    await vi.importActual<typeof import('./bmpToPng.js')>('./bmpToPng.js');
  return { realConvertBmpToPng: actual.convertBmpToPng };
});

vi.mock('./bmpToPng.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./bmpToPng.js')>();
  return {
    ...actual,
    convertBmpToPng: vi.fn(actual.convertBmpToPng),
  };
});

import { convertBmpToPng, MAX_BMP_INPUT_BYTES } from './bmpToPng.js';
import {
  CLIPBOARD_LIST_TIMEOUT_MS,
  CLIPBOARD_SAVE_TIMEOUT_MS,
  MAX_SAVED_IMAGE_BYTES,
  clipboardHasImage,
  cleanupOldClipboardImages,
  getLinuxClipboardToolCandidates,
  parsePastedPaths,
  rankLinuxImageTargets,
  saveClipboardImage,
  splitDragAndDropPaths,
} from './clipboardUtils.js';

const PNG_MAGIC_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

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

interface MockChildOptions {
  chunks?: Array<Buffer | string>;
  exitCode?: number | null;
  error?: Error;
  hang?: boolean;
  pid?: number;
}

interface MockChildHandle {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
  start: () => void;
}

function createMockChildProcess(
  options: MockChildOptions = {},
): MockChildHandle {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let killed = false;
  const kill = vi.fn(() => {
    killed = true;
    return true;
  });

  const childObj = Object.assign(emitter, {
    stdout,
    stderr,
    kill,
    ...(options.pid !== undefined ? { pid: options.pid } : {}),
    get killed() {
      return killed;
    },
  });

  const start = () => {
    queueMicrotask(() => {
      if (options.error) {
        emitter.emit('error', options.error);
        return;
      }
      if (options.hang) {
        return;
      }
      stdout.once('end', () => {
        if (!killed) {
          emitter.emit('close', options.exitCode ?? 0);
        }
      });
      for (const chunk of options.chunks ?? []) {
        if (stdout.destroyed || killed) {
          return;
        }
        stdout.write(chunk);
      }
      if (!stdout.destroyed && !killed) {
        stdout.end();
      }
    });
  };

  return {
    child: childObj as unknown as ChildProcess,
    stdout,
    stderr,
    kill,
    start,
  };
}

function mockSpawnSequence(...specs: MockChildOptions[]): MockChildHandle[] {
  const handles = specs.map((spec) => createMockChildProcess(spec));
  for (const handle of handles) {
    vi.mocked(spawn).mockImplementationOnce(() => {
      handle.start();
      return handle.child;
    });
  }
  return handles;
}

interface MockWriteStreamHandle {
  stream: WriteStream;
  passThrough: PassThrough;
  getWrittenBuffer: () => Buffer;
}

function createMockWriteStream(options?: {
  openError?: Error;
  openDelayMs?: number;
  errorOnWrite?: Error;
  errorOnClose?: Error;
  highWaterMark?: number;
  autoDrain?: boolean;
}): MockWriteStreamHandle {
  const writtenChunks: Buffer[] = [];
  const passThrough = Object.assign(
    new PassThrough({
      highWaterMark: options?.highWaterMark,
      transform(chunk, _encoding, callback) {
        if (options?.errorOnWrite) {
          callback(options.errorOnWrite);
          return;
        }
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        writtenChunks.push(buffer);
        callback(null, buffer);
      },
      destroy(err, callback) {
        callback(err ?? options?.errorOnClose ?? null);
      },
    }),
    { fd: null as number | null },
  );

  if (options?.autoDrain !== false) {
    passThrough.resume();
  }

  if (options?.openError) {
    const emitOpenError = () => {
      if (!passThrough.destroyed) {
        passThrough.destroy(options.openError);
      }
    };
    if (options.openDelayMs !== undefined) {
      setTimeout(emitOpenError, options.openDelayMs);
    } else {
      queueMicrotask(emitOpenError);
    }
  } else {
    queueMicrotask(() => {
      if (!passThrough.destroyed) {
        passThrough.fd = 3;
        passThrough.emit('open', 3);
      }
    });
  }

  return {
    stream: passThrough as unknown as WriteStream,
    passThrough,
    getWrittenBuffer: () => Buffer.concat(writtenChunks),
  };
}

/**
 * Builds a valid 24-bpp BI_RGB BMP image buffer for end-to-end transcoding tests.
 */
function createValidTestBmp24(width = 2, height = 2): Buffer {
  const rowBytes = width * 3;
  const rowStride = Math.ceil(rowBytes / 4) * 4;
  const pixelDataOffset = 54;
  const fileSize = pixelDataOffset + rowStride * height;
  const buf = Buffer.alloc(fileSize);

  buf[0] = 0x42; // 'B'
  buf[1] = 0x4d; // 'M'
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(pixelDataOffset, 10);
  buf.writeUInt32LE(40, 14); // BITMAPINFOHEADER
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26); // planes
  buf.writeUInt16LE(24, 28); // bpp
  buf.writeUInt32LE(0, 30); // BI_RGB

  // Bottom-up BGR pixels
  for (let y = 0; y < height; y++) {
    const rowOffset = pixelDataOffset + y * rowStride;
    for (let x = 0; x < width; x++) {
      buf[rowOffset + x * 3] = 0x10 + x * 40; // B
      buf[rowOffset + x * 3 + 1] = 0x40 + y * 40; // G
      buf[rowOffset + x * 3 + 2] = 0xc0; // R
    }
  }
  return buf;
}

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
    vi.mocked(convertBmpToPng).mockImplementation(realConvertBmpToPng);
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.unlink).mockResolvedValue(undefined);
    vi.mocked(fs.writeFile).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('getLinuxClipboardToolCandidates', () => {
    it('returns empty array on headless Linux with no display variables', () => {
      expect(getLinuxClipboardToolCandidates()).toEqual([]);
    });

    it('returns wl-paste when XDG_SESSION_TYPE is unset and WAYLAND_DISPLAY is set', () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      expect(getLinuxClipboardToolCandidates()).toEqual(['wl-paste']);
    });

    it('returns xclip when XDG_SESSION_TYPE is unset and DISPLAY is set', () => {
      vi.stubEnv('DISPLAY', ':0');
      expect(getLinuxClipboardToolCandidates()).toEqual(['xclip']);
    });

    it('ignores XDG_SESSION_TYPE=tty and orders wl-paste before xclip when both displays exist', () => {
      vi.stubEnv('XDG_SESSION_TYPE', 'tty');
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('DISPLAY', ':0');
      expect(getLinuxClipboardToolCandidates()).toEqual(['wl-paste', 'xclip']);
    });

    it('prefers xclip before wl-paste when XDG_SESSION_TYPE=x11 and both displays exist', () => {
      vi.stubEnv('XDG_SESSION_TYPE', 'x11');
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('DISPLAY', ':0');
      expect(getLinuxClipboardToolCandidates()).toEqual(['xclip', 'wl-paste']);
    });
  });

  describe('rankLinuxImageTargets', () => {
    it('ranks supported targets in strict priority order and ignores unsupported image types', () => {
      const ranked = rankLinuxImageTargets(
        [
          'text/plain',
          'image/svg+xml',
          'image/tiff',
          'image/bmp',
          'image/jpeg',
          'image/webp',
          'image/png',
          'image/heif',
          'image/heic',
        ].join('\n'),
      );

      expect(ranked).toEqual([
        { rawTarget: 'image/png', extension: '.png', transcodeBmp: false },
        { rawTarget: 'image/webp', extension: '.webp', transcodeBmp: false },
        { rawTarget: 'image/jpeg', extension: '.jpg', transcodeBmp: false },
        { rawTarget: 'image/heic', extension: '.heic', transcodeBmp: false },
        { rawTarget: 'image/heif', extension: '.heif', transcodeBmp: false },
        { rawTarget: 'image/bmp', extension: '.png', transcodeBmp: true },
      ]);
    });

    it('preserves first-seen case-sensitive and parameterized raw targets', () => {
      const ranked = rankLinuxImageTargets(
        [
          'IMAGE/PNG;charset=binary',
          'image/png',
          'Image/X-MS-Bmp',
          'image/x-ms-bmp',
        ].join('\r\n'),
      );

      expect(ranked).toEqual([
        {
          rawTarget: 'IMAGE/PNG;charset=binary',
          extension: '.png',
          transcodeBmp: false,
        },
        {
          rawTarget: 'Image/X-MS-Bmp',
          extension: '.png',
          transcodeBmp: true,
        },
      ]);
    });
  });

  describe('clipboardHasImage (Linux)', () => {
    beforeEach(() => {
      mockPlatform('linux');
    });

    it('uses wl-paste when XDG_SESSION_TYPE is unset and WAYLAND_DISPLAY=wayland-0', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      mockSpawnSequence({ chunks: ['image/png\ntext/plain\n'] });

      const result = await clipboardHasImage();

      expect(result).toBe(true);
      expect(spawn).toHaveBeenCalledWith('wl-paste', ['--list-types'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
      });
    });

    it('uses xclip when XDG_SESSION_TYPE is unset and DISPLAY=:0', async () => {
      vi.stubEnv('DISPLAY', ':0');
      mockSpawnSequence({ chunks: ['TARGETS\nimage/bmp\n'] });

      const result = await clipboardHasImage();

      expect(result).toBe(true);
      expect(spawn).toHaveBeenCalledWith(
        'xclip',
        ['-selection', 'clipboard', '-t', 'TARGETS', '-o'],
        { stdio: ['ignore', 'pipe', 'ignore'], detached: true },
      );
    });

    it('ignores XDG_SESSION_TYPE=tty and falls back from wl-paste ENOENT to xclip', async () => {
      vi.stubEnv('XDG_SESSION_TYPE', 'tty');
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('DISPLAY', ':0');

      const enoent = Object.assign(new Error('spawn wl-paste ENOENT'), {
        code: 'ENOENT',
      });
      mockSpawnSequence({ error: enoent }, { chunks: ['image/bmp\n'] });

      const result = await clipboardHasImage();

      expect(result).toBe(true);
      expect(spawn).toHaveBeenNthCalledWith(1, 'wl-paste', ['--list-types'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
      });
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        'xclip',
        ['-selection', 'clipboard', '-t', 'TARGETS', '-o'],
        { stdio: ['ignore', 'pipe', 'ignore'], detached: true },
      );
    });

    it('falls back from wl-paste non-zero exit or text-only targets to xclip', async () => {
      vi.stubEnv('XDG_SESSION_TYPE', 'tty');
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('DISPLAY', ':0');

      mockSpawnSequence(
        { chunks: ['text/plain\n'] },
        { chunks: ['image/png\n'] },
      );

      const result = await clipboardHasImage();

      expect(result).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it('prefers xclip first when XDG_SESSION_TYPE=x11 and both displays are set', async () => {
      vi.stubEnv('XDG_SESSION_TYPE', 'x11');
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('DISPLAY', ':0');

      mockSpawnSequence({ chunks: ['image/png\n'] });

      const result = await clipboardHasImage();

      expect(result).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledWith(
        'xclip',
        ['-selection', 'clipboard', '-t', 'TARGETS', '-o'],
        { stdio: ['ignore', 'pipe', 'ignore'], detached: true },
      );
    });

    it('returns false and spawns nothing on headless Linux', async () => {
      const result = await clipboardHasImage();

      expect(result).toBe(false);
      expect(spawn).not.toHaveBeenCalled();
    });

    it('returns false when only unsupported image targets like image/svg+xml are advertised', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      mockSpawnSequence({
        chunks: ['image/svg+xml\nimage/tiff\ntext/plain\n'],
      });

      const result = await clipboardHasImage();

      expect(result).toBe(false);
    });

    it('kills child and returns false if target listing times out', async () => {
      vi.useFakeTimers();
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      const [hangingList] = mockSpawnSequence({ hang: true });

      const promise = clipboardHasImage();
      await vi.advanceTimersByTimeAsync(CLIPBOARD_LIST_TIMEOUT_MS);
      const result = await promise;

      expect(result).toBe(false);
      expect(hangingList.kill).toHaveBeenCalled();
    });
  });

  describe('saveClipboardImage (Linux)', () => {
    const mockTargetDir = '/tmp/target';
    const mockTempDir = path.join('/tmp/global', 'images');

    beforeEach(() => {
      mockPlatform('linux');
    });

    it('returns null and spawns nothing on headless Linux', async () => {
      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toBe(null);
      expect(spawn).not.toHaveBeenCalled();
    });

    it('prefers image/png over image/bmp when both are advertised', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      const pngPayload = Buffer.concat([PNG_MAGIC_BYTES, Buffer.from('png')]);
      mockSpawnSequence(
        { chunks: ['image/bmp\nimage/png\n'] },
        { chunks: [pngPayload] },
      );
      const writeHandle = createMockWriteStream();
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).not.toBeNull();
      expect(result).toContain(mockTempDir);
      expect(result).toMatch(/clipboard-\d+-[0-9a-f]{8}\.png$/);
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        'wl-paste',
        ['--no-newline', '--type', 'image/png'],
        { stdio: ['ignore', 'pipe', 'ignore'], detached: true },
      );
      expect(createWriteStream).toHaveBeenCalledWith(result, { flags: 'wx' });
      expect(writeHandle.getWrittenBuffer()).toEqual(pngPayload);
      expect(convertBmpToPng).not.toHaveBeenCalled();
    });

    it('transcodes WSLg image/bmp into valid PNG bytes written with exclusive wx flag', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      const bmpBuffer = createValidTestBmp24(3, 2);
      mockSpawnSequence(
        { chunks: ['text/plain\nimage/bmp\n'] },
        { chunks: [bmpBuffer] },
      );

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).not.toBeNull();
      expect(result).toMatch(/clipboard-\d+-[0-9a-f]{8}\.png$/);
      expect(convertBmpToPng).toHaveBeenCalledWith(bmpBuffer);
      expect(fs.writeFile).toHaveBeenCalledTimes(1);
      const [writtenPath, writtenData, writtenOpts] = vi.mocked(fs.writeFile)
        .mock.calls[0];
      expect(writtenPath).toBe(result);
      expect(writtenOpts).toEqual({ flag: 'wx' });
      expect(Buffer.isBuffer(writtenData)).toBe(true);
      expect((writtenData as Buffer).subarray(0, 8)).toEqual(PNG_MAGIC_BYTES);
    });

    it.each([
      ['image/webp', '.webp'],
      ['image/jpeg', '.jpg'],
      ['image/heic', '.heic'],
      ['image/heif', '.heif'],
    ])('saves %s directly with %s extension', async (mime, expectedExt) => {
      vi.stubEnv('DISPLAY', ':0');
      const payload = Buffer.from('encoded-image-bytes');
      mockSpawnSequence({ chunks: [`${mime}\n`] }, { chunks: [payload] });
      const writeHandle = createMockWriteStream();
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).not.toBeNull();
      expect(result!.endsWith(expectedExt)).toBe(true);
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        'xclip',
        ['-selection', 'clipboard', '-t', mime, '-o'],
        { stdio: ['ignore', 'pipe', 'ignore'], detached: true },
      );
      expect(writeHandle.getWrittenBuffer()).toEqual(payload);
    });

    it('preserves case-sensitive and parameterized raw target strings in subprocess arguments', async () => {
      vi.stubEnv('DISPLAY', ':0');
      const rawTarget = 'IMAGE/PNG;charset=binary';
      mockSpawnSequence(
        { chunks: [`${rawTarget}\n`] },
        { chunks: [PNG_MAGIC_BYTES] },
      );
      const writeHandle = createMockWriteStream();
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toMatch(/\.png$/);
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        'xclip',
        ['-selection', 'clipboard', '-t', rawTarget, '-o'],
        { stdio: ['ignore', 'pipe', 'ignore'], detached: true },
      );
    });

    it('falls back to second target (image/bmp) if image/png fetch fails', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      const bmpBuffer = createValidTestBmp24(2, 2);

      mockSpawnSequence(
        { chunks: ['image/png\nimage/bmp\n'] },
        { chunks: [Buffer.from('partial')], exitCode: 1 },
        { chunks: [bmpBuffer] },
      );
      const writeHandle = createMockWriteStream();
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).not.toBeNull();
      expect(result).toMatch(/clipboard-\d+-[0-9a-f]{8}\.png$/);
      expect(fs.unlink).toHaveBeenCalledTimes(1);
      expect(fs.writeFile).toHaveBeenCalledTimes(1);
    });

    it('falls back from wl-paste to xclip when wl-paste fails with ENOENT', async () => {
      vi.stubEnv('XDG_SESSION_TYPE', 'tty');
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('DISPLAY', ':0');

      const enoent = Object.assign(new Error('spawn wl-paste ENOENT'), {
        code: 'ENOENT',
      });
      mockSpawnSequence(
        { error: enoent },
        { chunks: ['image/png\n'] },
        { chunks: [PNG_MAGIC_BYTES] },
      );
      const writeHandle = createMockWriteStream();
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toMatch(/\.png$/);
      expect(spawn).toHaveBeenNthCalledWith(
        3,
        'xclip',
        ['-selection', 'clipboard', '-t', 'image/png', '-o'],
        { stdio: ['ignore', 'pipe', 'ignore'], detached: true },
      );
    });

    it('kills child and unlinks destination on save timeout', async () => {
      vi.useFakeTimers();
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

      const [, hangingSave] = mockSpawnSequence(
        { chunks: ['image/png\n'] },
        { hang: true },
      );
      const writeHandle = createMockWriteStream();
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const promise = saveClipboardImage(mockTargetDir);
      await vi.advanceTimersByTimeAsync(CLIPBOARD_SAVE_TIMEOUT_MS);
      const result = await promise;

      expect(result).toBe(null);
      expect(hangingSave.kill).toHaveBeenCalled();
      expect(fs.unlink).toHaveBeenCalledTimes(1);
    });

    it('aborts, kills child, and unlinks destination when direct output exceeds 20 MiB', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

      const chunk1 = Buffer.alloc(11 * 1024 * 1024, 0xaa);
      const chunk2 = Buffer.alloc(10 * 1024 * 1024, 0xbb);
      const [, oversizedSave] = mockSpawnSequence(
        { chunks: ['image/png\n'] },
        { chunks: [chunk1, chunk2] },
      );
      const writeHandle = createMockWriteStream();
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toBe(null);
      expect(oversizedSave.kill).toHaveBeenCalled();
      expect(fs.unlink).toHaveBeenCalledTimes(1);
    });

    it('aborts and kills child when BMP capture exceeds MAX_BMP_INPUT_BYTES', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

      const chunk1 = Buffer.alloc(33 * 1024 * 1024);
      const chunk2 = Buffer.alloc(MAX_BMP_INPUT_BYTES - 32 * 1024 * 1024);
      const [, oversizedBmp] = mockSpawnSequence(
        { chunks: ['image/bmp\n'] },
        { chunks: [chunk1, chunk2] },
      );

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toBe(null);
      expect(oversizedBmp.kill).toHaveBeenCalled();
      expect(convertBmpToPng).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    it('returns null without leaving temp file when transcoded PNG exceeds 20 MiB', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      const bmpBuffer = createValidTestBmp24(2, 2);

      mockSpawnSequence({ chunks: ['image/bmp\n'] }, { chunks: [bmpBuffer] });
      vi.mocked(convertBmpToPng).mockResolvedValueOnce(
        Buffer.alloc(MAX_SAVED_IMAGE_BYTES + 1),
      );

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toBe(null);
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    it('returns null without leaving temp file when BMP data is corrupt', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

      mockSpawnSequence(
        { chunks: ['image/bmp\n'] },
        { chunks: [Buffer.from('NOT_A_BMP_FILE')] },
      );

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toBe(null);
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    it('unlinks destination when writeFile fails during BMP save', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      const bmpBuffer = createValidTestBmp24(2, 2);

      mockSpawnSequence({ chunks: ['image/bmp\n'] }, { chunks: [bmpBuffer] });
      vi.mocked(fs.writeFile).mockRejectedValueOnce(new Error('ENOSPC'));

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toBe(null);
      expect(fs.unlink).toHaveBeenCalledTimes(1);
    });

    it('unlinks destination when write stream emits an error', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

      mockSpawnSequence(
        { chunks: ['image/png\n'] },
        { chunks: [PNG_MAGIC_BYTES] },
      );
      const writeHandle = createMockWriteStream({
        errorOnWrite: new Error('disk full'),
      });
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toBe(null);
      expect(fs.unlink).toHaveBeenCalledTimes(1);
    });

    it('unlinks destination when child exits non-zero after writing partial chunks', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

      mockSpawnSequence(
        { chunks: ['image/png\n'] },
        { chunks: [Buffer.from('partial-png-bytes')], exitCode: 1 },
      );
      const writeHandle = createMockWriteStream();
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toBe(null);
      expect(fs.unlink).toHaveBeenCalledTimes(1);
    });

    it('unlinks destination and returns null when child produces 0 bytes', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

      mockSpawnSequence(
        { chunks: ['image/png\n'] },
        { chunks: [], exitCode: 0 },
      );
      const writeHandle = createMockWriteStream();
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toBe(null);
      expect(fs.unlink).toHaveBeenCalledTimes(1);
    });

    it('generates distinct unique file paths for concurrent saveClipboardImage calls', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

      const write1 = createMockWriteStream();
      const write2 = createMockWriteStream();

      vi.mocked(spawn).mockImplementation((_cmd, args) => {
        const handle =
          Array.isArray(args) && args.includes('--list-types')
            ? createMockChildProcess({ chunks: ['image/png\n'] })
            : createMockChildProcess({ chunks: [PNG_MAGIC_BYTES] });
        handle.start();
        return handle.child;
      });

      vi.mocked(createWriteStream)
        .mockReturnValueOnce(write1.stream)
        .mockReturnValueOnce(write2.stream);

      const [path1, path2] = await Promise.all([
        saveClipboardImage(mockTargetDir),
        saveClipboardImage(mockTargetDir),
      ]);

      expect(path1).not.toBeNull();
      expect(path2).not.toBeNull();
      expect(path1).not.toBe(path2);
      expect(path1).toMatch(/clipboard-\d+-[0-9a-f]{8}\.png$/);
      expect(path2).toMatch(/clipboard-\d+-[0-9a-f]{8}\.png$/);
    });

    it('terminates the isolated POSIX process group (-pid) on timeout so forked readers cannot orphan', async () => {
      vi.useFakeTimers();
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      const processKillSpy = vi
        .spyOn(process, 'kill')
        .mockImplementation(() => true);

      const [, hangingSave] = mockSpawnSequence(
        { chunks: ['image/png\n'] },
        { hang: true, pid: 42420 },
      );
      const writeHandle = createMockWriteStream();
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const promise = saveClipboardImage(mockTargetDir);
      await vi.advanceTimersByTimeAsync(CLIPBOARD_SAVE_TIMEOUT_MS);
      const result = await promise;

      expect(result).toBe(null);
      expect(processKillSpy).toHaveBeenCalledWith(-42420, 'SIGKILL');
      expect(hangingSave.kill).not.toHaveBeenCalled();
      expect(fs.unlink).toHaveBeenCalledTimes(1);
    });

    it('does not unlink pre-existing file when child failure wins the race against a delayed EEXIST open error', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

      const spawnFailure = Object.assign(new Error('spawn wl-paste ENOENT'), {
        code: 'ENOENT',
      });
      const delayedEexist = Object.assign(new Error('EEXIST: file exists'), {
        code: 'EEXIST',
      });

      mockSpawnSequence({ chunks: ['image/png\n'] }, { error: spawnFailure });
      const writeHandle = createMockWriteStream({
        openError: delayedEexist,
        openDelayMs: 15,
      });
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toBe(null);
      expect(fs.unlink).not.toHaveBeenCalled();
    });

    it('returns null and unlinks destination when stream close fails after finish', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');

      mockSpawnSequence(
        { chunks: ['image/png\n'] },
        { chunks: [PNG_MAGIC_BYTES] },
      );
      const writeHandle = createMockWriteStream({
        errorOnClose: new Error('EIO: close failed'),
      });
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toBe(null);
      expect(fs.unlink).toHaveBeenCalledTimes(1);
    });

    it('pauses child stdout under write backpressure and resumes on drain', async () => {
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      const chunk1 = Buffer.alloc(64, 0x11);
      const chunk2 = Buffer.alloc(64, 0x22);

      const listHandle = createMockChildProcess({ chunks: ['image/png\n'] });
      const saveEmitter = new EventEmitter();
      const saveStdout = new PassThrough();
      const saveStderr = new PassThrough();
      const pauseSpy = vi.spyOn(saveStdout, 'pause');
      const resumeSpy = vi.spyOn(saveStdout, 'resume');
      const saveChild = Object.assign(saveEmitter, {
        stdout: saveStdout,
        stderr: saveStderr,
        kill: vi.fn(() => true),
      }) as unknown as ChildProcess;

      const writeHandle = createMockWriteStream({
        highWaterMark: 8,
        autoDrain: false,
      });
      vi.mocked(createWriteStream).mockReturnValueOnce(writeHandle.stream);

      vi.mocked(spawn)
        .mockImplementationOnce(() => {
          listHandle.start();
          return listHandle.child;
        })
        .mockImplementationOnce(() => {
          saveStdout.once('end', () => {
            saveEmitter.emit('close', 0);
          });
          queueMicrotask(() => {
            saveStdout.write(chunk1);
            saveStdout.write(chunk2);
            saveStdout.end();
            // Trigger drain by consuming buffered data from passThrough
            queueMicrotask(() => {
              writeHandle.passThrough.resume();
            });
          });
          return saveChild;
        });

      const result = await saveClipboardImage(mockTargetDir);

      expect(result).toMatch(/\.png$/);
      expect(pauseSpy).toHaveBeenCalled();
      expect(resumeSpy).toHaveBeenCalled();
      expect(writeHandle.getWrittenBuffer()).toEqual(
        Buffer.concat([chunk1, chunk2]),
      );
    });
  });

  describe('cleanupOldClipboardImages', () => {
    const mockTargetDir = '/tmp/target';
    const mockTempDir = path.join('/tmp/global', 'images');

    it('should not throw errors when directory is missing', async () => {
      vi.mocked(fs.readdir).mockRejectedValueOnce(new Error('ENOENT'));
      await expect(
        cleanupOldClipboardImages(mockTargetDir),
      ).resolves.not.toThrow();
    });

    it('removes supported clipboard images older than 1 hour while keeping recent and non-matching files', async () => {
      const now = Date.now();
      const twoHoursAgo = now - 2 * 60 * 60 * 1000;
      const tenMinutesAgo = now - 10 * 60 * 1000;

      const entries = [
        'clipboard-1000-abcd1234.png',
        'clipboard-1001-ef567890.webp',
        'clipboard-1002-11223344.jpg',
        'clipboard-2000-recent01.png',
        'clipboard-3000-ignored.txt',
        'other-image.png',
      ];
      vi.mocked(fs.readdir).mockResolvedValueOnce(
        entries as unknown as Awaited<ReturnType<typeof fs.readdir>>,
      );

      const mtimeByFile = new Map<string, number>([
        [path.join(mockTempDir, 'clipboard-1000-abcd1234.png'), twoHoursAgo],
        [path.join(mockTempDir, 'clipboard-1001-ef567890.webp'), twoHoursAgo],
        [path.join(mockTempDir, 'clipboard-1002-11223344.jpg'), twoHoursAgo],
        [path.join(mockTempDir, 'clipboard-2000-recent01.png'), tenMinutesAgo],
        [path.join(mockTempDir, 'clipboard-3000-ignored.txt'), twoHoursAgo],
        [path.join(mockTempDir, 'other-image.png'), twoHoursAgo],
      ]);

      vi.mocked(fs.stat).mockImplementation(
        async (filePath) =>
          ({
            isFile: () => true,
            size: 128,
            mtimeMs: mtimeByFile.get(String(filePath)) ?? now,
          }) as unknown as Stats,
      );

      await cleanupOldClipboardImages(mockTargetDir);

      expect(fs.unlink).toHaveBeenCalledTimes(3);
      expect(fs.unlink).toHaveBeenCalledWith(
        path.join(mockTempDir, 'clipboard-1000-abcd1234.png'),
      );
      expect(fs.unlink).toHaveBeenCalledWith(
        path.join(mockTempDir, 'clipboard-1001-ef567890.webp'),
      );
      expect(fs.unlink).toHaveBeenCalledWith(
        path.join(mockTempDir, 'clipboard-1002-11223344.jpg'),
      );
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
