/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import type { Hash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  WhisperModelManager,
  type WhisperModelProgress,
} from './whisperModelManager.js';

const { createWriteStreamSpy } = vi.hoisted(() => ({
  createWriteStreamSpy: vi.fn(),
}));

const { createHashSpy, hashUpdateCalls } = vi.hoisted(() => ({
  createHashSpy: vi.fn(),
  hashUpdateCalls: [] as unknown[][],
}));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    createHash: (...args: Parameters<typeof actual.createHash>) => {
      const hash = actual.createHash(...args);
      return createHashSpy.getMockImplementation()
        ? createHashSpy(hash)
        : hash;
    },
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    createWriteStream: (
      ...args: Parameters<typeof actual.createWriteStream>
    ) =>
      createWriteStreamSpy.getMockImplementation()
        ? createWriteStreamSpy(...args)
        : actual.createWriteStream(...args),
  };
});

const TINY_EN_SHA256 =
  '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f';
const BASE_EN_SHA256 =
  'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002';

function mockSha256(digest: string): void {
  createHashSpy.mockImplementation((hash: Hash) => {
    const update = hash.update.bind(hash);
    Object.defineProperty(hash, 'update', {
      value: (chunk: Uint8Array) => {
        hashUpdateCalls.push([chunk]);
        return update(chunk);
      },
    });
    Object.defineProperty(hash, 'digest', { value: () => digest });
    return hash;
  });
}

function createMockResponse({
  ok = true,
  statusText = 'OK',
  contentLength,
  chunks,
  failAfterChunks,
  failureError = new Error('Network connection lost'),
  chunkDelayMs = 0,
}: {
  ok?: boolean;
  statusText?: string;
  contentLength?: number | null;
  chunks?: Uint8Array[];
  failAfterChunks?: number;
  failureError?: Error;
  chunkDelayMs?: number;
}): Response {
  let index = 0;
  const reader = {
    read: vi.fn(async () => {
      if (chunkDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
      }
      if (failAfterChunks !== undefined && index >= failAfterChunks) {
        throw failureError;
      }
      if (!chunks || index >= chunks.length) {
        return { done: true as const, value: undefined };
      }
      const value = chunks[index++];
      return { done: false as const, value };
    }),
    cancel: vi.fn(async () => {}),
  };

  return {
    ok,
    statusText,
    headers: new Headers(
      contentLength !== undefined && contentLength !== null
        ? { 'content-length': String(contentLength) }
        : {},
    ),
    body: chunks
      ? ({
          getReader: () => reader,
        } as unknown as ReadableStream<Uint8Array>)
      : null,
  } as unknown as Response;
}

function getDownloadingFiles(modelPath: string): string[] {
  const dir = path.dirname(modelPath);
  const base = path.basename(modelPath);
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((file) => file.startsWith(base) && file.endsWith('.downloading'));
}

describe('WhisperModelManager', () => {
  let tempHomeDir: string;

  beforeEach(() => {
    tempHomeDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'whisper-model-manager-test-'),
    );
    vi.stubEnv('GEMINI_CLI_HOME', tempHomeDir);
    hashUpdateCalls.length = 0;
    mockSha256(TINY_EN_SHA256);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(tempHomeDir, { recursive: true, force: true });
  });

  it('validates allowed model names', () => {
    const manager = new WhisperModelManager();
    expect(() => manager.isModelInstalled('invalid-model.bin')).toThrow(
      'Unauthorized model name: invalid-model.bin',
    );
    expect(() => manager.getModelPath('invalid-model.bin')).toThrow(
      'Unauthorized model name: invalid-model.bin',
    );
  });

  it('rejects download for unauthorized model names', async () => {
    const manager = new WhisperModelManager();
    await expect(manager.downloadModel('invalid-model.bin')).rejects.toThrow(
      'Unauthorized model name: invalid-model.bin',
    );
  });

  it('downloads a model with the correct hash, emits progress, and atomically renames on completion', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 8,
        chunks: [chunk1, chunk2],
      }),
    );

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const progressEvents: WhisperModelProgress[] = [];
    const installedDuringProgress: boolean[] = [];

    manager.on('progress', (progress) => {
      progressEvents.push(progress);
      installedDuringProgress.push(manager.isModelInstalled(modelName));
    });

    expect(manager.isModelInstalled(modelName)).toBe(false);

    await manager.downloadModel(modelName);

    expect(installedDuringProgress).toEqual([false, false]);
    expect(progressEvents).toEqual([
      { modelName, transferred: 4, total: 8, percentage: 0.5 },
      { modelName, transferred: 8, total: 8, percentage: 1 },
    ]);
    expect(hashUpdateCalls).toEqual([[chunk1], [chunk2]]);
    expect(manager.isModelInstalled(modelName)).toBe(true);

    const modelPath = manager.getModelPath(modelName);
    expect(fs.readFileSync(modelPath)).toEqual(
      Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
    );
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('rejects a model with an incorrect hash and removes its temporary file', async () => {
    mockSha256('0'.repeat(64));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 4,
        chunks: [new Uint8Array([1, 2, 3, 4])],
      }),
    );

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      /SHA-256 checksum mismatch/,
    );

    expect(manager.isModelInstalled(modelName)).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(false);
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('rejects same-size content when its hash does not match the pinned model hash', async () => {
    mockSha256('0'.repeat(64));
    const incorrectContents = new Uint8Array([4, 3, 2, 1]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: incorrectContents.length,
        chunks: [incorrectContents],
      }),
    );

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      /SHA-256 checksum mismatch/,
    );

    expect(manager.isModelInstalled(modelName)).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(false);
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('does not leave a partial installed model or temporary file when the response stream fails mid-download', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 8,
        chunks: [chunk1, chunk2],
        failAfterChunks: 1,
        failureError: new Error('Connection reset by peer'),
        chunkDelayMs: 10,
      }),
    );

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      'Connection reset by peer',
    );

    expect(manager.isModelInstalled(modelName)).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(false);
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('rejects and cleans up temporary file when stream ends before expected content-length', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 100,
        chunks: [chunk1],
        chunkDelayMs: 10,
      }),
    );

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      /Incomplete download/,
    );

    expect(manager.isModelInstalled(modelName)).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(false);
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('respects write stream backpressure and awaits close before marking model as installed', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8]);
    const response = createMockResponse({
      contentLength: 8,
      chunks: [chunk1, chunk2],
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);

    const mockWriter = new EventEmitter() as EventEmitter & {
      writable: boolean;
      destroyed: boolean;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
    };
    const writtenChunks: Uint8Array[] = [];
    let tempFilePath = '';

    mockWriter.writable = true;
    mockWriter.destroyed = false;
    mockWriter.write = vi.fn((chunk: Uint8Array) => {
      writtenChunks.push(chunk);
      fs.appendFileSync(tempFilePath, Buffer.from(chunk));
      // Signal backpressure on first chunk
      return writtenChunks.length > 1;
    });
    mockWriter.end = vi.fn();
    mockWriter.destroy = vi.fn();

    createWriteStreamSpy.mockImplementationOnce((filePath: fs.PathLike) => {
      tempFilePath = String(filePath);
      fs.writeFileSync(tempFilePath, Buffer.alloc(0));
      return mockWriter as unknown as fs.WriteStream;
    });

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    let resolved = false;

    const downloadPromise = manager.downloadModel(modelName).then(() => {
      resolved = true;
    });

    // Wait for first chunk to be written and paused on backpressure
    await vi.waitFor(() => {
      expect(mockWriter.write).toHaveBeenCalledTimes(1);
    });

    // Second chunk must not be written before 'drain' is emitted
    expect(mockWriter.write).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(false);

    // Emit 'drain' to unblock second chunk
    mockWriter.emit('drain');

    await vi.waitFor(() => {
      expect(mockWriter.write).toHaveBeenCalledTimes(2);
      expect(mockWriter.end).toHaveBeenCalledTimes(1);
    });

    // Should still not resolve or mark installed before 'close' is emitted
    expect(resolved).toBe(false);
    expect(manager.isModelInstalled(modelName)).toBe(false);

    // Emit 'finish' and 'close' to complete stream flush
    mockWriter.emit('finish');
    mockWriter.emit('close');
    await downloadPromise;

    expect(resolved).toBe(true);
    expect(manager.isModelInstalled(modelName)).toBe(true);
  });

  it('rejects and removes temporary file when write stream emits an error', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 4,
        chunks: [chunk1],
      }),
    );

    const mockWriter = new EventEmitter() as EventEmitter & {
      writable: boolean;
      destroyed: boolean;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
    };
    let tempFilePath = '';

    mockWriter.writable = true;
    mockWriter.destroyed = false;
    mockWriter.write = vi.fn((chunk: Uint8Array) => {
      fs.appendFileSync(tempFilePath, Buffer.from(chunk));
      return true;
    });
    mockWriter.end = vi.fn(() => {
      queueMicrotask(() => {
        mockWriter.emit('error', new Error('ENOSPC: no space left on device'));
        mockWriter.emit('close');
      });
    });
    mockWriter.destroy = vi.fn();

    createWriteStreamSpy.mockImplementationOnce((filePath: fs.PathLike) => {
      tempFilePath = String(filePath);
      fs.writeFileSync(tempFilePath, Buffer.alloc(0));
      return mockWriter as unknown as fs.WriteStream;
    });

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      'ENOSPC: no space left on device',
    );

    expect(manager.isModelInstalled(modelName)).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(false);
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('rejects and removes temporary file when write stream emits an error while waiting for drain', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 8,
        chunks: [chunk1, chunk2],
      }),
    );

    const mockWriter = new EventEmitter() as EventEmitter & {
      writable: boolean;
      destroyed: boolean;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
    };
    let tempFilePath = '';

    mockWriter.writable = true;
    mockWriter.destroyed = false;
    mockWriter.write = vi.fn((chunk: Uint8Array) => {
      fs.appendFileSync(tempFilePath, Buffer.from(chunk));
      queueMicrotask(() => {
        mockWriter.emit('error', new Error('EIO: i/o error during drain'));
        mockWriter.emit('close');
      });
      return false;
    });
    mockWriter.end = vi.fn();
    mockWriter.destroy = vi.fn();

    createWriteStreamSpy.mockImplementationOnce((filePath: fs.PathLike) => {
      tempFilePath = String(filePath);
      fs.writeFileSync(tempFilePath, Buffer.alloc(0));
      return mockWriter as unknown as fs.WriteStream;
    });

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      'EIO: i/o error during drain',
    );

    expect(manager.isModelInstalled(modelName)).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(false);
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('rejects and removes temporary file when write stream closes prematurely while waiting for drain', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 8,
        chunks: [chunk1, chunk2],
      }),
    );

    const mockWriter = new EventEmitter() as EventEmitter & {
      writable: boolean;
      destroyed: boolean;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
    };
    let tempFilePath = '';

    mockWriter.writable = true;
    mockWriter.destroyed = false;
    mockWriter.write = vi.fn((chunk: Uint8Array) => {
      fs.appendFileSync(tempFilePath, Buffer.from(chunk));
      queueMicrotask(() => {
        mockWriter.emit('close');
      });
      return false;
    });
    mockWriter.end = vi.fn();
    mockWriter.destroy = vi.fn();

    createWriteStreamSpy.mockImplementationOnce((filePath: fs.PathLike) => {
      tempFilePath = String(filePath);
      fs.writeFileSync(tempFilePath, Buffer.alloc(0));
      return mockWriter as unknown as fs.WriteStream;
    });

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      'Stream closed before drain',
    );

    expect(manager.isModelInstalled(modelName)).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(false);
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('rejects immediately instead of hanging when write stream is already destroyed or not writable on backpressure', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 8,
        chunks: [chunk1, chunk2],
      }),
    );

    const mockWriter = new EventEmitter() as EventEmitter & {
      writable: boolean;
      destroyed: boolean;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
    };
    let tempFilePath = '';

    mockWriter.writable = true;
    mockWriter.destroyed = false;
    mockWriter.write = vi.fn((chunk: Uint8Array) => {
      fs.appendFileSync(tempFilePath, Buffer.from(chunk));
      // Simulate stream closing/destroying synchronously before drain listener is attached
      mockWriter.writable = false;
      mockWriter.destroyed = true;
      mockWriter.emit('close');
      return false;
    });
    mockWriter.end = vi.fn();
    mockWriter.destroy = vi.fn();

    createWriteStreamSpy.mockImplementationOnce((filePath: fs.PathLike) => {
      tempFilePath = String(filePath);
      fs.writeFileSync(tempFilePath, Buffer.alloc(0));
      return mockWriter as unknown as fs.WriteStream;
    });

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      'Stream is not writable',
    );

    expect(manager.isModelInstalled(modelName)).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(false);
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('rejects and removes temporary file when response body is empty (0 bytes)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: null,
        chunks: [],
      }),
    );

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      /Incomplete download/,
    );

    expect(manager.isModelInstalled(modelName)).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(false);
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('removes stale .downloading files before starting a new download', async () => {
    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);
    fs.mkdirSync(path.dirname(modelPath), { recursive: true });
    fs.writeFileSync(`${modelPath}.downloading`, Buffer.from([9, 9, 9]));
    fs.writeFileSync(`${modelPath}.abc123.downloading`, Buffer.from([8, 8, 8]));

    expect(manager.isModelInstalled(modelName)).toBe(false);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 4,
        chunks: [new Uint8Array([1, 2, 3, 4])],
      }),
    );

    await manager.downloadModel(modelName);

    expect(manager.isModelInstalled(modelName)).toBe(true);
    expect(fs.readFileSync(modelPath)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('treats a 0-byte model file or directory as not installed', () => {
    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);
    fs.mkdirSync(path.dirname(modelPath), { recursive: true });
    fs.writeFileSync(modelPath, Buffer.alloc(0));

    expect(manager.isModelInstalled(modelName)).toBe(false);

    fs.unlinkSync(modelPath);
    fs.mkdirSync(modelPath);
    expect(manager.isModelInstalled(modelName)).toBe(false);
  });

  it('rejects when HTTP response is not ok or body is missing', async () => {
    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      createMockResponse({
        ok: false,
        statusText: 'Not Found',
      }),
    );
    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      'Failed to download model: Not Found',
    );

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      createMockResponse({
        ok: true,
        chunks: undefined,
      }),
    );
    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      'Response body is not readable',
    );
    expect(manager.isModelInstalled(modelName)).toBe(false);
  });

  it('deduplicates concurrent in-flight downloads for the same model and allows retry after failure', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8]);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        createMockResponse({
          contentLength: 8,
          chunks: [chunk1, chunk2],
          chunkDelayMs: 20,
        }),
      )
      .mockResolvedValueOnce(
        createMockResponse({
          ok: false,
          statusText: 'Service Unavailable',
        }),
      )
      .mockResolvedValueOnce(
        createMockResponse({
          contentLength: 4,
          chunks: [chunk1],
        }),
      );

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    const p1 = manager.downloadModel(modelName);
    const p2 = manager.downloadModel(modelName);

    await Promise.all([p1, p2]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(manager.isModelInstalled(modelName)).toBe(true);
    expect(fs.readFileSync(modelPath)).toEqual(
      Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
    );
    expect(getDownloadingFiles(modelPath)).toEqual([]);

    // Subsequent download after failure cleans up in-flight state and can retry
    const otherModel = 'ggml-base.en.bin';
    await expect(manager.downloadModel(otherModel)).rejects.toThrow(
      'Failed to download model: Service Unavailable',
    );
    mockSha256(BASE_EN_SHA256);
    await manager.downloadModel(otherModel);
    expect(manager.isModelInstalled(otherModel)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('calls writer.destroy instead of writer.end when reader fails mid-download', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const failureError = new Error('Connection reset by peer');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 8,
        chunks: [chunk1],
        failAfterChunks: 1,
        failureError,
      }),
    );

    const mockWriter = new EventEmitter() as EventEmitter & {
      writable: boolean;
      destroyed: boolean;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
    };
    let tempFilePath = '';

    mockWriter.writable = true;
    mockWriter.destroyed = false;
    mockWriter.write = vi.fn((chunk: Uint8Array) => {
      fs.appendFileSync(tempFilePath, Buffer.from(chunk));
      return true;
    });
    mockWriter.end = vi.fn();
    mockWriter.destroy = vi.fn(() => {
      queueMicrotask(() => {
        mockWriter.emit('close');
      });
    });

    createWriteStreamSpy.mockImplementationOnce((filePath: fs.PathLike) => {
      tempFilePath = String(filePath);
      fs.writeFileSync(tempFilePath, Buffer.alloc(0));
      return mockWriter as unknown as fs.WriteStream;
    });

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    await expect(manager.downloadModel(modelName)).rejects.toThrow(
      'Connection reset by peer',
    );

    expect(mockWriter.end).not.toHaveBeenCalled();
    expect(mockWriter.destroy).toHaveBeenCalledWith(failureError);
    expect(manager.isModelInstalled(modelName)).toBe(false);
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('aborts download and cleans up temporary file when AbortSignal is triggered', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 8,
        chunks: [chunk1, chunk2],
        chunkDelayMs: 30,
      }),
    );

    const controller = new AbortController();
    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';
    const modelPath = manager.getModelPath(modelName);

    manager.once('progress', () => {
      controller.abort(new Error('User cancelled download'));
    });

    await expect(
      manager.downloadModel(modelName, controller.signal),
    ).rejects.toThrow('User cancelled download');

    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining(modelName),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(manager.isModelInstalled(modelName)).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(false);
    expect(getDownloadingFiles(modelPath)).toEqual([]);
  });

  it('respects AbortSignal for individual callers without aborting shared download while other callers remain active', async () => {
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      createMockResponse({
        contentLength: 8,
        chunks: [chunk1, chunk2],
        chunkDelayMs: 30,
      }),
    );

    const manager = new WhisperModelManager();
    const modelName = 'ggml-tiny.en.bin';

    const firstController = new AbortController();
    const firstPromise = manager.downloadModel(
      modelName,
      firstController.signal,
    );

    const secondController = new AbortController();
    const secondPromise = manager.downloadModel(
      modelName,
      secondController.signal,
    );

    const thirdPromise = manager.downloadModel(modelName);

    // Pre-aborted signal on deduplicated call rejects immediately
    const preAbortedController = new AbortController();
    preAbortedController.abort(new Error('Already aborted caller'));
    await expect(
      manager.downloadModel(modelName, preAbortedController.signal),
    ).rejects.toThrow('Already aborted caller');

    // First caller aborting rejects only first caller while others remain active
    firstController.abort(new Error('First caller cancelled'));
    await expect(firstPromise).rejects.toThrow('First caller cancelled');

    // Second caller aborting rejects only second caller while third caller remains active
    secondController.abort(new Error('Second caller cancelled'));
    await expect(secondPromise).rejects.toThrow('Second caller cancelled');

    // Third caller still completes normally
    await thirdPromise;
    expect(manager.isModelInstalled(modelName)).toBe(true);
  });
});
