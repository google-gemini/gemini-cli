/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';

export const MIN_PROMPT_INTERACTIVE_FD = 3;
export const MAX_PROMPT_INTERACTIVE_FD = 2147483647;
export const MAX_PROMPT_FD_BYTES = 8 * 1024 * 1024; // 8 MiB

const CHUNK_SIZE = 64 * 1024;
const EAGAIN_RETRY_DELAY_MS = 10;

export const PROMPT_INTERACTIVE_FD_FLAG = '--prompt-interactive-fd';

/**
 * Validates and parses a `--prompt-interactive-fd` option value.
 * Requires a strict base-10 integer >= 3 so stdio descriptors (0, 1, 2) are never consumed.
 */
export function parsePromptInteractiveFdValue(value: unknown): number {
  const raw = typeof value === 'number' ? String(value) : value;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new Error(
      `Invalid ${PROMPT_INTERACTIVE_FD_FLAG} value "${String(value)}": must be an integer file descriptor >= ${MIN_PROMPT_INTERACTIVE_FD}.`,
    );
  }
  const fd = Number(raw);
  if (
    !Number.isSafeInteger(fd) ||
    fd < MIN_PROMPT_INTERACTIVE_FD ||
    fd > MAX_PROMPT_INTERACTIVE_FD
  ) {
    throw new Error(
      `Invalid ${PROMPT_INTERACTIVE_FD_FLAG} value "${raw}": must be an integer file descriptor >= ${MIN_PROMPT_INTERACTIVE_FD}.`,
    );
  }
  return fd;
}

/**
 * Lightweight scanner used by the CLI supervisor (`packages/cli/index.ts`) before
 * spawning the child process. Returns the descriptor to pre-read when
 * `--prompt-interactive-fd` is validly specified once without conflicting or
 * short-circuit flags (`--help`, `--version`, `--prompt`, `--prompt-interactive`).
 */
export function inspectPromptInteractiveFdArgs(
  args: readonly string[],
): { fd: number } | undefined {
  let rawFdValue: string | undefined;
  let occurrenceCount = 0;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      break;
    }
    if (
      arg === '--help' ||
      arg === '-h' ||
      arg === '--version' ||
      arg === '-v' ||
      arg === '--prompt' ||
      arg === '-p' ||
      arg.startsWith('--prompt=') ||
      arg === '--prompt-interactive' ||
      arg === '-i' ||
      arg.startsWith('--prompt-interactive=')
    ) {
      return undefined;
    }

    if (arg === PROMPT_INTERACTIVE_FD_FLAG) {
      occurrenceCount++;
      if (i + 1 >= args.length) {
        return undefined;
      }
      rawFdValue = args[i + 1];
      i++;
    } else if (arg.startsWith(`${PROMPT_INTERACTIVE_FD_FLAG}=`)) {
      occurrenceCount++;
      rawFdValue = arg.slice(PROMPT_INTERACTIVE_FD_FLAG.length + 1);
    }
  }

  if (occurrenceCount !== 1 || rawFdValue === undefined) {
    return undefined;
  }

  try {
    return { fd: parsePromptInteractiveFdValue(rawFdValue) };
  } catch {
    return undefined;
  }
}

/**
 * Rewrites or strips `--prompt-interactive-fd` occurrences before `--`.
 * When `replacementFd` is a number, replaces the flag value with that FD.
 * When `replacementFd` is `null`, removes the flag (and its value) entirely.
 */
export function rewritePromptInteractiveFdArgs(
  args: readonly string[],
  replacementFd: number | null,
): string[] {
  const result: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      result.push(...args.slice(i));
      break;
    }
    if (arg === PROMPT_INTERACTIVE_FD_FLAG) {
      if (replacementFd !== null) {
        result.push(PROMPT_INTERACTIVE_FD_FLAG, String(replacementFd));
      }
      if (i + 1 < args.length) {
        i++;
      }
      continue;
    }
    if (arg.startsWith(`${PROMPT_INTERACTIVE_FD_FLAG}=`)) {
      if (replacementFd !== null) {
        result.push(`${PROMPT_INTERACTIVE_FD_FLAG}=${replacementFd}`);
      }
      continue;
    }
    result.push(arg);
  }

  return result;
}

function readChunkFromFd(fd: number, buffer: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    fs.read(fd, buffer, 0, buffer.length, null, (err, bytesRead) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(bytesRead);
    });
  });
}

function closeFdQuietly(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // Ignore EBADF if the descriptor was never open or already closed.
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

/**
 * Reads UTF-8 text verbatim from the given file descriptor until EOF and
 * closes the descriptor before settling.
 */
export async function readPromptFromFd(
  fd: number,
  options?: { maxBytes?: number },
): Promise<string> {
  const validatedFd = parsePromptInteractiveFdValue(fd);
  const maxBytes = options?.maxBytes ?? MAX_PROMPT_FD_BYTES;
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const chunk = Buffer.allocUnsafe(CHUNK_SIZE);
      let bytesRead: number;
      try {
        bytesRead = await readChunkFromFd(validatedFd, chunk);
      } catch (error) {
        if (isErrnoCode(error, 'EINTR')) {
          continue;
        }
        if (isErrnoCode(error, 'EAGAIN')) {
          await new Promise((resolve) =>
            setTimeout(resolve, EAGAIN_RETRY_DELAY_MS),
          );
          continue;
        }
        throw error;
      }

      if (bytesRead === 0) {
        break;
      }

      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new Error(
          `Prompt from file descriptor ${validatedFd} exceeds maximum size of ${maxBytes} bytes.`,
        );
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
  } finally {
    closeFdQuietly(validatedFd);
  }

  const combined =
    chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
  return new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(combined);
}
