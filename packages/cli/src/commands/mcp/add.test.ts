/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  afterAll,
  type Mock,
  type MockInstance,
} from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import yargs, { type Argv } from 'yargs';
import { addCommand } from './add.js';
import * as settingsModule from '../../config/settings.js';
import {
  SettingScope,
  resetSettingsCacheForTesting,
  type LoadedSettings,
} from '../../config/settings.js';
import { GEMINI_DIR, debugLogger } from '@google/gemini-cli-core';

// Set GEMINI_CLI_HOME before settings.ts evaluates USER_SETTINGS_PATH at import time.
const tempHomeDir = await vi.hoisted(async () => {
  const nodeFs = await import('node:fs');
  const nodeOs = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodeFs.mkdtempSync(
    nodePath.join(nodeOs.tmpdir(), 'mcp-add-home-'),
  );
  vi.stubEnv('GEMINI_CLI_HOME', dir);
  return dir;
});

vi.mock('../utils.js', () => ({
  exitCli: vi.fn(),
}));

vi.mock('fs/promises', () => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
}));

describe('mcp add command', () => {
  let parser: Argv;
  let mockSetValue: Mock;
  let mockConsoleError: Mock;
  let debugLoggerErrorSpy: MockInstance;
  let mockedLoadSettings: MockInstance;

  beforeEach(() => {
    vi.resetAllMocks();
    const yargsInstance = yargs([]).command(addCommand);
    parser = yargsInstance;
    mockSetValue = vi.fn();
    mockConsoleError = vi.fn();
    debugLoggerErrorSpy = vi
      .spyOn(debugLogger, 'error')
      .mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(mockConsoleError);
    mockedLoadSettings = vi
      .spyOn(settingsModule, 'loadSettings')
      .mockReturnValue({
        forScope: () => ({ settings: {}, originalSettings: {} }),
        setValue: mockSetValue,
        workspace: { path: '/path/to/project' },
        user: { path: '/home/user' },
      } as unknown as LoadedSettings);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should add a stdio server to project settings', async () => {
    await parser.parseAsync(
      'add -e FOO=bar my-server /path/to/server arg1 arg2',
    );

    const expected = {
      'my-server': {
        command: '/path/to/server',
        args: ['arg1', 'arg2'],
        env: { FOO: 'bar' },
      },
    };
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcpServers',
      expected,
      expected,
    );
  });

  it('should handle multiple env vars before positional args', async () => {
    await parser.parseAsync(
      'add -e FOO=bar -e BAZ=qux my-server /path/to/server',
    );

    const expected = {
      'my-server': {
        command: '/path/to/server',
        args: [],
        env: { FOO: 'bar', BAZ: 'qux' },
      },
    };
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcpServers',
      expected,
      expected,
    );
  });

  it('should add an sse server to user settings', async () => {
    await parser.parseAsync(
      'add --transport sse --scope user -H "X-API-Key: your-key" sse-server https://example.com/sse-endpoint',
    );

    const expected = {
      'sse-server': {
        url: 'https://example.com/sse-endpoint',
        type: 'sse',
        headers: { 'X-API-Key': 'your-key' },
      },
    };
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      expected,
      expected,
    );
  });

  it('should add an http server to project settings', async () => {
    await parser.parseAsync(
      'add --transport http -H "Authorization: Bearer your-token" http-server https://example.com/mcp',
    );

    const expected = {
      'http-server': {
        url: 'https://example.com/mcp',
        type: 'http',
        headers: { Authorization: 'Bearer your-token' },
      },
    };
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcpServers',
      expected,
      expected,
    );
  });

  it('should add an sse server using --type alias', async () => {
    await parser.parseAsync(
      'add --type sse --scope user -H "X-API-Key: your-key" sse-server https://example.com/sse',
    );

    const expected = {
      'sse-server': {
        url: 'https://example.com/sse',
        type: 'sse',
        headers: { 'X-API-Key': 'your-key' },
      },
    };
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.User,
      'mcpServers',
      expected,
      expected,
    );
  });

  it('should add an http server using --type alias', async () => {
    await parser.parseAsync(
      'add --type http -H "Authorization: Bearer your-token" http-server https://example.com/mcp',
    );

    const expected = {
      'http-server': {
        url: 'https://example.com/mcp',
        type: 'http',
        headers: { Authorization: 'Bearer your-token' },
      },
    };
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcpServers',
      expected,
      expected,
    );
  });

  it('should handle MCP server args with -- separator', async () => {
    await parser.parseAsync(
      'add my-server npx -- -y http://example.com/some-package',
    );

    const expected = {
      'my-server': {
        command: 'npx',
        args: ['-y', 'http://example.com/some-package'],
      },
    };
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcpServers',
      expected,
      expected,
    );
  });

  it('should handle unknown options as MCP server args', async () => {
    await parser.parseAsync(
      'add test-server npx -y http://example.com/some-package',
    );

    const expected = {
      'test-server': {
        command: 'npx',
        args: ['-y', 'http://example.com/some-package'],
      },
    };
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcpServers',
      expected,
      expected,
    );
  });

  it('should pass raw originalSettings mcpServers as fourth arg without mutating live settings', async () => {
    const liveResolvedServers = {
      existing: { command: 'node', env: { TOKEN: 'expanded-secret' } },
    };
    const liveOriginalServers = {
      existing: { command: 'node', env: { TOKEN: '$MY_VAR' } },
    };
    mockedLoadSettings.mockReturnValue({
      forScope: () => ({
        settings: { mcpServers: liveResolvedServers },
        originalSettings: { mcpServers: liveOriginalServers },
      }),
      setValue: mockSetValue,
      workspace: { path: '/path/to/project' },
      user: { path: '/home/user' },
    } as unknown as LoadedSettings);

    await parser.parseAsync('add new-server node new.js');

    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcpServers',
      {
        existing: { command: 'node', env: { TOKEN: 'expanded-secret' } },
        'new-server': { command: 'node', args: ['new.js'] },
      },
      {
        existing: { command: 'node', env: { TOKEN: '$MY_VAR' } },
        'new-server': { command: 'node', args: ['new.js'] },
      },
    );
    expect(liveResolvedServers).not.toHaveProperty('new-server');
    expect(liveOriginalServers).not.toHaveProperty('new-server');
  });

  describe('when handling scope and directory', () => {
    const serverName = 'test-server';
    const command = 'echo';

    const setupMocks = (cwd: string, workspacePath: string) => {
      vi.spyOn(process, 'cwd').mockReturnValue(cwd);
      mockedLoadSettings.mockReturnValue({
        forScope: () => ({ settings: {}, originalSettings: {} }),
        setValue: mockSetValue,
        workspace: { path: workspacePath },
        user: { path: '/home/user' },
      } as unknown as LoadedSettings);
    };

    describe('when in a project directory', () => {
      beforeEach(() => {
        setupMocks('/path/to/project', '/path/to/project');
      });

      it('should use project scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.Workspace,
          'mcpServers',
          expect.any(Object),
          expect.any(Object),
        );
      });

      it('should use project scope when --scope=project is used', async () => {
        await parser.parseAsync(`add --scope project ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.Workspace,
          'mcpServers',
          expect.any(Object),
          expect.any(Object),
        );
      });

      it('should use user scope when --scope=user is used', async () => {
        await parser.parseAsync(`add --scope user ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
          expect.any(Object),
        );
      });
    });

    describe('when in a subdirectory of a project', () => {
      beforeEach(() => {
        setupMocks('/path/to/project/subdir', '/path/to/project');
      });

      it('should use project scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.Workspace,
          'mcpServers',
          expect.any(Object),
          expect.any(Object),
        );
      });
    });

    describe('when in the home directory', () => {
      beforeEach(() => {
        setupMocks('/home/user', '/home/user');
      });

      it('should show an error by default', async () => {
        const mockProcessExit = vi
          .spyOn(process, 'exit')
          .mockImplementation((() => {
            throw new Error('process.exit called');
          }) as (code?: number | string | null) => never);

        await expect(
          parser.parseAsync(`add ${serverName} ${command}`),
        ).rejects.toThrow('process.exit called');

        expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
          'Error: Please use --scope user to edit settings in the home directory.',
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(mockSetValue).not.toHaveBeenCalled();
      });

      it('should show an error when --scope=project is used explicitly', async () => {
        const mockProcessExit = vi
          .spyOn(process, 'exit')
          .mockImplementation((() => {
            throw new Error('process.exit called');
          }) as (code?: number | string | null) => never);

        await expect(
          parser.parseAsync(`add --scope project ${serverName} ${command}`),
        ).rejects.toThrow('process.exit called');

        expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
          'Error: Please use --scope user to edit settings in the home directory.',
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(mockSetValue).not.toHaveBeenCalled();
      });

      it('should use user scope when --scope=user is used', async () => {
        await parser.parseAsync(`add --scope user ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.User,
          'mcpServers',
          expect.any(Object),
          expect.any(Object),
        );
        expect(debugLoggerErrorSpy).not.toHaveBeenCalled();
      });

      it('should show home directory error when workspace.path is empty string and readOnly is true', async () => {
        mockedLoadSettings.mockReturnValue({
          forScope: () => ({
            settings: {},
            originalSettings: {},
            readOnly: true,
          }),
          setValue: mockSetValue,
          workspace: { path: '', readOnly: true },
          user: { path: '/home/user/.gemini/settings.json', readOnly: false },
        } as unknown as LoadedSettings);

        const mockProcessExit = vi
          .spyOn(process, 'exit')
          .mockImplementation((() => {
            throw new Error('process.exit called');
          }) as (code?: number | string | null) => never);

        try {
          await expect(
            parser.parseAsync(`add ${serverName} ${command}`),
          ).rejects.toThrow('process.exit called');

          expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
            'Error: Please use --scope user to edit settings in the home directory.',
          );
          expect(mockProcessExit).toHaveBeenCalledWith(1);
          expect(mockSetValue).not.toHaveBeenCalled();
        } finally {
          mockProcessExit.mockRestore();
        }
      });
    });

    describe('when in a subdirectory of home (not a project)', () => {
      beforeEach(() => {
        setupMocks('/home/user/some/dir', '/home/user/some/dir');
      });

      it('should use project scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.Workspace,
          'mcpServers',
          expect.any(Object),
          expect.any(Object),
        );
      });

      it('should write to the WORKSPACE scope, not the USER scope', async () => {
        await parser.parseAsync(`add my-new-server echo`);

        // We expect setValue to be called once.
        expect(mockSetValue).toHaveBeenCalledTimes(1);

        // We get the scope that setValue was called with.
        const calledScope = mockSetValue.mock.calls[0][0];

        // We assert that the scope was Workspace, not User.
        expect(calledScope).toBe(SettingScope.Workspace);
      });
    });

    describe('when outside of home (not a project)', () => {
      beforeEach(() => {
        setupMocks('/tmp/foo', '/tmp/foo');
      });

      it('should use project scope by default', async () => {
        await parser.parseAsync(`add ${serverName} ${command}`);
        expect(mockSetValue).toHaveBeenCalledWith(
          SettingScope.Workspace,
          'mcpServers',
          expect.any(Object),
          expect.any(Object),
        );
      });
    });
  });

  describe('when updating an existing server', () => {
    const serverName = 'existing-server';
    const initialCommand = 'echo old';
    const updatedCommand = 'echo';
    const updatedArgs = ['new'];

    beforeEach(() => {
      mockedLoadSettings.mockReturnValue({
        forScope: () => ({
          settings: {
            mcpServers: {
              [serverName]: {
                command: initialCommand,
              },
            },
          },
          originalSettings: {
            mcpServers: {
              [serverName]: {
                command: initialCommand,
              },
            },
          },
        }),
        setValue: mockSetValue,
        workspace: { path: '/path/to/project' },
        user: { path: '/home/user' },
      } as unknown as LoadedSettings);
    });

    it('should update the existing server in the project scope', async () => {
      await parser.parseAsync(
        `add ${serverName} ${updatedCommand} ${updatedArgs.join(' ')}`,
      );
      const expectedMatcher = expect.objectContaining({
        [serverName]: expect.objectContaining({
          command: updatedCommand,
          args: updatedArgs,
        }),
      });
      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'mcpServers',
        expectedMatcher,
        expectedMatcher,
      );
    });

    it('should update the existing server in the user scope', async () => {
      await parser.parseAsync(
        `add --scope user ${serverName} ${updatedCommand} ${updatedArgs.join(' ')}`,
      );
      const expectedMatcher = expect.objectContaining({
        [serverName]: expect.objectContaining({
          command: updatedCommand,
          args: updatedArgs,
        }),
      });
      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expectedMatcher,
        expectedMatcher,
      );
    });
  });

  describe('when in an untrusted workspace', () => {
    const serverName = 'newsrv';
    const command = 'echo';

    beforeEach(() => {
      mockedLoadSettings.mockReturnValue({
        isTrusted: false,
        forScope: (s: SettingScope) =>
          s === SettingScope.Workspace
            ? { settings: {}, originalSettings: {}, readOnly: true }
            : { settings: {}, originalSettings: {}, readOnly: false },
        setValue: mockSetValue,
        workspace: {
          path: '/path/to/project/.gemini/settings.json',
          readOnly: true,
        },
        user: { path: '/home/user/.gemini/settings.json', readOnly: false },
      } as unknown as LoadedSettings);
    });

    it('should abort with an error and exit(1) when adding to project scope by default', async () => {
      const mockProcessExit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {
          throw new Error('process.exit called');
        }) as (code?: number | string | null) => never);

      try {
        await expect(
          parser.parseAsync(`add ${serverName} ${command}`),
        ).rejects.toThrow('process.exit called');

        expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
          'Error: Cannot modify settings in an untrusted workspace. To enable this, verify the source of the repository and set GEMINI_CLI_TRUST_WORKSPACE=true or move your configuration to the global settings file.',
        );
        expect(mockProcessExit).toHaveBeenCalledWith(1);
        expect(mockSetValue).not.toHaveBeenCalled();
      } finally {
        mockProcessExit.mockRestore();
      }
    });

    it('should allow adding to user scope when --scope=user is specified', async () => {
      await parser.parseAsync(`add --scope user ${serverName} ${command}`);
      expect(mockSetValue).toHaveBeenCalledWith(
        SettingScope.User,
        'mcpServers',
        expect.any(Object),
        expect.any(Object),
      );
      expect(debugLoggerErrorSpy).not.toHaveBeenCalled();
    });
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    if (fs.existsSync(tempHomeDir)) {
      fs.rmSync(tempHomeDir, { recursive: true, force: true });
    }
  });

  describe('integration tests with real file I/O', () => {
    const SECRET_VALUE = 'super-secret-api-token-30682';
    let tempWorkspaceDir: string;
    let userSettingsPath: string;
    let workspaceSettingsPath: string;
    let cwdSpy: ReturnType<typeof vi.spyOn>;
    let realParser: Argv;

    beforeEach(() => {
      vi.restoreAllMocks();
      resetSettingsCacheForTesting();

      tempWorkspaceDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'mcp-add-workspace-'),
      );
      const userSettingsDir = path.join(tempHomeDir, GEMINI_DIR);
      const workspaceSettingsDir = path.join(tempWorkspaceDir, GEMINI_DIR);
      fs.mkdirSync(userSettingsDir, { recursive: true });
      fs.mkdirSync(workspaceSettingsDir, { recursive: true });
      userSettingsPath = path.join(userSettingsDir, 'settings.json');
      workspaceSettingsPath = path.join(workspaceSettingsDir, 'settings.json');
      if (fs.existsSync(userSettingsPath)) {
        fs.rmSync(userSettingsPath, { force: true });
      }

      vi.stubEnv('GEMINI_CLI_HOME', tempHomeDir);
      vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', 'true');
      vi.stubEnv('MY_VAR', SECRET_VALUE);
      cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tempWorkspaceDir);
      realParser = yargs([]).command(addCommand);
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

    it('should preserve env var placeholders of other MCP servers when adding a server to user settings', async () => {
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

      await realParser.parseAsync(
        'add --scope user third-server node third.js',
      );

      const rawOnDisk = fs.readFileSync(userSettingsPath, 'utf-8');
      expect(rawOnDisk).not.toContain(SECRET_VALUE);

      const parsed = JSON.parse(rawOnDisk);
      expect(parsed.mcpServers['env-server'].env.API_KEY).toBe('$MY_VAR');
      expect(parsed.mcpServers['http-server'].headers.Authorization).toBe(
        'Bearer ${MY_VAR}',
      );
      expect(parsed.mcpServers['third-server']).toMatchObject({
        command: 'node',
        args: ['third.js'],
      });
    });

    it('should preserve env var placeholders of other MCP servers when adding a server to project settings', async () => {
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
        workspaceSettingsPath,
        JSON.stringify(seededSettings, null, 2),
        'utf-8',
      );

      await realParser.parseAsync('add third-server node third.js');

      const rawOnDisk = fs.readFileSync(workspaceSettingsPath, 'utf-8');
      expect(rawOnDisk).not.toContain(SECRET_VALUE);

      const parsed = JSON.parse(rawOnDisk);
      expect(parsed.mcpServers['env-server'].env.API_KEY).toBe('$MY_VAR');
      expect(parsed.mcpServers['http-server'].headers.Authorization).toBe(
        'Bearer ${MY_VAR}',
      );
      expect(parsed.mcpServers['third-server']).toMatchObject({
        command: 'node',
        args: ['third.js'],
      });
    });
  });
});
