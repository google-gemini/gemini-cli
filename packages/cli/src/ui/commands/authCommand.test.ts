/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { authCommand } from './authCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { SettingScope } from '../../config/settings.js';
import { MessageType } from '../types.js';
import type { GeminiClient } from '@google/gemini-cli-core';

vi.mock('@google/gemini-cli-core', async () => {
  const actual = await vi.importActual('@google/gemini-cli-core');
  return {
    ...actual,
    clearApiKey: vi.fn().mockResolvedValue(undefined),
    clearCachedCredentialFile: vi.fn().mockResolvedValue(undefined),
  };
});

describe('authCommand', () => {
  let mockContext: CommandContext;

  beforeEach(() => {
    mockContext = createMockCommandContext({
      services: {
        agentContext: {
          geminiClient: {
            stripThoughtsFromHistory: vi.fn(),
          },
        },
      },
    });
    // Add setValue mock to settings
    mockContext.services.settings.setValue = vi.fn();
    vi.clearAllMocks();
  });

  it('should have subcommands: signin and signout', () => {
    expect(authCommand.subCommands).toBeDefined();
    expect(authCommand.subCommands).toHaveLength(2);
    expect(authCommand.subCommands?.[0]?.name).toBe('signin');
    expect(authCommand.subCommands?.[0]?.altNames).toContain('login');
    expect(authCommand.subCommands?.[1]?.name).toBe('signout');
    expect(authCommand.subCommands?.[1]?.altNames).toContain('logout');
  });

  it('should return a dialog action to open the auth dialog when called with no args', () => {
    if (!authCommand.action) {
      throw new Error('The auth command must have an action.');
    }

    const result = authCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'auth',
    });
  });

  it('should have the correct name and description', () => {
    expect(authCommand.name).toBe('auth');
    expect(authCommand.description).toBe('Manage authentication');
  });

  describe('auth signin subcommand', () => {
    it('should return auth dialog action', () => {
      const loginCommand = authCommand.subCommands?.[0];
      expect(loginCommand?.name).toBe('signin');
      const result = loginCommand!.action!(mockContext, '');
      expect(result).toEqual({ type: 'dialog', dialog: 'auth' });
    });
  });

  describe('auth signout subcommand', () => {
    it('should clear both cached OAuth credentials and saved API key', async () => {
      const logoutCommand = authCommand.subCommands?.[1];
      expect(logoutCommand?.name).toBe('signout');

      const { clearApiKey, clearCachedCredentialFile } = await import(
        '@google/gemini-cli-core'
      );

      await logoutCommand!.action!(mockContext, '');

      expect(clearCachedCredentialFile).toHaveBeenCalledOnce();
      expect(clearApiKey).toHaveBeenCalledOnce();
    });

    it('should still clear API key and surface error when clearing OAuth credentials fails', async () => {
      const logoutCommand = authCommand.subCommands?.[1];
      const { clearApiKey, clearCachedCredentialFile } = await import(
        '@google/gemini-cli-core'
      );
      vi.mocked(clearCachedCredentialFile).mockRejectedValueOnce(
        new Error('OAuth permission denied'),
      );

      const result = await logoutCommand!.action!(mockContext, '');

      expect(clearApiKey).toHaveBeenCalledOnce();
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Failed to clear OAuth credentials: OAuth permission denied',
        },
        expect.any(Number),
      );
      expect(result).toEqual({ type: 'logout' });
    });

    it('should surface error when clearing saved API key fails', async () => {
      const logoutCommand = authCommand.subCommands?.[1];
      const { clearApiKey, clearCachedCredentialFile } = await import(
        '@google/gemini-cli-core'
      );
      vi.mocked(clearApiKey).mockRejectedValueOnce(
        new Error('Keychain locked'),
      );

      const result = await logoutCommand!.action!(mockContext, '');

      expect(clearCachedCredentialFile).toHaveBeenCalledOnce();
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Failed to clear cached API key: Keychain locked',
        },
        expect.any(Number),
      );
      expect(result).toEqual({ type: 'logout' });
    });

    it('should clear selectedAuthType setting', async () => {
      const logoutCommand = authCommand.subCommands?.[1];

      await logoutCommand!.action!(mockContext, '');

      expect(mockContext.services.settings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'security.auth.selectedType',
        undefined,
      );
    });

    it('should strip thoughts from history', async () => {
      const logoutCommand = authCommand.subCommands?.[1];
      const mockStripThoughts = vi.fn();
      const mockClient = {
        stripThoughtsFromHistory: mockStripThoughts,
      } as unknown as GeminiClient;
      if (mockContext.services.agentContext?.config) {
        mockContext.services.agentContext.config.getGeminiClient = vi.fn(
          () => mockClient,
        );
      }

      await logoutCommand!.action!(mockContext, '');

      expect(
        mockContext.services.agentContext?.geminiClient
          .stripThoughtsFromHistory,
      ).toHaveBeenCalled();
    });

    it('should return logout action to signal explicit state change', async () => {
      const logoutCommand = authCommand.subCommands?.[1];
      const result = await logoutCommand!.action!(mockContext, '');

      expect(result).toEqual({ type: 'logout' });
    });

    it('should handle missing config gracefully', async () => {
      const logoutCommand = authCommand.subCommands?.[1];
      mockContext.services.agentContext = null;

      const result = await logoutCommand!.action!(mockContext, '');

      expect(result).toEqual({ type: 'logout' });
    });
  });
});
