/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import yargs from 'yargs';
import { GEMINI_DIR, debugLogger } from '@google/gemini-cli-core';
import { addCommand } from './add.js';
import { removeCommand } from './remove.js';

// The user settings path is resolved when the settings module is loaded, so the
// home directory has to be replaced before the imports above run.
const { tempDir, homeDir } = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const tempDir = realpathSync(
    mkdtempSync(join(tmpdir(), 'mcp-placeholders-')),
  );
  const homeDir = join(tempDir, 'home');
  process.env['GEMINI_CLI_HOME'] = homeDir;
  return { tempDir, homeDir };
});

vi.mock('../utils.js', () => ({
  exitCli: vi.fn(),
}));

vi.mock('../../config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(() => ({ isTrusted: true, source: undefined })),
  isFolderTrustEnabled: vi.fn(() => false),
}));

afterAll(() => {
  delete process.env['GEMINI_CLI_HOME'];
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe.each(['user', 'project'])(
  'environment placeholders in %s settings',
  (scope) => {
    const servers = {
      local: { command: 'node', env: { TOKEN: '$MCP_TEST_TOKEN' } },
      remote: {
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer ${MCP_TEST_TOKEN}' },
      },
    };
    let settingsPath: string;

    beforeEach(() => {
      const projectDir = path.join(tempDir, 'project');
      for (const dir of [homeDir, projectDir]) {
        fs.mkdirSync(path.join(dir, GEMINI_DIR), { recursive: true });
      }
      settingsPath = path.join(
        scope === 'user' ? homeDir : projectDir,
        GEMINI_DIR,
        'settings.json',
      );
      fs.writeFileSync(settingsPath, JSON.stringify({ mcpServers: servers }));

      vi.stubEnv('MCP_TEST_TOKEN', 'secret-value');
      vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
      vi.spyOn(debugLogger, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    const savedServers = () =>
      JSON.parse(fs.readFileSync(settingsPath, 'utf-8')).mcpServers;

    it('should keep them when adding a server', async () => {
      await yargs([])
        .command(addCommand)
        .parseAsync(`add --scope ${scope} other node server.js`);

      expect(savedServers()).toEqual({
        ...servers,
        other: { command: 'node', args: ['server.js'] },
      });
    });

    it('should keep them when removing a server', async () => {
      await yargs([])
        .command(removeCommand)
        .parseAsync(`remove --scope ${scope} local`);

      expect(savedServers()).toEqual({ remote: servers.remote });
    });
  },
);
