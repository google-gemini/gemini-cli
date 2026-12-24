/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PartListUnion } from '@google/genai';
import { parseSlashCommand } from './utils/commands.js';
import {
  ACTIVATE_SKILL_TOOL_NAME,
  FatalInputError,
  Logger,
  uiTelemetryService,
  type Config,
} from '@google/gemini-cli-core';
import { CommandService } from './services/CommandService.js';
import { BuiltinCommandLoader } from './services/BuiltinCommandLoader.js';
import { FileCommandLoader } from './services/FileCommandLoader.js';
import { McpPromptLoader } from './services/McpPromptLoader.js';
import { SkillCommandLoader } from './services/SkillCommandLoader.js';
import type { CommandContext } from './ui/commands/types.js';
import { createNonInteractiveUI } from './ui/noninteractive/nonInteractiveUi.js';
import type { LoadedSettings } from './config/settings.js';
import type { SessionStatsState } from './ui/contexts/SessionContext.js';

/**
 * Processes a slash command in a non-interactive environment.
 *
 * @returns A Promise that resolves to `PartListUnion` if a valid command is
 *   found and results in a prompt, or `undefined` otherwise.
 * @throws {FatalInputError} if the command result is not supported in
 *   non-interactive mode.
 */
export const handleSlashCommand = async (
  rawQuery: string,
  abortController: AbortController,
  config: Config,
  settings: LoadedSettings,
): Promise<PartListUnion | undefined> => {
  const trimmed = rawQuery.trim();
  if (!trimmed.startsWith('/')) {
    return;
  }

  const commandService = await CommandService.create(
    [
      new BuiltinCommandLoader(config),
      new SkillCommandLoader(config),
      new McpPromptLoader(config),
      new FileCommandLoader(config),
    ],
    abortController.signal,
  );
  const commands = commandService.getCommands();

  const { commandToExecute, args } = parseSlashCommand(rawQuery, commands);

  if (commandToExecute) {
    if (commandToExecute.action) {
      // Not used by custom commands but may be in the future.
      const sessionStats: SessionStatsState = {
        sessionId: config?.getSessionId(),
        sessionStartTime: new Date(),
        metrics: uiTelemetryService.getMetrics(),
        lastPromptTokenCount: 0,
        promptCount: 1,
      };

      const logger = new Logger(config?.getSessionId() || '', config?.storage);

      const commandContext: CommandContext = {
        services: {
          agentContext: config,
          settings,
          git: undefined,
          logger,
        },
        ui: createNonInteractiveUI(),
        session: {
          stats: sessionStats,
          sessionShellAllowlist: new Set(),
        },
        invocation: {
          raw: trimmed,
          name: commandToExecute.name,
          args,
        },
      };

      const result = await commandToExecute.action(commandContext, args);

      if (result) {
        switch (result.type) {
          case 'submit_prompt':
            return result.content;
          case 'tool':
            // Commands such as skill activation (`/skill-name`) resolve to a
            // tool call. Non-interactive mode cannot schedule a UI tool call,
            // so we forward the command's follow-up prompt to the model, which
            // then invokes the tool (e.g. `activate_skill`) itself. If no
            // follow-up prompt is provided there is nothing we can forward, so
            // we fail loudly rather than silently doing nothing.
            if (!result.postSubmitPrompt) {
              throw new FatalInputError(
                'Exiting due to a tool action without a follow-up prompt, which is not supported in non-interactive mode.',
              );
            }
            // The skill loader sends only the user's arguments as the prompt
            // when they are provided (`/my-skill fix the test` -> "fix the
            // test"). The interactive UI activates the skill itself, but here
            // the model must do it, so make sure the skill name always reaches
            // the model.
            if (
              result.toolName === ACTIVATE_SKILL_TOOL_NAME &&
              typeof result.toolArgs?.['name'] === 'string'
            ) {
              const skillName = result.toolArgs['name'];
              const skillPrompt = `Use the skill ${skillName}`;
              if (result.postSubmitPrompt !== skillPrompt) {
                return `${skillPrompt}. ${result.postSubmitPrompt}`;
              }
            }
            return result.postSubmitPrompt;
          case 'confirm_shell_commands':
            // This result indicates a command attempted to confirm shell commands.
            // However note that currently, ShellTool is excluded in non-interactive
            // mode unless 'YOLO mode' is active, so confirmation actually won't
            // occur because of YOLO mode.
            // This ensures that if a command *does* request confirmation (e.g.
            // in the future with more granular permissions), it's handled appropriately.
            throw new FatalInputError(
              'Exiting due to a confirmation prompt requested by the command.',
            );
          default:
            throw new FatalInputError(
              'Exiting due to command result that is not supported in non-interactive mode.',
            );
        }
      }
    }
  }

  return;
};
