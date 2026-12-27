/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommandKind, type SlashCommand } from '../ui/commands/types.js';

export type ParsedSlashCommand = {
  commandToExecute: SlashCommand | undefined;
  args: string;
  canonicalPath: string[];
};

/**
 * Parses a raw slash command string into its command, arguments, and canonical path.
 * If no valid command is found, the `commandToExecute` property will be `undefined`.
 *
 * @param query The raw input string, e.g., "/memory show" or "/help".
 * @param commands The list of available top-level slash commands.
 * @returns An object containing the resolved command, its arguments, and its canonical path.
 */
export const parseSlashCommand = (
  query: string,
  commands: readonly SlashCommand[],
): ParsedSlashCommand => {
  const input = query.trim().slice(1).trim();

  let currentCommands = commands;
  let commandToExecute: SlashCommand | undefined;
  let args = input;
  let parentArgs = '';
  const canonicalPath: string[] = [];
  let parentCommand: SlashCommand | undefined;

  for (const [part] of input.matchAll(/\S+/g)) {
    // TODO: For better performance and architectural clarity, this two-pass
    // search could be replaced. A more optimal approach would be to
    // pre-compute a single lookup map in `CommandService.ts` that resolves
    // all name and alias conflicts during the initial loading phase. The
    // processor would then perform a single, fast lookup on that map.

    // First pass: check for an exact match on the primary command name.
    let foundCommand = currentCommands.find((cmd) => cmd.name === part);

    // Second pass: if no primary name matches, check for an alias.
    if (!foundCommand) {
      foundCommand = currentCommands.find((cmd) =>
        cmd.altNames?.includes(part),
      );
    }

    if (foundCommand) {
      parentCommand = commandToExecute;
      commandToExecute = foundCommand;
      canonicalPath.push(foundCommand.name);
      parentArgs = args;
      args = args.slice(part.length).trimStart();
      if (foundCommand.subCommands) {
        currentCommands = foundCommand.subCommands;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  // Backtrack if the matched (sub)command doesn't take arguments but some were provided,
  // AND the parent command is capable of handling them.
  if (
    commandToExecute &&
    commandToExecute.takesArgs === false &&
    args.length > 0 &&
    parentCommand &&
    parentCommand.action
  ) {
    commandToExecute = parentCommand;
    args = parentArgs;
    canonicalPath.pop();
  }

  // File commands interpolate {{args}} verbatim, including indentation.
  if (
    commandToExecute?.kind !== CommandKind.USER_FILE &&
    commandToExecute?.kind !== CommandKind.WORKSPACE_FILE &&
    commandToExecute?.kind !== CommandKind.EXTENSION_FILE
  ) {
    args = args.replace(/\s+/g, ' ');
  }

  return { commandToExecute, args, canonicalPath };
};
