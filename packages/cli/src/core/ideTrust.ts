/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  IdeClient,
  IDEConnectionStatus,
  debugLogger,
} from '@google/gemini-cli-core';
import {
  loadEnvironment,
  type LoadedSettings,
  type Settings,
} from '../config/settings.js';
import {
  isFolderTrustEnabled,
  isWorkspaceTrusted,
} from '../config/trustedFolders.js';

export const IDE_INITIAL_CONNECT_TIMEOUT_MS = 2000;

/**
 * Returns true when startup should briefly await the IDE connection and its
 * initial trust context before evaluating folder trust.
 */
export function shouldWaitForIdeTrust(settings: Settings): boolean {
  if (!isFolderTrustEnabled(settings)) {
    return false;
  }
  // Environment variable overrides take precedence over IDE trust, so waiting
  // for the IDE connection cannot change the effective trust state.
  if (
    process.env['GEMINI_RESTRICTED_MODE'] === 'true' ||
    process.env['GEMINI_CLI_TRUST_WORKSPACE'] === 'true' ||
    process.env['GEMINI_CLI_TRUST_WORKSPACE'] === 'false'
  ) {
    return false;
  }
  return true;
}

/**
 * Races `promise` against a bounded timeout, always clearing the timer when
 * settled so no dangling handles keep the event loop alive.
 */
export async function waitWithTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  if (timeoutMs <= 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Initiates an IDE connection before loading workspace config and waits up to
 * `timeoutMs` for the initial IDE trust signal when IDE mode and folder trust
 * are both enabled.
 */
export async function syncInitialIdeTrust(
  settings: Settings,
  timeoutMs: number = IDE_INITIAL_CONNECT_TIMEOUT_MS,
): Promise<void> {
  if (!settings.ide?.enabled || !shouldWaitForIdeTrust(settings)) {
    return;
  }

  const connectPromise = IdeClient.getInstance()
    .then(async (ideClient) => {
      const status = ideClient.getConnectionStatus?.().status;
      if (status === IDEConnectionStatus.Connected) {
        return;
      }
      await ideClient.connect({ waitForInitialContextTimeoutMs: timeoutMs });
    })
    .catch((e) => {
      debugLogger.error('Failed to pre-connect IDE client:', e);
    });

  await waitWithTimeout(connectPromise, timeoutMs);
}

/**
 * Updates `LoadedSettings` and loads workspace `.env` when IDE trust is
 * available and differs from the trust state evaluated before connecting to
 * the IDE companion server.
 */
export function applyIdeTrustToSettings(
  settings: LoadedSettings,
  workspaceDir: string = process.cwd(),
): boolean {
  if (
    !settings.merged.ide?.enabled ||
    !shouldWaitForIdeTrust(settings.merged) ||
    typeof settings.setTrusted !== 'function'
  ) {
    return false;
  }

  const trustResult = isWorkspaceTrusted(settings.merged, workspaceDir);
  if (
    trustResult.source !== 'ide' ||
    trustResult.isTrusted === undefined ||
    trustResult.isTrusted === settings.isTrusted
  ) {
    return false;
  }

  if (trustResult.isTrusted) {
    loadEnvironment(settings.merged, workspaceDir);
  }
  settings.setTrusted(trustResult.isTrusted);
  return true;
}
