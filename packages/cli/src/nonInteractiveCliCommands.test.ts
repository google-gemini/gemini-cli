/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';
import {
  ACTIVATE_SKILL_TOOL_NAME,
  FatalInputError,
} from '@google/gemini-cli-core';
import { handleSlashCommand } from './nonInteractiveCliCommands.js';
import { CommandService } from './services/CommandService.js';
import { CommandKind, type SlashCommand } from './ui/commands/types.js';
import type { Config } from '@google/gemini-cli-core';
import type { LoadedSettings } from './config/settings.js';

vi.mock('./services/CommandService.js', () => ({
  CommandService: {
    create: vi.fn(),
  },
}));
vi.mock('./ui/noninteractive/nonInteractiveUi.js', () => ({
  createNonInteractiveUI: vi.fn().mockReturnValue({}),
}));

function mockCommands(commands: SlashCommand[]) {
  vi.mocked(CommandService.create).mockResolvedValue({
    getCommands: () => commands,
    getConflicts: () => [],
  } as unknown as CommandService);
}

describe('handleSlashCommand (non-interactive)', () => {
  let mockConfig: Config;
  let mockSettings: LoadedSettings;
  let abortController: AbortController;

  beforeEach(() => {
    vi.clearAllMocks();
    abortController = new AbortController();
    // The loaders passed to CommandService.create are still constructed even
    // though create() is mocked, so the config must expose the methods each
    // loader touches in its constructor.
    mockConfig = {
      getSessionId: vi.fn().mockReturnValue('session-id'),
      storage: {},
      getFolderTrust: vi.fn().mockReturnValue(false),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/project'),
      getExtensions: vi.fn().mockReturnValue([]),
      isSkillsSupportEnabled: vi.fn().mockReturnValue(false),
      getSkillManager: vi.fn().mockReturnValue(null),
      getPromptRegistry: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
    mockSettings = {} as unknown as LoadedSettings;
  });

  it('returns undefined for input that is not a slash command', async () => {
    mockCommands([]);
    const result = await handleSlashCommand(
      'just a prompt',
      abortController,
      mockConfig,
      mockSettings,
    );
    expect(result).toBeUndefined();
  });

  it('returns the content for a submit_prompt action', async () => {
    mockCommands([
      {
        name: 'foo',
        description: 'foo',
        kind: CommandKind.BUILT_IN,
        action: async () => ({
          type: 'submit_prompt',
          content: 'hello model',
        }),
      },
    ]);

    const result = await handleSlashCommand(
      '/foo',
      abortController,
      mockConfig,
      mockSettings,
    );
    expect(result).toBe('hello model');
  });

  it('formats a non-interactive activation prompt for activate_skill without args', async () => {
    mockCommands([
      {
        name: 'my-skill',
        description: 'Activate the my-skill skill',
        kind: CommandKind.SKILL,
        autoExecute: true,
        action: async () => ({
          type: 'tool',
          toolName: ACTIVATE_SKILL_TOOL_NAME,
          toolArgs: { name: 'my-skill' },
          postSubmitPrompt: 'Use the skill my-skill',
        }),
      },
    ]);

    const result = await handleSlashCommand(
      '/my-skill',
      abortController,
      mockConfig,
      mockSettings,
    );
    expect(result).toBe(
      'Activate and use the skill "my-skill". If there is an active task in progress, continue it using this skill; otherwise, explain what this skill does and ask how to proceed.',
    );
  });

  it('preserves the skill name alongside task arguments for activate_skill', async () => {
    mockCommands([
      {
        name: 'my-skill',
        description: 'Activate the my-skill skill',
        kind: CommandKind.SKILL,
        autoExecute: true,
        action: async (_context, args) => ({
          type: 'tool',
          toolName: ACTIVATE_SKILL_TOOL_NAME,
          toolArgs: { name: 'my-skill' },
          postSubmitPrompt: args.trim(),
        }),
      },
    ]);

    const result = await handleSlashCommand(
      '/my-skill fix the test',
      abortController,
      mockConfig,
      mockSettings,
    );
    expect(result).toBe(
      'Activate and use the skill "my-skill" to complete the following task: fix the test',
    );
  });

  it('works when postSubmitPrompt is absent on an activate_skill tool action', async () => {
    mockCommands([
      {
        name: 'my-skill',
        description: 'Activate the my-skill skill',
        kind: CommandKind.SKILL,
        autoExecute: true,
        action: async () => ({
          type: 'tool',
          toolName: ACTIVATE_SKILL_TOOL_NAME,
          toolArgs: { name: 'my-skill' },
        }),
      },
    ]);

    const result = await handleSlashCommand(
      '/my-skill',
      abortController,
      mockConfig,
      mockSettings,
    );
    expect(result).toBe(
      'Activate and use the skill "my-skill". If there is an active task in progress, continue it using this skill; otherwise, explain what this skill does and ask how to proceed.',
    );
  });

  it('throws FatalInputError for non-skill tool actions even with toolArgs.name or postSubmitPrompt', async () => {
    mockCommands([
      {
        name: 'other-tool',
        description: 'Non-skill tool command',
        kind: CommandKind.BUILT_IN,
        action: async () => ({
          type: 'tool',
          toolName: 'run_shell_command',
          toolArgs: { name: 'should-not-activate-as-skill' },
          postSubmitPrompt: 'should not bypass tool check',
        }),
      },
    ]);

    await expect(
      handleSlashCommand(
        '/other-tool',
        abortController,
        mockConfig,
        mockSettings,
      ),
    ).rejects.toThrow(FatalInputError);
  });

  it('throws FatalInputError for tool action without postSubmitPrompt or skill name', async () => {
    mockCommands([
      {
        name: 'bad-tool',
        description: 'Tool command without prompt',
        kind: CommandKind.BUILT_IN,
        action: async () => ({
          type: 'tool',
          toolName: 'unsupported_tool',
          toolArgs: {},
        }),
      },
    ]);

    await expect(
      handleSlashCommand(
        '/bad-tool',
        abortController,
        mockConfig,
        mockSettings,
      ),
    ).rejects.toThrow(FatalInputError);
  });

  it('throws FatalInputError for tool action with whitespace-only skill name', async () => {
    mockCommands([
      {
        name: 'whitespace-tool',
        description: 'Tool command with whitespace name',
        kind: CommandKind.SKILL,
        action: async () => ({
          type: 'tool',
          toolName: ACTIVATE_SKILL_TOOL_NAME,
          toolArgs: { name: '   ' },
        }),
      },
    ]);

    await expect(
      handleSlashCommand(
        '/whitespace-tool',
        abortController,
        mockConfig,
        mockSettings,
      ),
    ).rejects.toThrow(FatalInputError);
  });

  it('throws FatalInputError for confirm_shell_commands action', async () => {
    mockCommands([
      {
        name: 'shell-cmd',
        description: 'shell-cmd',
        kind: CommandKind.BUILT_IN,
        action: async () => ({
          type: 'confirm_shell_commands',
          commandsToConfirm: ['rm -rf /'],
          originalInvocation: { raw: '/shell-cmd' },
        }),
      },
    ]);

    await expect(
      handleSlashCommand(
        '/shell-cmd',
        abortController,
        mockConfig,
        mockSettings,
      ),
    ).rejects.toThrow(FatalInputError);
  });

  it('throws FatalInputError for unhandled action type', async () => {
    mockCommands([
      {
        name: 'unknown-cmd',
        description: 'unknown-cmd',
        kind: CommandKind.BUILT_IN,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        action: async () => ({ type: 'open_dialog' }) as any,
      },
    ]);

    await expect(
      handleSlashCommand(
        '/unknown-cmd',
        abortController,
        mockConfig,
        mockSettings,
      ),
    ).rejects.toThrow(FatalInputError);
  });
});
