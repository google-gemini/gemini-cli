/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { homedir, GEMINI_DIR } from '../utils/paths.js';
import { debugLogger } from '../utils/debugLogger.js';

export interface WhisperModelProgress {
  modelName: string;
  transferred: number;
  total: number;
  percentage: number;
}

export interface WhisperModelManagerEvents {
  progress: [WhisperModelProgress];
}

// SHA-256 hashes of the whisper.cpp model files as published on Hugging Face.
// A model is only allowed when its expected hash is pinned here.
const WHISPER_MODEL_SHA256: Record<string, string> = {
  'ggml-tiny.en.bin':
    '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f',
  'ggml-base.en.bin':
    'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
  'ggml-large-v3-turbo-q5_0.bin':
    '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
  'ggml-large-v3-turbo-q8_0.bin':
    '317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1',
};

interface InFlightDownload {
  promise: Promise<void>;
  controller: AbortController;
  activeCallers: number;
}

/**
 * Manages Whisper models (checking existence, downloading).
 */
export class WhisperModelManager extends EventEmitter<WhisperModelManagerEvents> {
  private readonly modelsDir: string;
  private readonly modelSha256: Readonly<Record<string, string>>;
  private readonly inFlightDownloads = new Map<string, InFlightDownload>();

  constructor(
    modelSha256: Readonly<Record<string, string>> = WHISPER_MODEL_SHA256,
  ) {
    super();
    this.modelsDir = path.join(homedir(), GEMINI_DIR, 'whisper_models');
    this.modelSha256 = modelSha256;
  }

  isModelInstalled(modelName: string): boolean {
    this.validateModelName(modelName);
    const modelPath = path.join(this.modelsDir, modelName);
    try {
      const stat = fs.statSync(modelPath);
      return stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  }

  getModelPath(modelName: string): string {
    this.validateModelName(modelName);
    return path.join(this.modelsDir, modelName);
  }

  async downloadModel(modelName: string, signal?: AbortSignal): Promise<void> {
    this.validateModelName(modelName);

    if (signal?.aborted) {
      throw this.getAbortError(signal);
    }

    let inFlight = this.inFlightDownloads.get(modelName);
    if (!inFlight) {
      const controller = new AbortController();
      const promise = this.executeDownload(
        modelName,
        controller.signal,
      ).finally(() => {
        this.inFlightDownloads.delete(modelName);
      });
      promise.catch(() => {});
      inFlight = { promise, controller, activeCallers: 0 };
      this.inFlightDownloads.set(modelName, inFlight);
    }

    inFlight.activeCallers += 1;
    const currentInFlight = inFlight;

    if (!signal) {
      return currentInFlight.promise;
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        const abortError = this.getAbortError(signal);
        currentInFlight.activeCallers -= 1;
        if (currentInFlight.activeCallers <= 0) {
          currentInFlight.controller.abort(abortError);
        } else {
          settled = true;
          reject(abortError);
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      currentInFlight.promise.then(
        () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private getAbortError(signal?: AbortSignal): Error {
    return signal?.reason instanceof Error
      ? signal.reason
      : new DOMException('The operation was aborted.', 'AbortError');
  }

  private async executeDownload(
    modelName: string,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();

    await fs.promises.mkdir(this.modelsDir, { recursive: true });

    const destination = path.join(this.modelsDir, modelName);
    const tempDestination = `${destination}.${Math.random().toString(36).slice(2)}.downloading`;
    const url = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${modelName}`;

    debugLogger.debug(
      `[WhisperModelManager] Downloading ${modelName} from ${url}`,
    );

    const response = await fetch(url, signal ? { signal } : undefined);
    if (!response.ok) {
      throw new Error(`Failed to download model: ${response.statusText}`);
    }

    const total = parseInt(response.headers.get('content-length') || '0', 10);
    let transferred = 0;

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('Response body is not readable');
    }

    try {
      const files = await fs.promises.readdir(this.modelsDir);
      for (const file of files) {
        if (
          (file === modelName + '.downloading' ||
            file.startsWith(modelName + '.')) &&
          file.endsWith('.downloading')
        ) {
          await fs.promises
            .unlink(path.join(this.modelsDir, file))
            .catch(() => {});
        }
      }
    } catch {
      // Ignore directory read errors
    }

    const writer = fs.createWriteStream(tempDestination);
    let streamError: Error | null = null;
    const closePromise = new Promise<void>((resolve, reject) => {
      writer.once('close', () => {
        if (streamError) {
          reject(streamError);
        } else {
          resolve();
        }
      });
      writer.once('error', (err) => {
        streamError = err;
        void reader.cancel?.().catch(() => {});
      });
    });
    closePromise.catch(() => {});

    const onAbort = () => {
      const abortError =
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException('The operation was aborted.', 'AbortError');
      streamError = abortError;
      void reader.cancel?.(abortError).catch(() => {});
      writer.destroy(abortError);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }

    const hash = createHash('sha256');

    try {
      while (true) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (streamError) {
          throw streamError;
        }
        signal?.throwIfAborted();
        if (done) break;

        hash.update(value);
        transferred += value.length;
        const writeOk = writer.write(value);
        if (streamError) {
          throw streamError;
        }
        if (!writeOk) {
          if (writer.destroyed || !writer.writable) {
            throw streamError ?? new Error('Stream is not writable');
          }
          await new Promise<void>((resolve, reject) => {
            if (streamError) {
              reject(streamError);
              return;
            }
            if (signal?.aborted) {
              reject(streamError ?? this.getAbortError(signal));
              return;
            }
            const onDrain = () => {
              cleanup();
              resolve();
            };
            const onError = (err: Error) => {
              cleanup();
              reject(err);
            };
            const onClose = () => {
              cleanup();
              reject(new Error('Stream closed before drain'));
            };
            const onSignalAbort = () => {
              cleanup();
              reject(streamError ?? this.getAbortError(signal));
            };
            const cleanup = () => {
              writer.off('drain', onDrain);
              writer.off('error', onError);
              writer.off('close', onClose);
              signal?.removeEventListener('abort', onSignalAbort);
            };
            writer.once('drain', onDrain);
            writer.once('error', onError);
            writer.once('close', onClose);
            signal?.addEventListener('abort', onSignalAbort, { once: true });
          });
        }

        const percentage = total > 0 ? transferred / total : 0;
        this.emit('progress', {
          modelName,
          transferred,
          total,
          percentage,
        });
      }

      writer.end();
      await closePromise;

      if (transferred === 0 || (total > 0 && transferred !== total)) {
        throw new Error(
          `Incomplete download for ${modelName}: expected ${total} bytes, received ${transferred} bytes`,
        );
      }

      const actualSha256 = hash.digest('hex');
      const expectedSha256 = this.modelSha256[modelName];
      if (actualSha256 !== expectedSha256) {
        throw new Error(
          `Checksum mismatch for ${modelName}: expected ${expectedSha256}, got ${actualSha256}`,
        );
      }

      await fs.promises.rename(tempDestination, destination);
    } catch (error) {
      writer.destroy(error instanceof Error ? error : undefined);
      await closePromise.catch(() => {});
      await fs.promises.unlink(tempDestination).catch(() => {});
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private validateModelName(modelName: string): void {
    if (!Object.hasOwn(this.modelSha256, modelName)) {
      throw new Error(`Unauthorized model name: ${modelName}`);
    }
  }
}
