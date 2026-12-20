/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '@google/gemini-cli-core';
import { SdkAgentFilesystem } from './fs.js';

describe('SdkAgentFilesystem', () => {
  let root: string;
  let workingDir: string;
  let validatePathAccess: ReturnType<typeof vi.fn>;
  let filesystem: SdkAgentFilesystem;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-fs-'));
    workingDir = path.join(root, 'session');
    await fs.mkdir(workingDir);
    validatePathAccess = vi.fn().mockReturnValue(null);
    filesystem = new SdkAgentFilesystem({
      getWorkingDir: () => workingDir,
      validatePathAccess,
    } as unknown as Config);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('reads relative paths from the agent working directory', async () => {
    await fs.writeFile(path.join(workingDir, 'note.txt'), 'agent');
    validatePathAccess.mockImplementation((filePath: string) =>
      filePath === path.join(workingDir, 'note.txt') ? null : 'denied',
    );

    await expect(filesystem.readFile('note.txt')).resolves.toBe('agent');
  });

  it('writes relative paths to the agent working directory', async () => {
    validatePathAccess.mockImplementation((filePath: string) =>
      filePath === path.join(workingDir, 'note.txt') ? null : 'denied',
    );

    await filesystem.writeFile('note.txt', 'agent');

    await expect(
      fs.readFile(path.join(workingDir, 'note.txt'), 'utf-8'),
    ).resolves.toBe('agent');
    expect(validatePathAccess).toHaveBeenCalledWith(
      path.join(workingDir, 'note.txt'),
      'write',
    );
  });

  it('keeps already absolute paths unchanged', async () => {
    const file = path.join(root, 'absolute.txt');
    await filesystem.writeFile(file, 'contents');
    await expect(filesystem.readFile(file)).resolves.toBe('contents');
    expect(validatePathAccess).toHaveBeenCalledWith(file, 'write');
    expect(validatePathAccess).toHaveBeenCalledWith(file, 'read');
  });

  it('checks the resolved parent path before reading or writing', async () => {
    const relative = path.join('..', 'note.txt');
    const file = path.join(root, 'note.txt');
    await fs.writeFile(file, 'original');
    validatePathAccess.mockReturnValue('denied');

    await expect(filesystem.readFile(relative)).resolves.toBeNull();
    await expect(filesystem.writeFile(relative, 'updated')).rejects.toThrow(
      'denied',
    );
    expect(validatePathAccess).toHaveBeenCalledWith(file, 'read');
    expect(validatePathAccess).toHaveBeenCalledWith(file, 'write');
    await expect(fs.readFile(file, 'utf-8')).resolves.toBe('original');
  });
});
