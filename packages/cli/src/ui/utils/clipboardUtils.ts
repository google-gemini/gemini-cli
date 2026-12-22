/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  debugLogger,
  spawnAsync,
  escapePath,
  Storage,
  MAX_FILE_SIZE_MB,
} from '@google/gemini-cli-core';
import { convertBmpToPng, MAX_BMP_BYTES, PNG_SIGNATURE } from './bmpToPng.js';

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

/** Matches strings that start with a path prefix (/, ~, ., Windows drive letter, or UNC path) */
const PATH_PREFIX_PATTERN = /^([/~.]|[a-zA-Z]:|\\\\)/;

type LinuxClipboardTool = 'wl-paste' | 'xclip';
const MAX_IMAGE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;
const LIST_TIMEOUT_MS = 3_000;
const READ_TIMEOUT_MS = 5_000;
const SAVE_TIMEOUT_MS = 10_000;

function getLinuxClipboardTools(): LinuxClipboardTool[] {
  const session = process.env['XDG_SESSION_TYPE']?.trim().toLowerCase();
  const wayland =
    session === 'wayland' || Boolean(process.env['WAYLAND_DISPLAY']);
  const x11 = session === 'x11' || Boolean(process.env['DISPLAY']);
  const tools: LinuxClipboardTool[] = [];
  if (wayland) tools.push('wl-paste');
  if (x11) tools.push('xclip');
  return session === 'x11' ? tools.reverse() : tools;
}

// Capture binary stdout without shell interpolation, and bound time and memory.
function readClipboardCommand(
  tool: LinuxClipboardTool,
  args: string[],
  maxBuffer: number,
  timeout: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      tool,
      args,
      { encoding: 'buffer', maxBuffer, timeout, killSignal: 'SIGKILL' },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

async function listClipboardTargets(
  tool: LinuxClipboardTool,
  timeout = LIST_TIMEOUT_MS,
): Promise<string[] | null> {
  const args =
    tool === 'wl-paste'
      ? ['--list-types']
      : ['-selection', 'clipboard', '-t', 'TARGETS', '-o'];
  try {
    const output = await readClipboardCommand(tool, args, 64 * 1024, timeout);
    return output
      .toString('utf8')
      .split(/\r?\n/)
      .map((target) => target.trim());
  } catch (error) {
    debugLogger.debug(`Failed to list clipboard targets with ${tool}:`, error);
    return null;
  }
}

function isImageTarget(target: string): boolean {
  return target.toLowerCase().startsWith('image/');
}

/**
 * Checks if the system clipboard contains an image (macOS, Windows, and Linux)
 * @returns true if clipboard contains an image
 */
export async function clipboardHasImage(): Promise<boolean> {
  if (process.platform === 'linux') {
    for (const tool of getLinuxClipboardTools()) {
      const targets = await listClipboardTargets(tool);
      if (targets !== null) return targets.some(isImageTarget);
    }
    return false;
  }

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
  tempDir: string,
): Promise<string | null> {
  const deadline = performance.now() + SAVE_TIMEOUT_MS;
  const remaining = () => Math.ceil(deadline - performance.now());
  for (const tool of getLinuxClipboardTools()) {
    const listTimeout = Math.min(LIST_TIMEOUT_MS, remaining());
    if (listTimeout <= 0) break;
    const targets = await listClipboardTargets(tool, listTimeout);
    if (targets === null) continue;
    // A successful text-only selection is authoritative. Reading an image from
    // another display in that case could paste stale clipboard content.
    if (!targets.some(isImageTarget)) return null;

    for (const format of [
      'image/png',
      'image/bmp',
      'image/x-bmp',
      'image/x-ms-bmp',
      'image/x-win-bitmap',
    ]) {
      const target = targets.find(
        (value) => value.split(';', 1)[0].trim().toLowerCase() === format,
      );
      if (!target) continue;
      const readTimeout = Math.min(READ_TIMEOUT_MS, remaining());
      if (readTimeout <= 0) return null;
      const args =
        tool === 'wl-paste'
          ? ['--no-newline', '--type', target]
          : ['-selection', 'clipboard', '-t', target, '-o'];
      try {
        const isBmp = format !== 'image/png';
        const data = await readClipboardCommand(
          tool,
          args,
          isBmp ? MAX_BMP_BYTES : MAX_IMAGE_BYTES,
          readTimeout,
        );
        const png = isBmp ? await convertBmpToPng(data) : data;
        if (
          remaining() <= 0 ||
          png.length > MAX_IMAGE_BYTES ||
          !png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
        )
          continue;
        const destination = path.join(
          tempDir,
          `clipboard-${Date.now()}-${randomUUID()}.png`,
        );
        const file = await fs.open(destination, 'wx');
        try {
          await file.writeFile(png);
          await file.close();
          return destination;
        } catch (error) {
          await file.close().catch(() => {});
          await fs.unlink(destination).catch(() => {});
          throw error;
        }
      } catch (error) {
        debugLogger.debug(
          `Failed to save clipboard ${target} with ${tool}:`,
          error,
        );
      }
    }
  }
  return null;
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
 * @returns The path to the saved image file, or null if no image or error
 */
export async function saveClipboardImage(
  targetDir: string,
): Promise<string | null> {
  try {
    const tempDir = await getProjectClipboardImagesDir(targetDir);
    await fs.mkdir(tempDir, { recursive: true });

    // Generate a unique filename with timestamp
    const timestamp = new Date().getTime();

    if (process.platform === 'linux') {
      return await saveLinuxClipboardImage(tempDir);
    }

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
