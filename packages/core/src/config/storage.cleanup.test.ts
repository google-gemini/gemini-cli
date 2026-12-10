/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { Storage } from './storage.js';

describe('cleanupOrphanedRegistryTemps', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-relay-registry-'));
    // Point the runtime dir at our sandbox via the documented env override.
    process.env['GEMINI_CLI_HOME'] = tmpRoot;
  });

  afterEach(async () => {
    delete process.env['GEMINI_CLI_HOME'];
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  async function makeTmp(name: string, ageHours: number) {
    const runtimeDir = Storage.getGlobalRuntimeDir();
    await fs.mkdir(runtimeDir, { recursive: true });
    const full = path.join(runtimeDir, name);
    await fs.writeFile(full, `{"projects":{}}`);
    const past = new Date(Date.now() - ageHours * 3600_000);
    await fs.utimes(full, past, past);
    return full;
  }

  it('removes projects.json.<uuid>.tmp files older than an hour', async () => {
    const old = await makeTmp(`projects.json.${randomUUID()}.tmp`, 2);
    await Storage.cleanupOrphanedRegistryTemps();
    await expect(fs.access(old)).rejects.toThrow();
  });

  it('keeps recent temp files (a concurrent writer may own them)', async () => {
    const fresh = await makeTmp(`projects.json.${randomUUID()}.tmp`, 0.01);
    await Storage.cleanupOrphanedRegistryTemps();
    await expect(fs.access(fresh)).resolves.toBeUndefined();
  });

  it('never touches the real registry or unrelated files', async () => {
    const runtimeDir = Storage.getGlobalRuntimeDir();
    await fs.mkdir(runtimeDir, { recursive: true });
    const registry = path.join(runtimeDir, 'projects.json');
    const other = path.join(runtimeDir, 'other.json.abc.tmp');
    await fs.writeFile(registry, '{"projects":{}}');
    await fs.writeFile(other, 'x');
    await Storage.cleanupOrphanedRegistryTemps();
    await expect(fs.access(registry)).resolves.toBeUndefined();
    await expect(fs.access(other)).resolves.toBeUndefined();
  });

  it('is a no-op when the runtime dir is missing', async () => {
    process.env['GEMINI_CLI_HOME'] = path.join(tmpRoot, 'does-not-exist');
    await expect(
      Storage.cleanupOrphanedRegistryTemps(),
    ).resolves.toBeUndefined();
  });
});
