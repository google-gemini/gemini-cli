/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  type Mock,
  type Mocked,
} from 'vitest';
import { GeminiAgent } from './acpRpcDispatcher.js';
import { AcpSessionManager } from './acpSessionManager.js';
import * as acp from '@agentclientprotocol/sdk';
import {
  AuthType,
  type Config,
  type MessageBus,
  type Storage,
} from '@google/gemini-cli-core';
import type { LoadedSettings } from '../config/settings.js';
import { loadCliConfig, type CliArgs } from '../config/config.js';
import { loadSettings } from '../config/settings.js';

vi.mock('../config/config.js', () => ({
  loadCliConfig: vi.fn(),
}));

vi.mock('../config/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/settings.js')>();
  return {
    ...actual,
    loadSettings: vi.fn(),
  };
});

describe('ACP session/close support (Issue #30231)', () => {
  let mockConfig: Mocked<Config>;
  let mockSettings: Mocked<LoadedSettings>;
  let mockArgv: CliArgs;
  let mockConnection: Mocked<acp.AgentSideConnection>;
  let agent: GeminiAgent;
  let manager: AcpSessionManager;

  beforeEach(() => {
    mockConfig = {
      refreshAuth: vi.fn(),
      initialize: vi.fn(),
      waitForMcpInit: vi.fn(),
      getFileSystemService: vi.fn(),
      setFileSystemService: vi.fn(),
      getContentGeneratorConfig: vi
        .fn()
        .mockReturnValue({ apiKey: 'test-key' }),
      getActiveModel: vi.fn().mockReturnValue('gemini-pro'),
      getModel: vi.fn().mockReturnValue('gemini-pro'),
      getGeminiClient: vi.fn().mockReturnValue({
        startChat: vi.fn().mockResolvedValue({}),
        resumeChat: vi.fn().mockResolvedValue(undefined),
        getChat: vi.fn().mockReturnValue({}),
      }),
      getMessageBus: vi.fn().mockReturnValue({
        publish: vi.fn(),
        subscribe: vi.fn(),
        unsubscribe: vi.fn(),
      }),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      isPlanEnabled: vi.fn().mockReturnValue(true),
      isAutoMemoryEnabled: vi.fn().mockReturnValue(false),
      getGemini31LaunchedSync: vi.fn().mockReturnValue(false),
      getHasAccessToPreviewModel: vi.fn().mockReturnValue(false),
      getCheckpointingEnabled: vi.fn().mockReturnValue(false),
      getDisableAlwaysAllow: vi.fn().mockReturnValue(false),
      validatePathAccess: vi.fn().mockReturnValue(null),
      getWorkspaceContext: vi.fn().mockReturnValue({
        addReadOnlyPath: vi.fn(),
        getDirectories: vi.fn().mockReturnValue(['/tmp']),
      }),
      getPolicyEngine: vi.fn().mockReturnValue({
        addRule: vi.fn(),
      }),
      messageBus: {
        publish: vi.fn(),
        subscribe: vi.fn(),
        unsubscribe: vi.fn(),
      } as unknown as MessageBus,
      storage: {
        getWorkspaceAutoSavedPolicyPath: vi.fn(),
        getAutoSavedPolicyPath: vi.fn(),
      } as unknown as Storage,
      get config() {
        return this;
      },
    } as unknown as Mocked<Config>;

    mockSettings = {
      merged: {
        security: { auth: { selectedType: 'login_with_google' } },
        mcpServers: {},
      },
      setValue: vi.fn(),
    } as unknown as Mocked<LoadedSettings>;
    mockArgv = {} as unknown as CliArgs;
    mockConnection = {
      sessionUpdate: vi.fn(),
      requestPermission: vi.fn(),
    } as unknown as Mocked<acp.AgentSideConnection>;

    (loadCliConfig as unknown as Mock).mockResolvedValue(mockConfig);
    (loadSettings as unknown as Mock).mockImplementation(() => ({
      merged: {
        security: {
          auth: { selectedType: AuthType.LOGIN_WITH_GOOGLE },
          enablePermanentToolApproval: true,
        },
        mcpServers: {},
      },
      setValue: vi.fn(),
    }));

    agent = new GeminiAgent(mockConfig, mockSettings, mockArgv, mockConnection);
    manager = new AcpSessionManager(mockSettings, mockArgv, mockConnection);
  });

  it('should advertise sessionCapabilities.close in initialize response', async () => {
    const response = await agent.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    });

    expect(response.agentCapabilities?.sessionCapabilities).toBeDefined();
    expect(response.agentCapabilities?.sessionCapabilities?.close).toEqual({});
  });

  it('should implement unstable_closeSession on GeminiAgent and delegate to sessionManager', async () => {
    const closeSessionMock = vi.fn().mockResolvedValue({});
    (
      agent as unknown as { sessionManager: { closeSession: Mock } }
    ).sessionManager = {
      closeSession: closeSessionMock,
    };

    const result = await agent.unstable_closeSession({
      sessionId: 'test-session-id',
    });

    expect(closeSessionMock).toHaveBeenCalledWith({
      sessionId: 'test-session-id',
    });
    expect(result).toEqual({});
  });

  it('should implement closeSession on AcpSessionManager to remove and dispose the session', async () => {
    const response = await manager.newSession(
      {
        cwd: '/tmp',
        mcpServers: [],
      },
      {},
    );

    const session = manager.getSession(response.sessionId);
    expect(session).toBeDefined();
    const disposeSpy = vi.spyOn(session!, 'dispose');

    const result = await manager.closeSession({
      sessionId: response.sessionId,
    });

    expect(result).toEqual({});
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(manager.getSession(response.sessionId)).toBeUndefined();
  });

  it('should throw acp.RequestError(-32602) when closing a non-existent session', async () => {
    await expect(
      manager.closeSession({
        sessionId: 'non-existent-id',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const reqErr = err as acp.RequestError;
      return (
        reqErr.code === -32602 && reqErr.message.includes('Session not found')
      );
    });
  });

  it('should handle session/close over ACP connection without methodNotFound (-32601)', async () => {
    const clientToServer = new TransformStream();
    const serverToClient = new TransformStream();

    const agentStream = {
      writable: serverToClient.writable,
      readable: clientToServer.readable,
    };
    const clientStream = {
      writable: clientToServer.writable,
      readable: serverToClient.readable,
    };

    new acp.AgentSideConnection(() => agent, agentStream);
    const clientConn = new acp.ClientSideConnection(
      () => ({
        requestPermission: vi.fn(),
        sessionUpdate: vi.fn(),
      }),
      clientStream,
    );

    await clientConn.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
    });

    // Create a new session via connection
    const newSessionRes = await clientConn.newSession({
      cwd: '/tmp',
      mcpServers: [],
    });
    expect(newSessionRes.sessionId).toBeDefined();

    // Now close session via connection
    const closeRes = await clientConn.unstable_closeSession({
      sessionId: newSessionRes.sessionId,
    });
    expect(closeRes).toEqual({});

    // Verify session is no longer accessible via connection prompt
    await expect(
      clientConn.prompt({
        sessionId: newSessionRes.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const reqErr = err as acp.RequestError;
      return (
        reqErr.code === -32602 && reqErr.message.includes('Session not found')
      );
    });
  });

  it('should gracefully cancel in-flight prompt when session is closed', async () => {
    const response = await manager.newSession(
      {
        cwd: '/tmp',
        mcpServers: [],
      },
      {},
    );

    const session = manager.getSession(response.sessionId);
    expect(session).toBeDefined();

    // Trigger prompt and close session concurrently
    const promptPromise = session!.prompt({
      sessionId: response.sessionId,
      prompt: [{ type: 'text', text: 'test query' }],
    });

    await manager.closeSession({
      sessionId: response.sessionId,
    });

    const promptResult = await promptPromise;
    expect(promptResult.stopReason).toBe('cancelled');
    expect(manager.getSession(response.sessionId)).toBeUndefined();
  });

  it('should gracefully handle abort when resolving prompt file resources', async () => {
    const response = await manager.newSession(
      {
        cwd: '/tmp',
        mcpServers: [],
      },
      {},
    );

    const session = manager.getSession(response.sessionId);
    expect(session).toBeDefined();

    mockConfig.getFileService = vi.fn().mockImplementation(() => {
      void manager.closeSession({ sessionId: response.sessionId });
      return {
        shouldIgnoreFile: vi.fn().mockReturnValue(false),
      };
    });

    const promptResult = await session!.prompt({
      sessionId: response.sessionId,
      prompt: [
        {
          type: 'resource_link',
          uri: 'file:///tmp/test.txt',
          name: 'test.txt',
        },
      ],
    });

    expect(promptResult.stopReason).toBe('cancelled');
  });
});
