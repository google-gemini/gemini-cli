/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { initializeApp } from './initializer.js';
import { IDE_INITIAL_CONNECT_TIMEOUT_MS } from './ideTrust.js';
import {
  IdeClient,
  IDEConnectionStatus,
  logIdeConnection,
  logCliConfiguration,
  type Config,
} from '@google/gemini-cli-core';
import { performInitialAuth } from './auth.js';
import { validateTheme } from './theme.js';
import { type LoadedSettings } from '../config/settings.js';

vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    IdeClient: {
      getInstance: vi.fn(),
    },
    logIdeConnection: vi.fn(),
    logCliConfiguration: vi.fn(),
    StartSessionEvent: vi.fn(),
    IdeConnectionEvent: vi.fn(),
  };
});

vi.mock('./auth.js', () => ({
  performInitialAuth: vi.fn(),
}));

vi.mock('./theme.js', () => ({
  validateTheme: vi.fn(),
}));

describe('initializer', () => {
  let mockConfig: {
    getToolRegistry: ReturnType<typeof vi.fn>;
    getIdeMode: ReturnType<typeof vi.fn>;
    getGeminiMdFileCount: ReturnType<typeof vi.fn>;
  };
  let mockSettings: LoadedSettings;
  let mockIdeClient: {
    connect: ReturnType<typeof vi.fn>;
    getConnectionStatus?: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', '');
    vi.stubEnv('GEMINI_RESTRICTED_MODE', '');
    mockConfig = {
      getToolRegistry: vi.fn(),
      getIdeMode: vi.fn().mockReturnValue(false),
      getGeminiMdFileCount: vi.fn().mockReturnValue(5),
    };
    mockSettings = {
      merged: {
        security: {
          auth: {
            selectedType: 'oauth',
          },
        },
      },
    } as unknown as LoadedSettings;
    mockIdeClient = {
      connect: vi.fn(),
    };
    vi.mocked(IdeClient.getInstance).mockResolvedValue(
      mockIdeClient as unknown as IdeClient,
    );
    vi.mocked(performInitialAuth).mockResolvedValue({
      authError: null,
      accountSuspensionInfo: null,
    });
    vi.mocked(validateTheme).mockReturnValue(null);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('should initialize correctly in non-IDE mode', async () => {
    const result = await initializeApp(
      mockConfig as unknown as Config,
      mockSettings,
    );

    expect(result).toEqual({
      authError: null,
      accountSuspensionInfo: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      geminiMdFileCount: 5,
    });
    expect(performInitialAuth).toHaveBeenCalledWith(mockConfig, 'oauth');
    expect(validateTheme).toHaveBeenCalledWith(mockSettings);
    expect(logCliConfiguration).toHaveBeenCalled();
    expect(IdeClient.getInstance).not.toHaveBeenCalled();
  });

  it('should initialize correctly in IDE mode', async () => {
    mockConfig.getIdeMode.mockReturnValue(true);
    const result = await initializeApp(
      mockConfig as unknown as Config,
      mockSettings,
    );

    // Wait for the background promise to resolve
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(result).toEqual({
      authError: null,
      accountSuspensionInfo: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      geminiMdFileCount: 5,
    });
    expect(IdeClient.getInstance).toHaveBeenCalled();
    expect(mockIdeClient.connect).toHaveBeenCalled();
    expect(logIdeConnection).toHaveBeenCalledWith(
      mockConfig as unknown as Config,
      expect.any(Object),
    );
  });

  it('should await IDE connection with context timeout when folder trust is enabled', async () => {
    mockConfig.getIdeMode.mockReturnValue(true);
    let resolveConnect!: () => void;
    let connectResolved = false;
    mockIdeClient.connect.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveConnect = () => {
            connectResolved = true;
            resolve();
          };
        }),
    );

    let initDone = false;
    const initPromise = initializeApp(
      mockConfig as unknown as Config,
      mockSettings,
    ).then((res) => {
      initDone = true;
      return res;
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(initDone).toBe(false);
    expect(mockIdeClient.connect).toHaveBeenCalledWith({
      waitForInitialContextTimeoutMs: IDE_INITIAL_CONNECT_TIMEOUT_MS,
    });

    resolveConnect();
    await initPromise;
    expect(connectResolved).toBe(true);
    expect(initDone).toBe(true);
  });

  it('should not block startup in IDE mode when folder trust is disabled', async () => {
    mockConfig.getIdeMode.mockReturnValue(true);
    mockSettings = {
      merged: {
        security: {
          auth: { selectedType: 'oauth' },
          folderTrust: { enabled: false },
        },
      },
    } as unknown as LoadedSettings;
    mockIdeClient.connect.mockImplementation(() => new Promise<void>(() => {}));

    const result = await initializeApp(
      mockConfig as unknown as Config,
      mockSettings,
    );

    expect(result.authError).toBeNull();
    expect(mockIdeClient.connect).toHaveBeenCalledWith(undefined);
  });

  it('should skip reconnecting when IdeClient is already connected', async () => {
    mockConfig.getIdeMode.mockReturnValue(true);
    mockIdeClient.getConnectionStatus = vi.fn().mockReturnValue({
      status: IDEConnectionStatus.Connected,
    });

    await initializeApp(mockConfig as unknown as Config, mockSettings);

    expect(mockIdeClient.connect).not.toHaveBeenCalled();
    expect(logIdeConnection).toHaveBeenCalledWith(
      mockConfig as unknown as Config,
      expect.any(Object),
    );
  });

  it('should not block a second time when IdeClient is already connecting', async () => {
    mockConfig.getIdeMode.mockReturnValue(true);
    mockIdeClient.getConnectionStatus = vi.fn().mockReturnValue({
      status: IDEConnectionStatus.Connecting,
    });
    mockIdeClient.connect.mockImplementation(() => new Promise<void>(() => {}));

    const result = await initializeApp(
      mockConfig as unknown as Config,
      mockSettings,
    );

    expect(result.authError).toBeNull();
    expect(mockIdeClient.connect).toHaveBeenCalledTimes(1);
    expect(logIdeConnection).not.toHaveBeenCalled();
  });

  it('should stop waiting after IDE_INITIAL_CONNECT_TIMEOUT_MS if IDE connection hangs', async () => {
    vi.useFakeTimers();
    mockConfig.getIdeMode.mockReturnValue(true);
    mockIdeClient.connect.mockImplementation(() => new Promise<void>(() => {}));

    let initDone = false;
    const initPromise = initializeApp(
      mockConfig as unknown as Config,
      mockSettings,
    ).then(() => {
      initDone = true;
    });

    await vi.advanceTimersByTimeAsync(IDE_INITIAL_CONNECT_TIMEOUT_MS - 1);
    expect(initDone).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await initPromise;
    expect(initDone).toBe(true);
  });

  it('should handle auth error', async () => {
    vi.mocked(performInitialAuth).mockResolvedValue({
      authError: 'Auth failed',
      accountSuspensionInfo: null,
    });
    const result = await initializeApp(
      mockConfig as unknown as Config,
      mockSettings,
    );

    expect(result.authError).toBe('Auth failed');
    expect(result.shouldOpenAuthDialog).toBe(true);
  });

  it('should handle undefined auth type', async () => {
    mockSettings.merged.security.auth.selectedType = undefined;
    const result = await initializeApp(
      mockConfig as unknown as Config,
      mockSettings,
    );

    expect(result.shouldOpenAuthDialog).toBe(true);
  });

  it('should handle theme error', async () => {
    vi.mocked(validateTheme).mockReturnValue('Theme not found');
    const result = await initializeApp(
      mockConfig as unknown as Config,
      mockSettings,
    );

    expect(result.themeError).toBe('Theme not found');
  });
});
