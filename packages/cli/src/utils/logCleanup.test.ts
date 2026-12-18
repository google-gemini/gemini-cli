/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';
import {
  promises as fs,
  type PathLike,
  type Dirent,
  type Stats,
} from 'node:fs';
import * as path from 'node:path';
import { ShellExecutionService } from '@google/gemini-cli-core';
import { cleanupBackgroundLogs, cleanupErrorReports } from './logCleanup.js';

vi.mock('@google/gemini-cli-core', () => ({
  ShellExecutionService: {
    getLogDir: vi.fn().mockReturnValue('/tmp/gemini/tmp/background-processes'),
    isBackgroundLogActive: vi.fn().mockReturnValue(false),
  },
  getErrorReportsDir: vi.fn().mockReturnValue('/tmp/gemini/tmp/error-reports'),
  debugLogger: {
    debug: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('node:fs', () => ({
  promises: {
    access: vi.fn(),
    readdir: vi.fn(),
    stat: vi.fn(),
    unlink: vi.fn(),
  },
}));

describe('logCleanup', () => {
  const logDir = '/tmp/gemini/tmp/background-processes';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should skip cleanup if the directory does not exist', async () => {
    vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'));

    await cleanupBackgroundLogs();

    expect(fs.access).toHaveBeenCalledWith(logDir);
    expect(fs.readdir).not.toHaveBeenCalled();
  });

  it('should skip cleanup if the directory is empty', async () => {
    vi.mocked(fs.access).mockResolvedValue(undefined);
    vi.mocked(fs.readdir).mockResolvedValue([]);

    await cleanupBackgroundLogs();

    expect(fs.readdir).toHaveBeenCalledWith(logDir, { withFileTypes: true });
    expect(fs.unlink).not.toHaveBeenCalled();
  });

  it('should delete expired logs and preserve recent and active logs', async () => {
    const now = Date.now();
    const oldTime = now - 8 * 24 * 60 * 60 * 1000; // 8 days ago
    const newTime = now - 1 * 24 * 60 * 60 * 1000; // 1 day ago

    const oldLog =
      'background-123-456-00000000-0000-4000-8000-000000000001.log';
    const newLog =
      'background-123-456-00000000-0000-4000-8000-000000000002.log';
    const activeLog =
      'background-123-456-00000000-0000-4000-8000-000000000003.log';
    const legacyLog = 'background-123.log';
    const entries = [
      { name: oldLog, isFile: () => true },
      { name: newLog, isFile: () => true },
      { name: activeLog, isFile: () => true },
      { name: `${activeLog}.active`, isFile: () => true },
      { name: `${oldLog}.active`, isFile: () => true },
      { name: legacyLog, isFile: () => true },
      { name: 'not-a-log.txt', isFile: () => true },
      { name: 'some-dir', isFile: () => false },
    ] as Dirent[];

    vi.mocked(fs.access).mockResolvedValue(undefined);
    vi.mocked(
      fs.readdir as (
        path: PathLike,
        options: { withFileTypes: true },
      ) => Promise<Dirent[]>,
    ).mockResolvedValue(entries);
    vi.mocked(fs.stat).mockImplementation((filePath: PathLike) => {
      const name = path.basename(filePath.toString());
      return Promise.resolve({
        mtime: new Date(name === newLog ? newTime : oldTime),
      } as Stats);
    });
    vi.mocked(ShellExecutionService.isBackgroundLogActive).mockImplementation(
      (filePath) => filePath === path.join(logDir, activeLog),
    );
    vi.mocked(fs.unlink).mockResolvedValue(undefined);

    await cleanupBackgroundLogs();

    expect(fs.unlink).toHaveBeenCalledTimes(3);
    expect(fs.unlink).toHaveBeenCalledWith(path.join(logDir, oldLog));
    expect(fs.unlink).toHaveBeenCalledWith(
      path.join(logDir, `${oldLog}.active`),
    );
    expect(fs.unlink).toHaveBeenCalledWith(path.join(logDir, legacyLog));
    expect(fs.unlink).not.toHaveBeenCalledWith(path.join(logDir, newLog));
    expect(fs.unlink).not.toHaveBeenCalledWith(path.join(logDir, activeLog));
    expect(fs.unlink).not.toHaveBeenCalledWith(
      path.join(logDir, `${activeLog}.active`),
    );
  });

  it('should handle errors during file deletion gracefully', async () => {
    const now = Date.now();
    const oldTime = now - 8 * 24 * 60 * 60 * 1000;

    const entries = [{ name: 'old.log', isFile: () => true }];

    vi.mocked(fs.access).mockResolvedValue(undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(fs.readdir).mockResolvedValue(entries as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(fs.stat).mockResolvedValue({ mtime: new Date(oldTime) } as any);
    vi.mocked(fs.unlink).mockRejectedValue(new Error('Permission denied'));

    await expect(cleanupBackgroundLogs()).resolves.not.toThrow();
    expect(fs.unlink).toHaveBeenCalled();
  });

  it('should delete error reports older than 7 days', async () => {
    const reportsDir = '/tmp/gemini/tmp/error-reports';
    const now = Date.now();
    const oldTime = now - 8 * 24 * 60 * 60 * 1000;
    const newTime = now - 1 * 24 * 60 * 60 * 1000;

    const entries = [
      { name: 'gemini-client-error-old.json', isFile: () => true },
      { name: 'gemini-client-error-new.json', isFile: () => true },
      { name: 'unrelated.json', isFile: () => true },
    ] as Dirent[];

    vi.mocked(fs.access).mockResolvedValue(undefined);
    vi.mocked(
      fs.readdir as (
        path: PathLike,
        options: { withFileTypes: true },
      ) => Promise<Dirent[]>,
    ).mockResolvedValue(entries);
    vi.mocked(fs.stat).mockImplementation((filePath: PathLike) =>
      Promise.resolve({
        mtime: new Date(
          filePath.toString().endsWith('new.json') ? newTime : oldTime,
        ),
      } as Stats),
    );
    vi.mocked(fs.unlink).mockResolvedValue(undefined);

    await cleanupErrorReports();

    expect(fs.readdir).toHaveBeenCalledWith(reportsDir, {
      withFileTypes: true,
    });
    expect(fs.unlink).toHaveBeenCalledTimes(1);
    expect(fs.unlink).toHaveBeenCalledWith(
      path.join(reportsDir, 'gemini-client-error-old.json'),
    );
  });
});
