/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process');

describe('lint.js --yamllint', () => {
  const argv = process.argv;

  beforeEach(() => {
    vi.resetModules();
    process.argv = ['node', 'scripts/lint.js', '--yamllint'];
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error('exit ' + code);
    });
  });

  afterEach(() => {
    process.argv = argv;
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('passes tracked YAML paths as individual UTF-8 arguments', async () => {
    vi.mocked(execFileSync).mockReturnValueOnce(
      'nested/a & b.yml\0-配置.yaml\0',
    );
    await import('../lint.js');

    expect(execFileSync).toHaveBeenNthCalledWith(
      1,
      'git',
      ['ls-files', '-z', '--', '*.yaml', '*.yml'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
    );
    expect(execFileSync).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/yamllint(\.exe)?$/),
      ['--format', 'github', '--', 'nested/a & b.yml', '-配置.yaml'],
      expect.objectContaining({
        env: expect.objectContaining({ PYTHONUTF8: '1' }),
        stdio: 'inherit',
      }),
    );
  });

  it('does not start yamllint when no YAML files are tracked', async () => {
    vi.mocked(execFileSync).mockReturnValueOnce('');
    await import('../lint.js');
    expect(execFileSync).toHaveBeenCalledTimes(1);
  });

  it('reports a failed Git lookup even when Git exits without stderr', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('Command failed: git ls-files'), {
        status: 128,
      });
    });
    await expect(import('../lint.js')).rejects.toThrow('exit 1');
    expect(execFileSync).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      'Failed to list tracked YAML files:',
      'Command failed: git ls-files',
    );
  });

  it('does not repeat the command when yamllint reports a violation', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(execFileSync)
      .mockReturnValueOnce('broken.yml\0')
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('Invalid YAML'), { status: 1 });
      });
    await expect(import('../lint.js')).rejects.toThrow('exit 1');
    expect(report).not.toHaveBeenCalled();
  });

  it('reports the launch error when yamllint cannot start', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(execFileSync)
      .mockReturnValueOnce('config.yaml\0')
      .mockImplementationOnce(() => {
        throw new Error('spawnSync yamllint ENOENT');
      });
    await expect(import('../lint.js')).rejects.toThrow('exit 1');
    expect(report).toHaveBeenCalledWith('spawnSync yamllint ENOENT');
  });
});
