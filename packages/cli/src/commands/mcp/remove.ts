/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// File for 'gemini mcp remove' command
import type { CommandModule } from 'yargs';
import {
  loadSettings,
  SettingScope,
  UNTRUSTED_WORKSPACE_SETTINGS_ERROR,
} from '../../config/settings.js';
import { debugLogger } from '@google/gemini-cli-core';
import { exitCli } from '../utils.js';

async function removeMcpServer(
  name: string,
  options: {
    scope: string;
  },
) {
  const { scope } = options;
  const settingsScope =
    scope === 'user' ? SettingScope.User : SettingScope.Workspace;
  const settings = loadSettings();

  if (settingsScope === SettingScope.Workspace) {
    const inHome =
      settings.workspace.path === '' ||
      settings.workspace.path === settings.user.path;
    if (inHome) {
      debugLogger.error(
        'Error: Please use --scope user to edit settings in the home directory.',
      );
      process.exit(1);
    }
    if (
      (settings.forScope(settingsScope).readOnly ?? false) ||
      settings.isTrusted === false
    ) {
      debugLogger.error(`Error: ${UNTRUSTED_WORKSPACE_SETTINGS_ERROR}`);
      process.exit(1);
    }
  }

  const { settings: resolvedSettings, originalSettings } =
    settings.forScope(settingsScope);
  const mcpServers = { ...resolvedSettings.mcpServers };
  const originalMcpServers = { ...originalSettings.mcpServers };

  if (!mcpServers[name]) {
    debugLogger.log(`Server "${name}" not found in ${scope} settings.`);
    return;
  }

  delete mcpServers[name];
  delete originalMcpServers[name];

  // Save from the original settings so that `$VAR` placeholders in other servers
  // are not replaced on disk by the values they resolve to.
  settings.setValue(
    settingsScope,
    'mcpServers',
    mcpServers,
    originalMcpServers,
  );

  debugLogger.log(`Server "${name}" removed from ${scope} settings.`);
}

export const removeCommand: CommandModule = {
  command: 'remove <name>',
  describe: 'Remove a server',
  builder: (yargs) =>
    yargs
      .usage('Usage: gemini mcp remove [options] <name>')
      .positional('name', {
        describe: 'Name of the server',
        type: 'string',
        demandOption: true,
      })
      .option('scope', {
        alias: 's',
        describe: 'Configuration scope (user or project)',
        type: 'string',
        default: 'project',
        choices: ['user', 'project'],
      }),
  handler: async (argv) => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    await removeMcpServer(argv['name'] as string, {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      scope: argv['scope'] as string,
    });
    await exitCli();
  },
};
