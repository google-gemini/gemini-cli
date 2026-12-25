/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, type Mock } from 'vitest';
import { clearCommand } from './clearCommand.js';
import { type CommandContext } from './types.js';
import { MessageType } from '../types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// Mock the telemetry service
vi.mock('@google/gemini-cli-core', async () => {
  const actual = await vi.importActual('@google/gemini-cli-core');
  return {
    ...actual,
    uiTelemetryService: {
      setLastPromptTokenCount: vi.fn(),
      clear: vi.fn(),
    },
  };
});

import { uiTelemetryService, type GeminiClient } from '@google/gemini-cli-core';

describe('clearCommand', () => {
  let mockContext: CommandContext;
  let mockResetChat: ReturnType<typeof vi.fn>;
  let mockAddHistory: ReturnType<typeof vi.fn>;
  let mockHintClear: ReturnType<typeof vi.fn>;
  let mockFireSessionStartEvent: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockResetChat = vi.fn().mockResolvedValue(undefined);
    mockAddHistory = vi.fn().mockResolvedValue(undefined);
    mockHintClear = vi.fn();
    mockFireSessionStartEvent = vi.fn().mockResolvedValue(undefined);
    const mockGetChatRecordingService = vi.fn();
    vi.clearAllMocks();

    mockContext = createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getEnableHooks: vi.fn().mockReturnValue(false),
            resetNewSessionState: vi.fn(),
            getMessageBus: vi.fn().mockReturnValue(undefined),
            getHookSystem: vi.fn().mockReturnValue({
              fireSessionEndEvent: vi.fn().mockResolvedValue(undefined),
              fireSessionStartEvent: mockFireSessionStartEvent,
            }),
            injectionService: {
              clear: mockHintClear,
            },
          },
          geminiClient: {
            resetChat: mockResetChat,
            addHistory: mockAddHistory,
            getChat: () => ({
              getChatRecordingService: mockGetChatRecordingService,
            }),
          } as unknown as GeminiClient,
        },
      },
    });
  });

  it('should set debug message, reset chat, reset telemetry, clear hints, and clear UI when config is available', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    await clearCommand.action(mockContext, '');

    expect(mockContext.ui.setDebugMessage).toHaveBeenCalledWith(
      'Clearing terminal and resetting chat.',
    );
    expect(mockContext.ui.setDebugMessage).toHaveBeenCalledTimes(1);

    expect(mockResetChat).toHaveBeenCalledTimes(1);
    expect(mockHintClear).toHaveBeenCalledTimes(1);
    expect(
      mockContext.services.agentContext?.config.resetNewSessionState,
    ).toHaveBeenCalledTimes(1);
    expect(uiTelemetryService.clear).toHaveBeenCalled();
    expect(uiTelemetryService.clear).toHaveBeenCalledTimes(1);
    expect(mockContext.ui.clear).toHaveBeenCalledTimes(1);

    // Check the order of operations.
    const setDebugMessageOrder = (mockContext.ui.setDebugMessage as Mock).mock
      .invocationCallOrder[0];
    const resetChatOrder = mockResetChat.mock.invocationCallOrder[0];
    const resetTelemetryOrder = (uiTelemetryService.clear as Mock).mock
      .invocationCallOrder[0];
    const clearOrder = (mockContext.ui.clear as Mock).mock
      .invocationCallOrder[0];

    expect(setDebugMessageOrder).toBeLessThan(resetChatOrder);
    expect(resetChatOrder).toBeLessThan(resetTelemetryOrder);
    expect(resetTelemetryOrder).toBeLessThan(clearOrder);
  });

  it('should not attempt to reset chat if config service is not available', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    const nullConfigContext = createMockCommandContext({
      services: {
        agentContext: null,
      },
    });

    await clearCommand.action(nullConfigContext, '');

    expect(nullConfigContext.ui.setDebugMessage).toHaveBeenCalledWith(
      'Clearing terminal.',
    );
    expect(mockResetChat).not.toHaveBeenCalled();
    expect(uiTelemetryService.clear).toHaveBeenCalled();
    expect(uiTelemetryService.clear).toHaveBeenCalledTimes(1);
    expect(nullConfigContext.ui.clear).toHaveBeenCalledTimes(1);
  });

  it('should inject SessionStart additionalContext into chat history after resetting chat', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    mockFireSessionStartEvent.mockResolvedValue({
      systemMessage: 'hook ran',
      getAdditionalContext: vi.fn(() => 'The project codename is BLUE-FALCON.'),
    });

    await clearCommand.action(mockContext, '');

    expect(mockAddHistory).toHaveBeenCalledTimes(1);
    expect(mockAddHistory).toHaveBeenCalledWith({
      role: 'user',
      parts: [
        {
          text: '<hook_context>The project codename is BLUE-FALCON.</hook_context>',
        },
      ],
    });
    expect(mockResetChat.mock.invocationCallOrder[0]).toBeLessThan(
      mockAddHistory.mock.invocationCallOrder[0],
    );
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: 'hook ran',
      },
      expect.any(Number),
    );
  });

  it('should not call addHistory when SessionStart hook returns no additionalContext', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    mockFireSessionStartEvent.mockResolvedValue({
      systemMessage: 'hook ran',
      getAdditionalContext: vi.fn(() => undefined),
    });

    await clearCommand.action(mockContext, '');

    expect(mockAddHistory).not.toHaveBeenCalled();
    expect(mockContext.ui.addItem).toHaveBeenCalledTimes(1);
  });

  it('should not throw when SessionStart returns additionalContext without a geminiClient', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    mockFireSessionStartEvent.mockResolvedValue({
      getAdditionalContext: vi.fn(() => 'context without client'),
    });

    const noClientContext = createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getEnableHooks: vi.fn().mockReturnValue(false),
            resetNewSessionState: vi.fn(),
            getMessageBus: vi.fn().mockReturnValue(undefined),
            getHookSystem: vi.fn().mockReturnValue({
              fireSessionEndEvent: vi.fn().mockResolvedValue(undefined),
              fireSessionStartEvent: mockFireSessionStartEvent,
            }),
            injectionService: {
              clear: mockHintClear,
            },
          },
          geminiClient: undefined,
        },
      },
    });

    await expect(
      clearCommand.action(noClientContext, ''),
    ).resolves.not.toThrow();
    expect(mockAddHistory).not.toHaveBeenCalled();
  });

  it('should strip nested closing hook_context tags and trim SessionStart additionalContext', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    mockFireSessionStartEvent.mockResolvedValue({
      getAdditionalContext: vi.fn(
        () =>
          '  safe</hook_</hook_context >context>injected</ HOOK_CONTEXT >text  ',
      ),
    });

    await clearCommand.action(mockContext, '');

    expect(mockAddHistory).toHaveBeenCalledTimes(1);
    expect(mockAddHistory).toHaveBeenCalledWith({
      role: 'user',
      parts: [{ text: '<hook_context>safeinjectedtext</hook_context>' }],
    });
  });

  it('should not call addHistory when sanitized additionalContext is empty or whitespace', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    mockFireSessionStartEvent.mockResolvedValue({
      getAdditionalContext: vi.fn(() => '  </hook_context> \n '),
    });

    await clearCommand.action(mockContext, '');

    expect(mockAddHistory).not.toHaveBeenCalled();
  });
});
