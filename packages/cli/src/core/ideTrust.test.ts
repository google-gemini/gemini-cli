/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  IdeClient,
  IDEConnectionStatus,
  ideContextStore,
  debugLogger,
} from '@google/gemini-cli-core';
import {
  loadEnvironment,
  type LoadedSettings,
  type Settings,
} from '../config/settings.js';
import {
  applyIdeTrustToSettings,
  shouldWaitForIdeTrust,
  waitWithTimeout,
  syncInitialIdeTrust,
} from './ideTrust.js';

vi.mock('../config/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/settings.js')>();
  return {
    ...actual,
    loadEnvironment: vi.fn(),
  };
});

vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    IdeClient: {
      getInstance: vi.fn(),
    },
  };
});

describe('ideTrust', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ideContextStore.clear();
    vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', '');
    vi.stubEnv('GEMINI_RESTRICTED_MODE', '');
  });

  afterEach(() => {
    ideContextStore.clear();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  describe('shouldWaitForIdeTrust', () => {
    it('returns true when folder trust is enabled and no env override is set', () => {
      const settings = {
        security: { folderTrust: { enabled: true } },
      } as Settings;
      expect(shouldWaitForIdeTrust(settings)).toBe(true);
    });

    it('returns false when folder trust is disabled', () => {
      const settings = {
        security: { folderTrust: { enabled: false } },
      } as Settings;
      expect(shouldWaitForIdeTrust(settings)).toBe(false);
    });

    it.each([
      ['GEMINI_CLI_TRUST_WORKSPACE', 'true'],
      ['GEMINI_CLI_TRUST_WORKSPACE', 'false'],
      ['GEMINI_RESTRICTED_MODE', 'true'],
    ])('returns false when %s=%s', (envVar, value) => {
      vi.stubEnv(envVar, value);
      const settings = {
        security: { folderTrust: { enabled: true } },
      } as Settings;
      expect(shouldWaitForIdeTrust(settings)).toBe(false);
    });
  });

  describe('waitWithTimeout', () => {
    it('resolves immediately when timeoutMs <= 0', async () => {
      const neverSettling = new Promise<void>(() => {});
      await expect(waitWithTimeout(neverSettling, 0)).resolves.toBeUndefined();
    });

    it('resolves when promise completes before timeout', async () => {
      await expect(
        waitWithTimeout(Promise.resolve('done'), 1000),
      ).resolves.toBeUndefined();
    });

    it('resolves when timeout expires on a hanging promise', async () => {
      vi.useFakeTimers();
      const neverSettling = new Promise<void>(() => {});
      let resolved = false;
      const waitPromise = waitWithTimeout(neverSettling, 250).then(() => {
        resolved = true;
      });

      await vi.advanceTimersByTimeAsync(249);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await waitPromise;
      expect(resolved).toBe(true);
    });
  });

  describe('syncInitialIdeTrust', () => {
    it('does nothing when ide.enabled is false', async () => {
      const settings = {
        ide: { enabled: false },
        security: { folderTrust: { enabled: true } },
      } as Settings;

      await syncInitialIdeTrust(settings, 100);
      expect(IdeClient.getInstance).not.toHaveBeenCalled();
    });

    it('does nothing when folder trust is disabled', async () => {
      const settings = {
        ide: { enabled: true },
        security: { folderTrust: { enabled: false } },
      } as Settings;

      await syncInitialIdeTrust(settings, 100);
      expect(IdeClient.getInstance).not.toHaveBeenCalled();
    });

    it('skips connect if IdeClient is already connected', async () => {
      const mockIdeClient = {
        getConnectionStatus: vi.fn().mockReturnValue({
          status: IDEConnectionStatus.Connected,
        }),
        connect: vi.fn(),
      };
      vi.mocked(IdeClient.getInstance).mockResolvedValue(
        mockIdeClient as unknown as IdeClient,
      );

      const settings = {
        ide: { enabled: true },
        security: { folderTrust: { enabled: true } },
      } as Settings;

      await syncInitialIdeTrust(settings, 200);
      expect(mockIdeClient.connect).not.toHaveBeenCalled();
    });

    it('connects with waitForInitialContextTimeoutMs when disconnected', async () => {
      const mockIdeClient = {
        getConnectionStatus: vi.fn().mockReturnValue({
          status: IDEConnectionStatus.Disconnected,
        }),
        connect: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(IdeClient.getInstance).mockResolvedValue(
        mockIdeClient as unknown as IdeClient,
      );

      const settings = {
        ide: { enabled: true },
        security: { folderTrust: { enabled: true } },
      } as Settings;

      await syncInitialIdeTrust(settings, 250);
      expect(mockIdeClient.connect).toHaveBeenCalledWith({
        waitForInitialContextTimeoutMs: 250,
      });
    });

    it('catches and logs connection errors without throwing', async () => {
      const errorSpy = vi
        .spyOn(debugLogger, 'error')
        .mockImplementation(() => {});
      vi.mocked(IdeClient.getInstance).mockRejectedValue(new Error('boom'));

      const settings = {
        ide: { enabled: true },
        security: { folderTrust: { enabled: true } },
      } as Settings;

      await expect(syncInitialIdeTrust(settings, 100)).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it('stops waiting after timeoutMs if connect hangs', async () => {
      vi.useFakeTimers();
      const mockIdeClient = {
        getConnectionStatus: vi.fn().mockReturnValue({
          status: IDEConnectionStatus.Disconnected,
        }),
        connect: vi.fn(() => new Promise<void>(() => {})),
      };
      vi.mocked(IdeClient.getInstance).mockResolvedValue(
        mockIdeClient as unknown as IdeClient,
      );

      const settings = {
        ide: { enabled: true },
        security: { folderTrust: { enabled: true } },
      } as Settings;

      const syncPromise = syncInitialIdeTrust(settings, 300);
      await vi.advanceTimersByTimeAsync(300);
      await expect(syncPromise).resolves.toBeUndefined();
    });
  });

  describe('applyIdeTrustToSettings', () => {
    it('loads workspace env and calls setTrusted(true) when IDE reports trusted and settings were untrusted', () => {
      ideContextStore.set({
        workspaceState: { openFiles: [], isTrusted: true },
      });
      const setTrusted = vi.fn();
      const loadedSettings = {
        isTrusted: false,
        merged: {
          ide: { enabled: true },
          security: { folderTrust: { enabled: true } },
        },
        setTrusted,
      } as unknown as LoadedSettings;

      const updated = applyIdeTrustToSettings(loadedSettings, '/tmp/project');

      expect(updated).toBe(true);
      expect(loadEnvironment).toHaveBeenCalledWith(
        loadedSettings.merged,
        '/tmp/project',
      );
      expect(setTrusted).toHaveBeenCalledWith(true);
    });

    it('calls setTrusted(false) without loading workspace env when IDE reports untrusted and settings were trusted', () => {
      ideContextStore.set({
        workspaceState: { openFiles: [], isTrusted: false },
      });
      const setTrusted = vi.fn();
      const loadedSettings = {
        isTrusted: true,
        merged: {
          ide: { enabled: true },
          security: { folderTrust: { enabled: true } },
        },
        setTrusted,
      } as unknown as LoadedSettings;

      const updated = applyIdeTrustToSettings(loadedSettings, '/tmp/project');

      expect(updated).toBe(true);
      expect(loadEnvironment).not.toHaveBeenCalled();
      expect(setTrusted).toHaveBeenCalledWith(false);
    });

    it('returns false when IDE trust is not set in ideContextStore', () => {
      const setTrusted = vi.fn();
      const loadedSettings = {
        isTrusted: false,
        merged: {
          ide: { enabled: true },
          security: { folderTrust: { enabled: true } },
        },
        setTrusted,
      } as unknown as LoadedSettings;

      const updated = applyIdeTrustToSettings(loadedSettings, '/tmp/project');

      expect(updated).toBe(false);
      expect(loadEnvironment).not.toHaveBeenCalled();
      expect(setTrusted).not.toHaveBeenCalled();
    });

    it('returns false when ide.enabled is false or env override is active', () => {
      ideContextStore.set({
        workspaceState: { openFiles: [], isTrusted: true },
      });
      const setTrusted = vi.fn();
      const ideDisabledSettings = {
        isTrusted: false,
        merged: {
          ide: { enabled: false },
          security: { folderTrust: { enabled: true } },
        },
        setTrusted,
      } as unknown as LoadedSettings;

      expect(applyIdeTrustToSettings(ideDisabledSettings, '/tmp/project')).toBe(
        false,
      );

      vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', 'false');
      const ideEnabledSettings = {
        isTrusted: false,
        merged: {
          ide: { enabled: true },
          security: { folderTrust: { enabled: true } },
        },
        setTrusted,
      } as unknown as LoadedSettings;

      expect(applyIdeTrustToSettings(ideEnabledSettings, '/tmp/project')).toBe(
        false,
      );
      expect(setTrusted).not.toHaveBeenCalled();
    });

    it('returns false when settings.isTrusted already matches IDE trust', () => {
      ideContextStore.set({
        workspaceState: { openFiles: [], isTrusted: true },
      });
      const setTrusted = vi.fn();
      const loadedSettings = {
        isTrusted: true,
        merged: {
          ide: { enabled: true },
          security: { folderTrust: { enabled: true } },
        },
        setTrusted,
      } as unknown as LoadedSettings;

      expect(applyIdeTrustToSettings(loadedSettings, '/tmp/project')).toBe(
        false,
      );
      expect(loadEnvironment).not.toHaveBeenCalled();
      expect(setTrusted).not.toHaveBeenCalled();
    });
  });
});
