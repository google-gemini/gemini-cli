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
  let workingDir: string;
  let validatePathAccess: ReturnType<typeof vi.fn>;
  let filesystem: SdkAgentFilesystem;

  beforeEach(async () => {
    workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-fs-'));
    validatePathAccess = vi.fn().mockReturnValue(null);
    filesystem = new SdkAgentFilesystem({
      getWorkingDir: () => workingDir,
      validatePathAccess,
    } as unknown as Config);
  });

  afterEach(async () => {
    await fs.rm(workingDir, { recursive: true, force: true });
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

  it('returns null when the path policy denies a read', async () => {
    await fs.writeFile(path.join(workingDir, 'note.txt'), 'agent');
    validatePathAccess.mockReturnValue('denied');

    await expect(filesystem.readFile('note.txt')).resolves.toBeNull();
  });

  it('throws when the path policy denies a write', async () => {
    validatePathAccess.mockReturnValue('denied');

    await expect(filesystem.writeFile('note.txt', 'agent')).rejects.toThrow(
      'denied',
    );
    await expect(fs.stat(path.join(workingDir, 'note.txt'))).rejects.toThrow();
  });
});
