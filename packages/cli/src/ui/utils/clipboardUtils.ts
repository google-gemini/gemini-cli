/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createWriteStream, existsSync, statSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import {
  debugLogger,
  getErrorMessage,
  MAX_FILE_SIZE_MB,
  spawnAsync,
  escapePath,
  Storage,
} from '@google/gemini-cli-core';
import { convertBmpToPng, MAX_BMP_INPUT_BYTES } from './bmpToPng.js';

/**
 * Supported image file extensions based on Gemini API.
 * See: https://ai.google.dev/gemini-api/docs/image-understanding
 */
export const IMAGE_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.heic',
  '.heif',
];

export const MAX_SAVED_IMAGE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;
export const CLIPBOARD_LIST_MAX_BYTES = 64 * 1024;
export const CLIPBOARD_LIST_TIMEOUT_MS = 3_000;
export const CLIPBOARD_SAVE_TIMEOUT_MS = 10_000;

const OUTPUT_TOO_LARGE = Symbol('output too large');

export type LinuxClipboardTool = 'wl-paste' | 'xclip';

export interface LinuxImageTarget {
  readonly rawTarget: string;
  readonly extension: string;
  readonly transcodeBmp: boolean;
}

const LINUX_IMAGE_TARGET_SPECS: ReadonlyArray<{
  readonly mime: string;
  readonly extension: string;
  readonly transcodeBmp: boolean;
}> = [
  { mime: 'image/png', extension: '.png', transcodeBmp: false },
  { mime: 'image/webp', extension: '.webp', transcodeBmp: false },
  { mime: 'image/jpeg', extension: '.jpg', transcodeBmp: false },
  { mime: 'image/jpg', extension: '.jpg', transcodeBmp: false },
  { mime: 'image/heic', extension: '.heic', transcodeBmp: false },
  { mime: 'image/heif', extension: '.heif', transcodeBmp: false },
  { mime: 'image/bmp', extension: '.png', transcodeBmp: true },
  { mime: 'image/x-bmp', extension: '.png', transcodeBmp: true },
  { mime: 'image/x-ms-bmp', extension: '.png', transcodeBmp: true },
  { mime: 'image/x-win-bitmap', extension: '.png', transcodeBmp: true },
];

/** Matches strings that start with a path prefix (/, ~, ., Windows drive letter, or UNC path) */
const PATH_PREFIX_PATTERN = /^([/~.]|[a-zA-Z]:|\\\\)/;

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

/**
 * Derives ordered Linux clipboard tool candidates from display environment variables.
 * Stateless per call so environment changes or newly started display bridges work immediately.
 */
export function getLinuxClipboardToolCandidates(): LinuxClipboardTool[] {
  const sessionType = process.env['XDG_SESSION_TYPE']?.trim().toLowerCase();
  const hasWayland =
    sessionType === 'wayland' ||
    Boolean(process.env['WAYLAND_DISPLAY']?.trim());
  const hasX11 =
    sessionType === 'x11' || Boolean(process.env['DISPLAY']?.trim());

  if (!hasWayland && !hasX11) {
    return [];
  }

  if (sessionType === 'x11') {
    const candidates: LinuxClipboardTool[] = ['xclip'];
    if (hasWayland) {
      candidates.push('wl-paste');
    }
    return candidates;
  }

  const candidates: LinuxClipboardTool[] = [];
  if (hasWayland) {
    candidates.push('wl-paste');
  }
  if (hasX11) {
    candidates.push('xclip');
  }
  return candidates;
}

/**
 * Parses clipboard target listing output and returns all supported image targets
 * in strict priority order while preserving the exact raw target string advertised.
 */
export function rankLinuxImageTargets(
  targetsOutput: string,
): LinuxImageTarget[] {
  const firstSeenByMime = new Map<string, string>();
  for (const line of targetsOutput.split(/\r?\n/)) {
    const rawTarget = line.trim();
    if (!rawTarget) {
      continue;
    }
    const baseMime = rawTarget.split(';')[0].trim().toLowerCase();
    if (!firstSeenByMime.has(baseMime)) {
      firstSeenByMime.set(baseMime, rawTarget);
    }
  }

  const ranked: LinuxImageTarget[] = [];
  for (const spec of LINUX_IMAGE_TARGET_SPECS) {
    const rawTarget = firstSeenByMime.get(spec.mime);
    if (rawTarget !== undefined) {
      ranked.push({
        rawTarget,
        extension: spec.extension,
        transcodeBmp: spec.transcodeBmp,
      });
    }
  }
  return ranked;
}

function spawnClipboardCommand(
  command: string,
  args: string[],
): { child: ChildProcess; useProcessGroup: boolean } {
  const useProcessGroup = process.platform !== 'win32';
  const child = spawn(command, args, {
    stdio: ['ignore', 'pipe', 'ignore'],
    ...(useProcessGroup ? { detached: true } : {}),
  });
  return { child, useProcessGroup };
}

function terminateChildProcess(
  child: ChildProcess,
  useProcessGroup: boolean,
): void {
  if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // Fall back to direct child kill if the process group already exited
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Ignore kill errors if process already exited
  }
}

/**
 * Captures command stdout into memory with strict byte and timeout caps.
 */
async function captureCommandOutput(
  command: string,
  args: string[],
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer | typeof OUTPUT_TOO_LARGE | null> {
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    let spawned: ReturnType<typeof spawnClipboardCommand>;
    try {
      spawned = spawnClipboardCommand(command, args);
    } catch (err) {
      debugLogger.debug(`Failed to spawn ${command}:`, err);
      resolve(null);
      return;
    }

    const { child, useProcessGroup } = spawned;

    const fail = (message: string, err?: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (err !== undefined) {
        debugLogger.debug(message, err);
      } else {
        debugLogger.debug(message);
      }
      child.stdout?.destroy();
      terminateChildProcess(child, useProcessGroup);
      resolve(totalBytes > maxBytes ? OUTPUT_TOO_LARGE : null);
    };

    const timer = setTimeout(() => {
      fail(
        `${command} timed out after ${timeoutMs}ms. Args: ${args.join(' ')}`,
      );
    }, timeoutMs);

    if (!child.stdout) {
      fail(`${command} did not provide a readable stdout stream`);
      return;
    }

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > maxBytes) {
        fail(
          `${command} output exceeded maximum size (${maxBytes} bytes). Args: ${args.join(' ')}`,
        );
        return;
      }
      chunks.push(buffer);
    });

    child.stdout.on('error', (err) => {
      fail(`${command} stdout error:`, err);
    });

    child.on('error', (err) => {
      fail(`Failed to spawn ${command}:`, err);
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      if (code !== 0) {
        fail(`${command} exited with code ${code}. Args: ${args.join(' ')}`);
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks, totalBytes));
    });
  });
}

async function listLinuxClipboardTargets(
  tool: LinuxClipboardTool,
  timeoutMs: number,
): Promise<string | null> {
  const args =
    tool === 'wl-paste'
      ? ['--list-types']
      : ['-selection', 'clipboard', '-t', 'TARGETS', '-o'];
  const output = await captureCommandOutput(
    tool,
    args,
    CLIPBOARD_LIST_MAX_BYTES,
    timeoutMs,
  );
  return Buffer.isBuffer(output) ? output.toString('utf8') : null;
}

/**
 * Helper to save command stdout to a file with strict size, timeout, and cleanup guarantees.
 */
async function saveFromCommand(
  command: string,
  args: string[],
  destination: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<boolean | typeof OUTPUT_TOO_LARGE> {
  return new Promise((resolve) => {
    let settled = false;
    let bytesWritten = 0;
    let streamErrored = false;
    let childClosed = false;
    let childExitCode: number | null = null;
    let stdoutEnded = false;
    let streamFinished = false;
    let streamClosed = false;
    let spawned: ReturnType<typeof spawnClipboardCommand> | null = null;

    let fileStream: ReturnType<typeof createWriteStream>;
    try {
      fileStream = createWriteStream(destination, { flags: 'wx' });
    } catch (err) {
      debugLogger.debug(
        `Failed to create write stream for ${destination}:`,
        err,
      );
      resolve(false);
      return;
    }

    let fileOpened = 'fd' in fileStream && typeof fileStream.fd === 'number';
    let openSettled = fileOpened;

    const closeStreamAndCleanup = async (timedOut: boolean) => {
      if (!openSettled && !streamClosed && !fileStream.closed && !timedOut) {
        await new Promise<void>((resolveOpen) => {
          const onOpenSettled = () => {
            clearTimeout(openWaitTimer);
            fileStream.off('open', onOpenSettled);
            fileStream.off('error', onOpenSettled);
            fileStream.off('close', onOpenSettled);
            resolveOpen();
          };
          const openWaitTimer = setTimeout(onOpenSettled, 250);
          fileStream.once('open', onOpenSettled);
          fileStream.once('error', onOpenSettled);
          fileStream.once('close', onOpenSettled);
        });
      }

      if (!streamClosed && !fileStream.closed) {
        await new Promise<void>((resolveClose) => {
          fileStream.once('close', () => resolveClose());
          if (!fileStream.destroyed) {
            fileStream.destroy();
          }
        });
      }

      const hasNumericFd =
        'fd' in fileStream && typeof fileStream.fd === 'number';
      if (fileOpened || hasNumericFd) {
        await fs.unlink(destination).catch(() => {});
      }
    };

    const fail = (message: string, err?: unknown, timedOut = false) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (err !== undefined) {
        debugLogger.debug(message, err);
      } else {
        debugLogger.debug(message);
      }
      if (spawned !== null) {
        spawned.child.stdout?.destroy();
        terminateChildProcess(spawned.child, spawned.useProcessGroup);
      }
      void closeStreamAndCleanup(timedOut).then(() =>
        resolve(bytesWritten > maxBytes ? OUTPUT_TOO_LARGE : false),
      );
    };

    const tryComplete = () => {
      if (
        settled ||
        streamErrored ||
        !childClosed ||
        !streamFinished ||
        !streamClosed
      ) {
        return;
      }
      if (childExitCode !== 0) {
        fail(
          `${command} exited with code ${childExitCode}. Args: ${args.join(' ')}`,
        );
        return;
      }
      if (bytesWritten <= 0 || bytesWritten > maxBytes) {
        fail(
          `${command} produced invalid output size (${bytesWritten} bytes). Args: ${args.join(' ')}`,
        );
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };

    const timer = setTimeout(() => {
      fail(
        `${command} timed out after ${timeoutMs}ms. Args: ${args.join(' ')}`,
        undefined,
        true,
      );
    }, timeoutMs);

    // Install stream handlers before spawning so synchronous spawn errors
    // and asynchronous open races (such as delayed EEXIST) are always handled.
    fileStream.once('open', () => {
      fileOpened = true;
      openSettled = true;
    });

    fileStream.once('finish', () => {
      streamFinished = true;
      tryComplete();
    });

    fileStream.once('close', () => {
      openSettled = true;
      streamClosed = true;
      tryComplete();
    });

    fileStream.on('error', (err) => {
      openSettled = true;
      streamErrored = true;
      fail(`File stream error for ${destination}:`, err);
    });

    try {
      spawned = spawnClipboardCommand(command, args);
    } catch (err) {
      fail(`Failed to spawn ${command}:`, err);
      return;
    }

    const { child } = spawned;

    if (!child.stdout) {
      fail(`${command} did not provide a readable stdout stream`);
      return;
    }

    const endFileStream = () => {
      if (!stdoutEnded) {
        stdoutEnded = true;
        fileStream.end();
      }
    };

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytesWritten += buffer.length;
      if (bytesWritten > maxBytes) {
        fail(
          `${command} output exceeded maximum size (${maxBytes} bytes). Args: ${args.join(' ')}`,
        );
        return;
      }
      if (!fileStream.write(buffer)) {
        child.stdout?.pause();
        fileStream.once('drain', () => {
          if (!settled) {
            child.stdout?.resume();
          }
        });
      }
    });

    child.stdout.on('end', () => {
      if (!settled) {
        endFileStream();
      }
    });

    child.stdout.on('error', (err) => {
      fail(`${command} stdout error:`, err);
    });

    child.on('error', (err) => {
      fail(`Failed to spawn ${command}:`, err);
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      if (code !== 0) {
        fail(`${command} exited with code ${code}. Args: ${args.join(' ')}`);
        return;
      }
      childClosed = true;
      childExitCode = code;
      endFileStream();
      tryComplete();
    });
  });
}

async function nativeClipboardHasImage(): Promise<boolean> {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await spawnAsync('powershell', [
        '-NoProfile',
        '-Command',
        'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::ContainsImage()',
      ]);
      return stdout.trim() === 'True';
    } catch (error) {
      debugLogger.warn('Error checking clipboard for image:', error);
      return false;
    }
  }

  if (process.platform !== 'darwin') {
    return false;
  }

  try {
    // Use osascript to check clipboard type
    const { stdout } = await spawnAsync('osascript', ['-e', 'clipboard info']);
    const imageRegex =
      /«class PNGf»|TIFF picture|JPEG picture|GIF picture|«class JPEG»|«class TIFF»/;
    return imageRegex.test(stdout);
  } catch (error) {
    debugLogger.warn('Error checking clipboard for image:', error);
    return false;
  }
}

async function saveLinuxClipboardImage(
  targetDir: string,
): Promise<string | null> {
  const deadline = performance.now() + CLIPBOARD_SAVE_TIMEOUT_MS;
  const remaining = () => Math.ceil(deadline - performance.now());
  for (const tool of getLinuxClipboardToolCandidates()) {
    const listBudget = Math.min(remaining(), CLIPBOARD_LIST_TIMEOUT_MS);
    if (listBudget <= 0) break;
    const targetsOutput = await listLinuxClipboardTargets(tool, listBudget);
    if (targetsOutput === null) continue;

    // A successful listing identifies the current clipboard, even for text.
    const targets = rankLinuxImageTargets(targetsOutput);
    if (!targets.length) {
      if (
        /^image\//im.test(targetsOutput) &&
        !/^(?:text\/|UTF8_STRING$|STRING$)/im.test(targetsOutput)
      ) {
        throw new Error(
          'Unsupported clipboard image format. Copy the image as PNG or JPEG.',
        );
      }
      return null;
    }

    return saveLinuxImageTargets(targetDir, tool, targets, remaining);
  }
  return null;
}

async function saveLinuxImageTargets(
  targetDir: string,
  tool: LinuxClipboardTool,
  targets: LinuxImageTarget[],
  remaining: () => number,
): Promise<string> {
  const tempDir = await getProjectClipboardImagesDir(targetDir);
  await fs.mkdir(tempDir, { recursive: true });
  let failure =
    'Could not read or save the clipboard image. Copy it again and retry.';
  for (const target of targets) {
    const timeoutMs = remaining();
    if (timeoutMs <= 0) break;
    const destPath = path.join(
      tempDir,
      `clipboard-${Date.now()}-${randomUUID().slice(0, 8)}${target.extension}`,
    );
    const args =
      tool === 'wl-paste'
        ? ['--no-newline', '--type', target.rawTarget]
        : ['-selection', 'clipboard', '-t', target.rawTarget, '-o'];

    if (!target.transcodeBmp) {
      const saved = await saveFromCommand(
        tool,
        args,
        destPath,
        MAX_SAVED_IMAGE_BYTES,
        timeoutMs,
      );
      if (saved === OUTPUT_TOO_LARGE) {
        failure = `Clipboard image exceeds the ${MAX_FILE_SIZE_MB} MiB attachment limit.`;
      } else if (saved) {
        return destPath;
      }
      debugLogger.debug(
        `Failed to save clipboard target ${target.rawTarget} using ${tool}`,
      );
      continue;
    }

    const bmpBuffer = await captureCommandOutput(
      tool,
      args,
      MAX_BMP_INPUT_BYTES,
      timeoutMs,
    );
    if (bmpBuffer === OUTPUT_TOO_LARGE) {
      failure = 'Clipboard BMP exceeds the 64 MiB input limit.';
      continue;
    }
    if (bmpBuffer === null || bmpBuffer.length === 0) {
      debugLogger.debug(
        `Failed to capture BMP target ${target.rawTarget} using ${tool}`,
      );
      continue;
    }

    let pngBuffer: Buffer;
    try {
      const conversionBudget = remaining();
      if (conversionBudget <= 0) break;
      pngBuffer = await convertBmpToPng(
        bmpBuffer,
        AbortSignal.timeout(conversionBudget),
      );
    } catch (err) {
      failure = getErrorMessage(err);
      debugLogger.debug(
        `Failed to convert BMP clipboard image from ${target.rawTarget} using ${tool}:`,
        err,
      );
      continue;
    }

    if (remaining() <= 0) break;
    if (pngBuffer.length > MAX_SAVED_IMAGE_BYTES) {
      failure = `Converted clipboard image exceeds the ${MAX_FILE_SIZE_MB} MiB attachment limit.`;
      debugLogger.debug(
        `Converted PNG size (${pngBuffer.length} bytes) out of allowed bounds (${MAX_SAVED_IMAGE_BYTES} bytes)`,
      );
      continue;
    }

    try {
      await fs.writeFile(destPath, pngBuffer, { flag: 'wx' });
      return destPath;
    } catch (err) {
      debugLogger.debug(
        `Failed to write converted PNG clipboard image to ${destPath}:`,
        err,
      );
      if (!(isErrnoException(err) && err.code === 'EEXIST')) {
        await fs.unlink(destPath).catch(() => {});
      }
    }
  }
  throw new Error(
    remaining() <= 0
      ? 'Clipboard image paste timed out. Copy the image again and retry.'
      : failure,
  );
}

/**
 * Gets the directory where clipboard images should be stored for a specific project.
 *
 * This uses the global temporary directory but creates a project-specific subdirectory
 * based on the hash of the project path (via `Storage.getProjectTempDir()`).
 * This prevents path conflicts between different projects while keeping the images
 * outside of the user's project directory.
 *
 * @param targetDir The root directory of the current project.
 * @returns The absolute path to the images directory.
 */
async function getProjectClipboardImagesDir(
  targetDir: string,
): Promise<string> {
  const storage = new Storage(targetDir);
  await storage.initialize();
  const baseDir = storage.getProjectTempDir();
  return path.join(baseDir, 'images');
}

/**
 * Saves the image from clipboard to a temporary file (macOS, Windows, and Linux)
 * @param targetDir The target directory to create temp files within
 * @returns The path to the saved image file, or null to use the text paste fallback. Linux image failures reject with a diagnostic
 */
export async function saveClipboardImage(
  targetDir: string,
): Promise<string | null> {
  if (process.platform === 'linux') {
    return saveLinuxClipboardImage(targetDir);
  }
  if (!(await nativeClipboardHasImage())) return null;

  try {
    const tempDir = await getProjectClipboardImagesDir(targetDir);
    await fs.mkdir(tempDir, { recursive: true });

    // Generate a unique filename with timestamp
    const timestamp = new Date().getTime();

    if (process.platform === 'win32') {
      const tempFilePath = path.join(tempDir, `clipboard-${timestamp}.png`);
      // The path is used directly in the PowerShell script.
      const psPath = tempFilePath.replace(/'/g, "''");

      const script = `
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
        if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
          $image = [System.Windows.Forms.Clipboard]::GetImage()
          $image.Save('${psPath}', [System.Drawing.Imaging.ImageFormat]::Png)
          Write-Output "success"
        }
      `;

      const { stdout } = await spawnAsync('powershell', [
        '-NoProfile',
        '-Command',
        script,
      ]);

      if (stdout.trim() === 'success') {
        try {
          const stats = await fs.stat(tempFilePath);
          if (stats.size > 0) {
            return tempFilePath;
          }
        } catch {
          // File doesn't exist
        }
      }
      return null;
    }

    // AppleScript clipboard classes to try, in order of preference.
    // macOS converts clipboard images to these formats (WEBP/HEIC/HEIF not supported by osascript).
    const formats = [
      { class: 'PNGf', extension: 'png' },
      { class: 'JPEG', extension: 'jpg' },
    ];

    for (const format of formats) {
      const tempFilePath = path.join(
        tempDir,
        `clipboard-${timestamp}.${format.extension}`,
      );

      // Try to save clipboard as this format
      const script = `
        try
          set imageData to the clipboard as «class ${format.class}»
          set fileRef to open for access POSIX file "${tempFilePath}" with write permission
          write imageData to fileRef
          close access fileRef
          return "success"
        on error errMsg
          try
            close access POSIX file "${tempFilePath}"
          end try
          return "error"
        end try
      `;

      const { stdout } = await spawnAsync('osascript', ['-e', script]);

      if (stdout.trim() === 'success') {
        // Verify the file was created and has content
        try {
          const stats = await fs.stat(tempFilePath);
          if (stats.size > 0) {
            return tempFilePath;
          }
        } catch (e) {
          // File doesn't exist, continue to next format
          debugLogger.debug('Clipboard image file not found:', tempFilePath, e);
        }
      }

      // Clean up failed attempt
      try {
        await fs.unlink(tempFilePath);
      } catch (e) {
        // Ignore cleanup errors
        debugLogger.debug('Failed to clean up temp file:', tempFilePath, e);
      }
    }

    // No format worked
    return null;
  } catch (error) {
    debugLogger.warn('Error saving clipboard image:', error);
    return null;
  }
}

/**
 * Cleans up old temporary clipboard image files
 * Removes files older than 1 hour
 * @param targetDir The target directory where temp files are stored
 */
export async function cleanupOldClipboardImages(
  targetDir: string,
): Promise<void> {
  try {
    const tempDir = await getProjectClipboardImagesDir(targetDir);
    const files = await fs.readdir(tempDir);
    const oneHourAgo = Date.now() - 60 * 60 * 1000;

    for (const file of files) {
      const ext = path.extname(file).toLowerCase();
      if (file.startsWith('clipboard-') && IMAGE_EXTENSIONS.includes(ext)) {
        const filePath = path.join(tempDir, file);
        const stats = await fs.stat(filePath);
        if (stats.mtimeMs < oneHourAgo) {
          await fs.unlink(filePath);
        }
      }
    }
  } catch (e) {
    // Ignore errors in cleanup
    debugLogger.debug('Failed to clean up old clipboard images:', e);
  }
}
/**
 * Splits a pasted text block up into escaped path segements if it's a legal
 * drag-and-drop string.
 *
 * There are multiple ways drag-and-drop paths might be escaped:
 *  - Bare (only if there are no special chars): /path/to/myfile.png
 *  - Wrapped in double quotes (Windows only): "/path/to/my file~!.png"
 *  - Escaped with backslashes (POSIX only): /path/to/my\ file~!.png
 *  - Wrapped in single quotes: '/path/to/my file~!.png'
 *
 * When wrapped in single quotes, actual single quotes in the filename are
 * escaped with "'\''". For example: '/path/to/my '\''fancy file'\''.png'
 *
 * When wrapped in double quotes, actual double quotes are not an issue becuase
 * windows doesn't allow them in filenames.
 *
 * On all systems, a single drag-and-drop may include both wrapped and bare
 * paths, so we need to handle both simultaneously.
 *
 * @param text
 * @returns An iterable of escaped paths
 */
export function* splitDragAndDropPaths(text: string): Generator<string> {
  let current = '';
  let mode: 'NORMAL' | 'DOUBLE' | 'SINGLE' = 'NORMAL';
  const isWindows = process.platform === 'win32';

  let i = 0;
  while (i < text.length) {
    const char = text[i];

    if (mode === 'NORMAL') {
      if (char === ' ') {
        if (current.length > 0) {
          yield current;
          current = '';
        }
      } else if (char === '"') {
        mode = 'DOUBLE';
      } else if (char === "'") {
        mode = 'SINGLE';
      } else if (char === '\\' && !isWindows) {
        // POSIX escape in normal mode
        if (i + 1 < text.length) {
          const next = text[i + 1];
          current += next;
          i++;
        }
      } else {
        current += char;
      }
    } else if (mode === 'DOUBLE') {
      if (char === '"') {
        mode = 'NORMAL';
      } else {
        current += char;
      }
    } else if (mode === 'SINGLE') {
      if (char === "'") {
        mode = 'NORMAL';
      } else {
        current += char;
      }
    }

    i++;
  }

  if (current.length > 0) {
    yield current;
  }
}

/**
 * Helper to validate if a path exists and is a file.
 */
function isValidFilePath(p: string): boolean {
  try {
    return PATH_PREFIX_PATTERN.test(p) && existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Processes pasted text containing file paths (like those from drag and drop),
 * adding @ prefix to valid paths and escaping them in a standard way.
 *
 * @param text The pasted text
 * @returns Processed string with @ prefixes or null if any paths are invalid
 */
export function parsePastedPaths(text: string): string | null {
  // First, check if the entire text is a single valid path
  if (isValidFilePath(text)) {
    return `@${escapePath(text)} `;
  }

  const validPaths = [];
  for (const segment of splitDragAndDropPaths(text)) {
    if (isValidFilePath(segment)) {
      validPaths.push(`@${escapePath(segment)}`);
    } else {
      return null; // If any segment is invalid, return null for the whole string
    }
  }
  if (validPaths.length === 0) {
    return null;
  }
  return validPaths.join(' ') + ' ';
}
