/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  IdeClient,
  IDEConnectionStatus,
  IdeConnectionEvent,
  IdeConnectionType,
  logIdeConnection,
  type Config,
  StartSessionEvent,
  logCliConfiguration,
  startupProfiler,
  debugLogger,
} from '@google/gemini-cli-core';
import { type LoadedSettings } from '../config/settings.js';
import { performInitialAuth } from './auth.js';
import { validateTheme } from './theme.js';
import {
  IDE_INITIAL_CONNECT_TIMEOUT_MS,
  shouldWaitForIdeTrust,
  waitWithTimeout,
} from './ideTrust.js';
import type { AccountSuspensionInfo } from '../ui/contexts/UIStateContext.js';

export interface InitializationResult {
  authError: string | null;
  accountSuspensionInfo: AccountSuspensionInfo | null;
  themeError: string | null;
  shouldOpenAuthDialog: boolean;
  geminiMdFileCount: number;
}

/**
 * Orchestrates the application's startup initialization.
 * This runs BEFORE the React UI is rendered.
 * @param config The application config.
 * @param settings The loaded application settings.
 * @returns The results of the initialization.
 */
export async function initializeApp(
  config: Config,
  settings: LoadedSettings,
): Promise<InitializationResult> {
  const authHandle = startupProfiler.start('authenticate');
  const { authError, accountSuspensionInfo } = await performInitialAuth(
    config,
    settings.merged.security.auth.selectedType,
  );
  authHandle?.end();
  const themeError = validateTheme(settings);

  const shouldOpenAuthDialog =
    settings.merged.security.auth.selectedType === undefined || !!authError;

  logCliConfiguration(
    config,
    new StartSessionEvent(config, config.getToolRegistry()),
  );

  if (config.getIdeMode()) {
    const waitForTrust = shouldWaitForIdeTrust(settings.merged);

    const connectPromise = IdeClient.getInstance()
      .then(async (ideClient) => {
        const status = ideClient.getConnectionStatus?.().status;
        if (status === IDEConnectionStatus.Connecting) {
          // A pre-connect attempt is already in flight and has already waited
          // for its startup budget; log connection completion in the background
          // without blocking a second time.
          void ideClient
            .connect()
            .then(() => {
              logIdeConnection(
                config,
                new IdeConnectionEvent(IdeConnectionType.START),
              );
            })
            .catch((e) => {
              debugLogger.error('Failed to initialize IDE client:', e);
            });
          return;
        }
        if (status !== IDEConnectionStatus.Connected) {
          await ideClient.connect(
            waitForTrust
              ? {
                  waitForInitialContextTimeoutMs:
                    IDE_INITIAL_CONNECT_TIMEOUT_MS,
                }
              : undefined,
          );
        }
        logIdeConnection(
          config,
          new IdeConnectionEvent(IdeConnectionType.START),
        );
      })
      .catch((e) => {
        // We log locally if IDE connection setup fails in the background.
        debugLogger.error('Failed to initialize IDE client:', e);
      });

    if (waitForTrust) {
      await waitWithTimeout(connectPromise, IDE_INITIAL_CONNECT_TIMEOUT_MS);
    }
  }

  return {
    authError,
    accountSuspensionInfo,
    themeError,
    shouldOpenAuthDialog,
    geminiMdFileCount: config.getGeminiMdFileCount(),
  };
}
