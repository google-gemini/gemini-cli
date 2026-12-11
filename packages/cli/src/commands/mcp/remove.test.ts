/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  type Mock,
} from 'vitest';
import yargs, { type Argv } from 'yargs';
import {
  SettingScope,
  resetSettingsCacheForTesting,
  type LoadedSettings,
} from '../../config/settings.js';
import { removeCommand } from './remove.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { GEMINI_DIR, debugLogger } from '@google/gemini-cli-core';

// Set GEMINI_CLI_HOME before settings.ts evaluates USER_SETTINGS_PATH at import time.
const tempHomeDir = await vi.hoisted(async () => {
  const nodeFs = await import('node:fs');
  const nodeOs = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodeFs.mkdtempSync(
    nodePath.join(nodeOs.tmpdir(), 'mcp-remove-home-'),
  );
  vi.stubEnv('GEMINI_CLI_HOME', dir);
  return dir;
});

vi.mock('fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof fs>();
  return {
    ...actualFs,
    existsSync: vi.fn(actualFs.existsSync),
    readFileSync: vi.fn(actualFs.readFileSync),
    writeFileSync: vi.fn(actualFs.writeFileSync),
    mkdirSync: vi.fn(actualFs.mkdirSync),
  };
});

vi.mock('fs/promises', () => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock('../utils.js', () => ({
  exitCli: vi.fn(),
}));

vi.mock('../../config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(() => ({
    isTrusted: true,
    source: undefined,
  })),
  isFolderTrustEnabled: vi.fn(() => false),
}));

describe('mcp remove command', () => {
  describe('unit tests with mocks', () => {
    let parser: Argv;
    let mockSetValue: Mock;
    let mockSettings: Record<string, unknown>;

    beforeEach(async () => {
      vi.resetAllMocks();

      mockSetValue = vi.fn();
      mockSettings = {
        mcpServers: {
          'test-server': {
            command: 'echo "hello"',
          },
        },
      };

      vi.spyOn(
        await import('../../config/settings.js'),
        'loadSettings',
      ).mockReturnValue({
        forScope: () => ({
          settings: mockSettings,
          originalSettings: structuredClone(mockSettings),
        }),
        setValue: mockSetValue,
        workspace: { path: '/path/to/project' },
        user: { path: '/home/user' },
      } as unknown as LoadedSettings);

      const yargsInstance = yargs([]).command(removeCommand);
      parser = yargsInstance;
    });

    it('should remove a server from project settings', async () => {
      await parser.parseAsync('remove test-server');

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'mcpServers',
        {},
        {},
      );
    });

    it('should pass raw originalSettings mcpServers as fourth arg without mutating live settings', async () => {
      const liveResolvedServers = {
        'test-server': { command: 'echo "hello"' },
        'other-server': {
          command: 'node',
          env: { API_KEY: 'expanded-secret' },
        },
      };
      const liveOriginalServers = {
        'test-server': { command: 'echo "hello"' },
        'other-server': {
          command: 'node',
          env: { API_KEY: '$MY_VAR' },
        },
      };
      vi.spyOn(
        await import('../../config/settings.js'),
        'loadSettings',
      ).mockReturnValue({
        forScope: () => ({
          settings: { mcpServers: liveResolvedServers },
          originalSettings: { mcpServers: liveOriginalServers },
        }),
        setValue: mockSetValue,
        workspace: { path: '/path/to/project' },
        user: { path: '/home/user' },
      } as unknown as LoadedSettings);

      await parser.parseAsync('remove test-server');

      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'mcpServers',
        {
          'other-server': {
            command: 'node',
            env: { API_KEY: 'expanded-secret' },
          },
        },
        {
          'other-server': {
            command: 'node',
            env: { API_KEY: '$MY_VAR' },
          },
        },
      );
      expect(liveResolvedServers).toHaveProperty('test-server');
      expect(liveOriginalServers).toHaveProperty('test-server');
    });

    it('should show a message if server not found', async () => {
      const debugLogSpy = vi
        .spyOn(debugLogger, 'log')
        .mockImplementation(() => {});
      await parser.parseAsync('remove non-existent-server');

      expect(mockSetValue).not.toHaveBeenCalled();
      expect(debugLogSpy).toHaveBeenCalledWith(
        'Server "non-existent-server" not found in project settings.',
      );
      debugLogSpy.mockRestore();
    });

    it('should show home directory error when removing from project scope in home directory', async () => {
      vi.spyOn(
        await import('../../config/settings.js'),
        'loadSettings',
      ).mockReturnValue({
        forScope: () => ({
          settings: mockSettings,
          originalSettings: structuredClone(mockSettings),
          readOnly: true,
        }),
        setValue: mockSetValue,
        workspace: { path: '', readOnly: true },
        user: { path: '/home/user/.gemini/settings.json', readOnly: false },
      } as unknown as LoadedSettings);

      const debugErrorSpy = vi
        .spyOn(debugLogger, 'error')
        .mockImplementation(() => {});
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as (code?: number | string | null) => never);

      try {
        await expect(parser.parseAsync('remove test-server')).rejects.toThrow(
          'process.exit called',
        );

        expect(debugErrorSpy).toHaveBeenCalledWith(
          'Error: Please use --scope user to edit settings in the home directory.',
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(mockSetValue).not.toHaveBeenCalled();
      } finally {
        debugErrorSpy.mockRestore();
        mockProcessExit.mockRestore();
      }
    });
  });

  describe('integration tests with real file I/O', () => {
    let tempDir: string;
    let settingsDir: string;
    let settingsPath: string;
    let parser: Argv;
    let cwdSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.resetAllMocks();
      vi.restoreAllMocks();

      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-remove-test-'));
      settingsDir = path.join(tempDir, GEMINI_DIR);
      settingsPath = path.join(settingsDir, 'settings.json');
      fs.mkdirSync(settingsDir, { recursive: true });

      cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tempDir);

      parser = yargs([]).command(removeCommand);
    });

    afterEach(() => {
      cwdSpy.mockRestore();

      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should actually remove a server from the settings file', async () => {
      const originalContent = `{
        "mcpServers": {
          "server-to-keep": {
            "command": "node",
            "args": ["keep.js"]
          },
          "server-to-remove": {
            "command": "node",
            "args": ["remove.js"]
          }
        }
      }`;
      fs.writeFileSync(settingsPath, originalContent, 'utf-8');

      const debugLogSpy = vi
        .spyOn(debugLogger, 'log')
        .mockImplementation(() => {});
      await parser.parseAsync('remove server-to-remove');

      const updatedContent = fs.readFileSync(settingsPath, 'utf-8');
      expect(updatedContent).toContain('"server-to-keep"');
      expect(updatedContent).not.toContain('"server-to-remove"');

      expect(debugLogSpy).toHaveBeenCalledWith(
        'Server "server-to-remove" removed from project settings.',
      );

      debugLogSpy.mockRestore();
    });

    it('should preserve comments when removing a server', async () => {
      const originalContent = `{
        "mcpServers": {
          // Server to keep
          "context7": {
            "command": "node",
            "args": ["server.js"]
          },
          // Server to remove
          "oldServer": {
            "command": "old",
            "args": ["old.js"]
          }
        }
      }`;
      fs.writeFileSync(settingsPath, originalContent, 'utf-8');

      const debugLogSpy = vi
        .spyOn(debugLogger, 'log')
        .mockImplementation(() => {});
      await parser.parseAsync('remove oldServer');

      const updatedContent = fs.readFileSync(settingsPath, 'utf-8');
      expect(updatedContent).toContain('// Server to keep');
      expect(updatedContent).toContain('"context7"');
      expect(updatedContent).not.toContain('"oldServer"');
      expect(updatedContent).toContain('// Server to remove');

      debugLogSpy.mockRestore();
    });

    it('should handle removing the only server', async () => {
      const originalContent = `{
        "mcpServers": {
          "only-server": {
            "command": "node",
            "args": ["server.js"]
          }
        }
      }`;
      fs.writeFileSync(settingsPath, originalContent, 'utf-8');

      const debugLogSpy = vi
        .spyOn(debugLogger, 'log')
        .mockImplementation(() => {});
      await parser.parseAsync('remove only-server');

      const updatedContent = fs.readFileSync(settingsPath, 'utf-8');
      expect(updatedContent).toContain('"mcpServers"');
      expect(updatedContent).not.toContain('"only-server"');
      expect(updatedContent).toMatch(/"mcpServers"\s*:\s*\{\s*\}/);

      debugLogSpy.mockRestore();
    });

    it('should preserve other settings when removing a server', async () => {
      // Create settings file with other settings
      // Note: "model" will be migrated to "model": { "name": ... } format
      const originalContent = `{
        "model": {
          "name": "gemini-2.5-pro"
        },
        "mcpServers": {
          "server1": {
            "command": "node",
            "args": ["s1.js"]
          },
          "server2": {
            "command": "node",
            "args": ["s2.js"]
          }
        },
        "ui": {
          "theme": "dark"
        }
      }`;
      fs.writeFileSync(settingsPath, originalContent, 'utf-8');

      const debugLogSpy = vi
        .spyOn(debugLogger, 'log')
        .mockImplementation(() => {});
      await parser.parseAsync('remove server1');

      const updatedContent = fs.readFileSync(settingsPath, 'utf-8');
      expect(updatedContent).toContain('"model"');
      expect(updatedContent).toContain('"gemini-2.5-pro"');
      expect(updatedContent).toContain('"server2"');
      expect(updatedContent).toContain('"ui"');
      expect(updatedContent).toContain('"theme": "dark"');
      expect(updatedContent).not.toContain('"server1"');

      debugLogSpy.mockRestore();
    });

    it('should abort with an error and not modify settings.json when workspace is untrusted', async () => {
      const trustedFolders = await import('../../config/trustedFolders.js');
      vi.mocked(trustedFolders.isWorkspaceTrusted).mockReturnValueOnce({
        isTrusted: false,
        source: 'file',
      });

      const originalContent = `{
        "ui": {
          "theme": "dark"
        },
        "mcpServers": {
          "server1": {
            "command": "node",
            "args": ["s1.js"]
          }
        }
      }`;
      fs.writeFileSync(settingsPath, originalContent, 'utf-8');

      const debugErrorSpy = vi
        .spyOn(debugLogger, 'error')
        .mockImplementation(() => {});
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as (code?: number | string | null) => never);

      try {
        await expect(parser.parseAsync('remove server1')).rejects.toThrow(
          'process.exit called',
        );

        expect(debugErrorSpy).toHaveBeenCalledWith(
          'Error: Cannot modify settings in an untrusted workspace. To enable this, verify the source of the repository and set GEMINI_CLI_TRUST_WORKSPACE=true or move your configuration to the global settings file.',
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(originalContent);
      } finally {
        debugErrorSpy.mockRestore();
        mockProcessExit.mockRestore();
      }
    });

    it('should preserve env var placeholders of other MCP servers when removing a server from project settings', async () => {
      const SECRET_VALUE = 'super-secret-api-token-30682';
      vi.stubEnv('MY_VAR', SECRET_VALUE);

      const seededSettings = {
        mcpServers: {
          'env-server': {
            command: 'node',
            args: ['env-server.js'],
            env: {
              API_KEY: '$MY_VAR',
            },
          },
          'http-server': {
            url: 'https://example.com/mcp',
            type: 'http',
            headers: {
              Authorization: 'Bearer ${MY_VAR}',
            },
          },
          'server-to-remove': {
            command: 'node',
            args: ['remove.js'],
          },
        },
      };
      fs.writeFileSync(
        settingsPath,
        JSON.stringify(seededSettings, null, 2),
        'utf-8',
      );

      await parser.parseAsync('remove server-to-remove');

      const rawOnDisk = fs.readFileSync(settingsPath, 'utf-8');
      expect(rawOnDisk).not.toContain(SECRET_VALUE);

      const parsed = JSON.parse(rawOnDisk);
      expect(parsed.mcpServers['server-to-remove']).toBeUndefined();
      expect(parsed.mcpServers['env-server'].env.API_KEY).toBe('$MY_VAR');
      expect(parsed.mcpServers['http-server'].headers.Authorization).toBe(
        'Bearer ${MY_VAR}',
      );
    });
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    if (fs.existsSync(tempHomeDir)) {
      fs.rmSync(tempHomeDir, { recursive: true, force: true });
    }
  });

  describe('integration tests with real file I/O (user scope)', () => {
    const SECRET_VALUE = 'super-secret-api-token-30682';
    let tempWorkspaceDir: string;
    let userSettingsPath: string;
    let cwdSpy: ReturnType<typeof vi.spyOn>;
    let realParser: Argv;

    beforeEach(() => {
      vi.resetAllMocks();
      vi.restoreAllMocks();
      resetSettingsCacheForTesting();

      tempWorkspaceDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'mcp-remove-workspace-'),
      );
      const userSettingsDir = path.join(tempHomeDir, GEMINI_DIR);
      fs.mkdirSync(userSettingsDir, { recursive: true });
      userSettingsPath = path.join(userSettingsDir, 'settings.json');
      if (fs.existsSync(userSettingsPath)) {
        fs.rmSync(userSettingsPath, { force: true });
      }

      vi.stubEnv('GEMINI_CLI_HOME', tempHomeDir);
      vi.stubEnv('MY_VAR', SECRET_VALUE);
      cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tempWorkspaceDir);
      realParser = yargs([]).command(removeCommand);
    });

    afterEach(() => {
      cwdSpy.mockRestore();
      vi.unstubAllEnvs();
      resetSettingsCacheForTesting();

      if (fs.existsSync(userSettingsPath)) {
        fs.rmSync(userSettingsPath, { force: true });
      }
      if (fs.existsSync(tempWorkspaceDir)) {
        fs.rmSync(tempWorkspaceDir, { recursive: true, force: true });
      }
    });

    it('should preserve env var placeholders of remaining MCP server when removing another server from user settings', async () => {
      const seededSettings = {
        mcpServers: {
          'env-server': {
            command: 'node',
            args: ['env-server.js'],
            env: {
              API_KEY: '$MY_VAR',
            },
          },
          'http-server': {
            url: 'https://example.com/mcp',
            type: 'http',
            headers: {
              Authorization: 'Bearer ${MY_VAR}',
            },
          },
        },
      };
      fs.writeFileSync(
        userSettingsPath,
        JSON.stringify(seededSettings, null, 2),
        'utf-8',
      );

      await realParser.parseAsync('remove --scope user env-server');

      const rawOnDisk = fs.readFileSync(userSettingsPath, 'utf-8');
      expect(rawOnDisk).not.toContain(SECRET_VALUE);

      const parsed = JSON.parse(rawOnDisk);
      expect(parsed.mcpServers['env-server']).toBeUndefined();
      expect(parsed.mcpServers['http-server'].headers.Authorization).toBe(
        'Bearer ${MY_VAR}',
      );
    });

    it('should preserve $MY_VAR placeholder when removing the ${MY_VAR} server from user settings', async () => {
      const seededSettings = {
        mcpServers: {
          'env-server': {
            command: 'node',
            args: ['env-server.js'],
            env: {
              API_KEY: '$MY_VAR',
            },
          },
          'http-server': {
            url: 'https://example.com/mcp',
            type: 'http',
            headers: {
              Authorization: 'Bearer ${MY_VAR}',
            },
          },
        },
      };
      fs.writeFileSync(
        userSettingsPath,
        JSON.stringify(seededSettings, null, 2),
        'utf-8',
      );

      await realParser.parseAsync('remove --scope user http-server');

      const rawOnDisk = fs.readFileSync(userSettingsPath, 'utf-8');
      expect(rawOnDisk).not.toContain(SECRET_VALUE);

      const parsed = JSON.parse(rawOnDisk);
      expect(parsed.mcpServers['http-server']).toBeUndefined();
      expect(parsed.mcpServers['env-server'].env.API_KEY).toBe('$MY_VAR');
    });
  });
});
