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
  type Mock,
  type MockInstance,
} from 'vitest';
import * as fs from 'node:fs';
import { loadSettings, SettingScope } from '../../config/settings.js';
import { debugLogger } from '@google/gemini-cli-core';
import { handleMigrateFromClaude } from './migrate.js';

vi.mock('node:fs');
vi.mock('../utils.js', () => ({
  exitCli: vi.fn(),
}));

vi.mock('../../config/settings.js', async () => {
  const actual = await vi.importActual('../../config/settings.js');
  return {
    ...actual,
    loadSettings: vi.fn(),
  };
});

const mockedLoadSettings = loadSettings as Mock;
const mockedFs = vi.mocked(fs);

describe('migrate command', () => {
  let mockSetValue: Mock;
  let debugLoggerLogSpy: MockInstance;
  let debugLoggerWarnSpy: MockInstance;
  let debugLoggerErrorSpy: MockInstance;
  let originalCwd: () => string;

  beforeEach(() => {
    vi.resetAllMocks();

    mockSetValue = vi.fn();
    debugLoggerLogSpy = vi
      .spyOn(debugLogger, 'log')
      .mockImplementation(() => {});
    debugLoggerWarnSpy = vi
      .spyOn(debugLogger, 'warn')
      .mockImplementation(() => {});
    debugLoggerErrorSpy = vi
      .spyOn(debugLogger, 'error')
      .mockImplementation(() => {});

    // Mock process.cwd()
    originalCwd = process.cwd;
    process.cwd = vi.fn(() => '/test/project');

    mockedLoadSettings.mockReturnValue({
      merged: {
        hooks: {},
      },
      setValue: mockSetValue,
      workspace: { path: '/test/project/.gemini' },
    });
  });

  afterEach(() => {
    process.cwd = originalCwd;
    vi.restoreAllMocks();
  });

  it('should log error when no Claude settings files exist', async () => {
    mockedFs.existsSync.mockReturnValue(false);

    await handleMigrateFromClaude();

    expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
      'No Claude Code settings found in .claude directory. Expected settings.json or settings.local.json',
    );
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  it('should migrate hooks from settings.json when it exists', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit',
            hooks: [
              {
                type: 'command',
                command: 'echo "Before Edit"',
                timeout: 30,
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockImplementation((path) =>
      path.toString().endsWith('settings.json'),
    );

    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'hooks',
      expect.objectContaining({
        BeforeTool: expect.arrayContaining([
          expect.objectContaining({
            matcher: 'replace',
            hooks: expect.arrayContaining([
              expect.objectContaining({
                command: 'echo "Before Edit"',
                type: 'command',
                timeout: 30000,
              }),
            ]),
          }),
        ]),
      }),
    );

    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('Found Claude Code settings'),
    );
    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('Migrating 1 hook event'),
    );
    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      '✓ Hooks successfully migrated to .gemini/settings.json',
    );
  });

  it('should prefer settings.local.json over settings.json', async () => {
    const localSettings = {
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo "Local session start"',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(localSettings));

    await handleMigrateFromClaude();

    expect(mockedFs.readFileSync).toHaveBeenCalledWith(
      expect.stringContaining('settings.local.json'),
      'utf-8',
    );
    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'hooks',
      expect.objectContaining({
        SessionStart: expect.any(Array),
      }),
    );
  });

  it('should migrate all supported event types', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'echo 1' }] }],
        PostToolUse: [{ hooks: [{ type: 'command', command: 'echo 2' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo 3' }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'echo 4' }] }],
        SubagentStop: [{ hooks: [{ type: 'command', command: 'echo 5' }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo 6' }] }],
        SessionEnd: [{ hooks: [{ type: 'command', command: 'echo 7' }] }],
        PreCompact: [{ hooks: [{ type: 'command', command: 'echo 8' }] }],
        Notification: [{ hooks: [{ type: 'command', command: 'echo 9' }] }],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];

    expect(migratedHooks).toHaveProperty('BeforeTool');
    expect(migratedHooks).toHaveProperty('AfterTool');
    expect(migratedHooks).toHaveProperty('BeforeAgent');
    expect(migratedHooks).toHaveProperty('AfterAgent');
    expect(migratedHooks).toHaveProperty('SessionStart');
    expect(migratedHooks).toHaveProperty('SessionEnd');
    expect(migratedHooks).toHaveProperty('PreCompress');
    expect(migratedHooks).toHaveProperty('Notification');
  });

  it('should preserve and merge both Stop and SubagentStop hooks under AfterAgent', async () => {
    const claudeSettings = {
      hooks: {
        Stop: [
          {
            matcher: 'Edit',
            hooks: [{ type: 'command', command: 'echo "stop hook"' }],
          },
        ],
        SubagentStop: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: 'echo "subagent stop hook"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.AfterAgent).toHaveLength(2);
    expect(migratedHooks.AfterAgent).toEqual([
      {
        matcher: 'replace',
        hooks: [{ type: 'command', command: 'echo "stop hook"' }],
      },
      {
        matcher: 'run_shell_command',
        hooks: [{ type: 'command', command: 'echo "subagent stop hook"' }],
      },
    ]);
  });

  it('should transform tool names in matchers', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit|Bash|Read|Write|Glob|Grep',
            hooks: [{ type: 'command', command: 'echo "test"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.BeforeTool[0].matcher).toBe(
      'replace|run_shell_command|read_file|write_file|glob|grep',
    );
  });

  it('should replace $CLAUDE_PROJECT_DIR with $GEMINI_PROJECT_DIR', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'cd $CLAUDE_PROJECT_DIR && ls',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.BeforeTool[0].hooks[0].command).toBe(
      'cd $GEMINI_PROJECT_DIR && ls',
    );
  });

  it('should preserve sequential flag', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            sequential: true,
            hooks: [{ type: 'command', command: 'echo "test"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.BeforeTool[0].sequential).toBe(true);
  });

  it('should convert timeout values from seconds to milliseconds', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo "test"',
                timeout: 60,
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.BeforeTool[0].hooks[0].timeout).toBe(60000);
  });

  it('should round fractional second timeouts to integer milliseconds', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo "fractional"',
                timeout: 1.15,
              },
              {
                type: 'command',
                command: 'echo "half"',
                timeout: 2.5,
              },
              {
                type: 'command',
                command: 'echo "sub-ms-rounds-up"',
                timeout: 0.0005,
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.BeforeTool[0].hooks[0].timeout).toBe(1150);
    expect(migratedHooks.BeforeTool[0].hooks[1].timeout).toBe(2500);
    expect(migratedHooks.BeforeTool[0].hooks[2].timeout).toBe(1);
  });

  it('should cap large timeout values at Node.js maximum 32-bit signed integer', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo "exceeds-32bit-int"',
                timeout: 3000000,
              },
              {
                type: 'command',
                command: 'echo "max-double"',
                timeout: Number.MAX_VALUE,
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.BeforeTool[0].hooks[0].timeout).toBe(2147483647);
    expect(migratedHooks.BeforeTool[0].hooks[1].timeout).toBe(2147483647);
  });

  it('should omit invalid, non-positive, or missing timeout values', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo "missing"',
              },
              {
                type: 'command',
                command: 'echo "zero"',
                timeout: 0,
              },
              {
                type: 'command',
                command: 'echo "sub-ms-rounds-to-zero"',
                timeout: 0.0001,
              },
              {
                type: 'command',
                command: 'echo "negative"',
                timeout: -5,
              },
              {
                type: 'command',
                command: 'echo "null"',
                timeout: null,
              },
              {
                type: 'command',
                command: 'echo "string"',
                timeout: '30',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    const [
      missingTimeout,
      zeroTimeout,
      subMsZeroTimeout,
      negativeTimeout,
      nullTimeout,
      stringTimeout,
    ] = migratedHooks.BeforeTool[0].hooks;
    expect(missingTimeout).not.toHaveProperty('timeout');
    expect(zeroTimeout).not.toHaveProperty('timeout');
    expect(subMsZeroTimeout).not.toHaveProperty('timeout');
    expect(negativeTimeout).not.toHaveProperty('timeout');
    expect(nullTimeout).not.toHaveProperty('timeout');
    expect(stringTimeout).not.toHaveProperty('timeout');
  });

  it('should merge with existing Gemini hooks', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [{ type: 'command', command: 'echo "claude"' }],
          },
        ],
      },
    };

    mockedLoadSettings.mockReturnValue({
      merged: {
        hooks: {
          AfterTool: [
            {
              hooks: [{ type: 'command', command: 'echo "existing"' }],
            },
          ],
        },
      },
      setValue: mockSetValue,
      workspace: { path: '/test/project/.gemini' },
    });

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks).toHaveProperty('BeforeTool');
    expect(migratedHooks).toHaveProperty('AfterTool');
    expect(migratedHooks.AfterTool[0].hooks[0].command).toBe('echo "existing"');
    expect(migratedHooks.BeforeTool[0].hooks[0].command).toBe('echo "claude"');
  });

  it('should handle JSON with comments', async () => {
    const claudeSettingsWithComments = `{
      // This is a comment
      "hooks": {
        /* Block comment */
        "PreToolUse": [
          {
            "hooks": [
              {
                "type": "command",
                "command": "echo test" // Inline comment
              }
            ]
          }
        ]
      }
    }`;

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(claudeSettingsWithComments);

    await handleMigrateFromClaude();

    expect(mockSetValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'hooks',
      expect.objectContaining({
        BeforeTool: expect.any(Array),
      }),
    );
  });

  it('should handle malformed JSON gracefully', async () => {
    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue('{ invalid json }');

    await handleMigrateFromClaude();

    expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Error reading'),
    );
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  it('should log info when no hooks are found in Claude settings', async () => {
    const claudeSettings = {
      someOtherSetting: 'value',
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      'No hooks found in Claude Code settings to migrate.',
    );
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  it('should handle setValue errors gracefully', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [{ type: 'command', command: 'echo "test"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));
    mockSetValue.mockImplementation(() => {
      throw new Error('Failed to save');
    });

    await handleMigrateFromClaude();

    expect(debugLoggerErrorSpy).toHaveBeenCalledWith(
      'Error saving migrated hooks: Failed to save',
    );
  });

  it('should handle hooks with matcher but no command', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit',
            hooks: [
              {
                type: 'command',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.BeforeTool[0].matcher).toBe('replace');
    expect(migratedHooks.BeforeTool[0].hooks[0].type).toBe('command');
  });

  it('should handle empty hooks array', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks.BeforeTool[0].hooks).toEqual([]);
  });

  it('should handle non-array event config gracefully', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: 'not an array',
        PostToolUse: [
          {
            hooks: [{ type: 'command', command: 'echo "test"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    const migratedHooks = mockSetValue.mock.calls[0][2];
    expect(migratedHooks).not.toHaveProperty('BeforeTool');
    expect(migratedHooks).toHaveProperty('AfterTool');
  });

  it('should display migration instructions after successful migration', async () => {
    const claudeSettings = {
      hooks: {
        PreToolUse: [
          {
            hooks: [{ type: 'command', command: 'echo "test"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      '✓ Hooks successfully migrated to .gemini/settings.json',
    );
    expect(debugLoggerLogSpy).toHaveBeenCalledWith(
      '\nMigration complete! Please review the migrated hooks in .gemini/settings.json',
    );
  });

  it('should warn and preserve entry when migrating SessionStart hook with compact matcher', async () => {
    const claudeSettings = {
      hooks: {
        SessionStart: [
          {
            matcher: 'compact',
            hooks: [
              {
                type: 'command',
                command: 'echo "post-compact"',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.Workspace, 'hooks', {
      SessionStart: [
        {
          matcher: 'compact',
          hooks: [
            {
              type: 'command',
              command: 'echo "post-compact"',
            },
          ],
        },
      ],
    });
    expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /SessionStart.*compact.*PreCompress.*additionalContext/i,
      ),
    );
  });

  it('should strip compact and normalize SessionStart alternation to wildcard when all supported sources remain', async () => {
    const claudeSettings = {
      hooks: {
        SessionStart: [
          {
            matcher: 'startup|resume|clear|compact',
            hooks: [
              {
                type: 'command',
                command: 'echo "session hook"',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.Workspace, 'hooks', {
      SessionStart: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: 'echo "session hook"',
            },
          ],
        },
      ],
    });
    expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('startup|resume|clear|compact'),
    );
    expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/PreCompress.*additionalContext/i),
    );
  });

  it('should strip compact and split remaining SessionStart sources into exact matcher entries', async () => {
    const claudeSettings = {
      hooks: {
        SessionStart: [
          {
            matcher: 'startup|resume|compact',
            sequential: true,
            hooks: [
              {
                type: 'command',
                command: 'echo "session hook"',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.Workspace, 'hooks', {
      SessionStart: [
        {
          matcher: 'startup',
          sequential: true,
          hooks: [
            {
              type: 'command',
              command: 'echo "session hook"',
            },
          ],
        },
        {
          matcher: 'resume',
          sequential: true,
          hooks: [
            {
              type: 'command',
              command: 'echo "session hook"',
            },
          ],
        },
      ],
    });
    expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('startup|resume|compact'),
    );
    expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/PreCompress.*additionalContext/i),
    );
  });

  it('should preserve entry and warn about exact matching when SessionStart alternation has unknown tokens alongside compact', async () => {
    const claudeSettings = {
      hooks: {
        SessionStart: [
          {
            matcher: 'startup|compact|fork',
            hooks: [
              {
                type: 'command',
                command: 'echo "session hook"',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.Workspace, 'hooks', {
      SessionStart: [
        {
          matcher: 'startup|compact|fork',
          hooks: [
            {
              type: 'command',
              command: 'echo "session hook"',
            },
          ],
        },
      ],
    });
    expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /startup\|compact\|fork.*exact string matching.*PreCompress.*additionalContext/i,
      ),
    );
  });

  it('should preserve entry and warn about exact matching when SessionStart alternation has unknown tokens without compact', async () => {
    const claudeSettings = {
      hooks: {
        SessionStart: [
          {
            matcher: 'startup|fork',
            hooks: [
              {
                type: 'command',
                command: 'echo "session hook"',
              },
            ],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.Workspace, 'hooks', {
      SessionStart: [
        {
          matcher: 'startup|fork',
          hooks: [
            {
              type: 'command',
              command: 'echo "session hook"',
            },
          ],
        },
      ],
    });
    expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/startup\|fork.*exact string matching/i),
    );
  });

  it('should not warn for supported SessionStart matchers or non-SessionStart compact matchers', async () => {
    const claudeSettings = {
      hooks: {
        SessionStart: [
          {
            matcher: 'startup',
            hooks: [{ type: 'command', command: 'echo "startup"' }],
          },
          {
            matcher: 'compaction',
            hooks: [{ type: 'command', command: 'echo "compaction"' }],
          },
        ],
        PreToolUse: [
          {
            matcher: 'compact',
            hooks: [{ type: 'command', command: 'echo "tool compact"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.Workspace, 'hooks', {
      SessionStart: [
        {
          matcher: 'startup',
          hooks: [{ type: 'command', command: 'echo "startup"' }],
        },
        {
          matcher: 'compaction',
          hooks: [{ type: 'command', command: 'echo "compaction"' }],
        },
      ],
      BeforeTool: [
        {
          matcher: 'compact',
          hooks: [{ type: 'command', command: 'echo "tool compact"' }],
        },
      ],
    });
    expect(debugLoggerWarnSpy).not.toHaveBeenCalled();
  });

  it('should normalize supported SessionStart alternations without warning', async () => {
    const claudeSettings = {
      hooks: {
        SessionStart: [
          {
            matcher: 'startup|resume',
            hooks: [{ type: 'command', command: 'echo "subset"' }],
          },
          {
            matcher: 'startup|resume|clear',
            hooks: [{ type: 'command', command: 'echo "all"' }],
          },
        ],
      },
    };

    mockedFs.existsSync.mockReturnValue(true);
    mockedFs.readFileSync.mockReturnValue(JSON.stringify(claudeSettings));

    await handleMigrateFromClaude();

    expect(mockSetValue).toHaveBeenCalledWith(SettingScope.Workspace, 'hooks', {
      SessionStart: [
        {
          matcher: 'startup',
          hooks: [{ type: 'command', command: 'echo "subset"' }],
        },
        {
          matcher: 'resume',
          hooks: [{ type: 'command', command: 'echo "subset"' }],
        },
        {
          matcher: '*',
          hooks: [{ type: 'command', command: 'echo "all"' }],
        },
      ],
    });
    expect(debugLoggerWarnSpy).not.toHaveBeenCalled();
  });
});
