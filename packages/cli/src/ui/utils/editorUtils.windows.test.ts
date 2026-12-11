/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';

import { openFileInEditor } from './editorUtils.js';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

describe('openFileInEditor Windows path quoting', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(spawnSync).mockReturnValue({ status: 0 } as any);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('quotes a file path with spaces for a terminal editor', async () => {
    await openFileInEditor('C:\\Users\\Jane Doe\\prompt.md', null, undefined, 'vim');

    const args = vi.mocked(spawnSync).mock.calls[0]![1];
    expect(args).toContain('"C:\\Users\\Jane Doe\\prompt.md"');
  });

  it('quotes a file path with spaces for a GUI editor', async () => {
    const child = new EventEmitter();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(spawn).mockReturnValue(child as any);
    const promise = openFileInEditor(
      'C:\\Users\\Jane Doe\\prompt.md',
      null,
      undefined,
      'cursor',
    );
    child.emit('close', 0);
    await promise;

    const args = vi.mocked(spawn).mock.calls[0]![1];
    expect(args).toContain('"C:\\Users\\Jane Doe\\prompt.md"');
  });
});
