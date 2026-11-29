/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Config, ACTIVATE_SKILL_TOOL_NAME } from '@google/gemini-cli-core';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import { type ICommandLoader } from './types.js';

/**
 * Constructs the prompt sent to the model following manual skill activation.
 *
 * When arguments are provided, the skill activation instruction is prepended so
 * the skill name is never dropped. When no arguments are provided, instructs the
 * model to continue the current task or explain what the skill does.
 */
export function getSkillPostSubmitPrompt(
  skillName: string,
  args: string,
): string {
  const trimmedArgs = args.trim();
  if (trimmedArgs.length > 0) {
    return `Activate and use the skill "${skillName}" to complete the following task: ${trimmedArgs}`;
  }
  return `Activate and use the skill "${skillName}". If there is an active task in progress, continue it using this skill; otherwise, explain what this skill does and ask how to proceed.`;
}

/**
 * Loads Agent Skills as slash commands.
 */
export class SkillCommandLoader implements ICommandLoader {
  constructor(private config: Config | null) {}

  /**
   * Discovers all available skills from the SkillManager and converts
   * them into executable slash commands.
   *
   * @param _signal An AbortSignal (unused for this synchronous loader).
   * @returns A promise that resolves to an array of `SlashCommand` objects.
   */
  async loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    if (!this.config || !this.config.isSkillsSupportEnabled()) {
      return [];
    }

    const skillManager = this.config.getSkillManager();
    if (!skillManager || !skillManager.isAdminEnabled()) {
      return [];
    }

    // Convert all displayable skills into slash commands.
    const skills = skillManager.getDisplayableSkills();

    return skills.map((skill) => {
      const commandName = skill.name.trim().replace(/\s+/g, '-');
      return {
        name: commandName,
        description: skill.description || `Activate the ${skill.name} skill`,
        kind: CommandKind.SKILL,
        autoExecute: true,
        extensionName: skill.extensionName,
        action: async (_context, args) => ({
          type: 'tool',
          toolName: ACTIVATE_SKILL_TOOL_NAME,
          toolArgs: { name: skill.name },
          postSubmitPrompt: getSkillPostSubmitPrompt(skill.name, args),
        }),
      };
    });
  }
}
