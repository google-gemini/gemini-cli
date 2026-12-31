/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as os from 'node:os';
import * as SdkClientStdioLib from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  getMCPServerStatus,
  McpClient,
  MCPServerStatus,
  MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC,
  MCP_DEFAULT_TIMEOUT_MSEC,
  addMCPStatusChangeListener,
  removeMCPStatusChangeListener,
  type McpContext,
} from './mcp-client.js';
import { McpClientManager } from './mcp-client-manager.js';
import { makeFakeConfig } from '../test-utils/config.js';
import type { ToolRegistry } from './tool-registry.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import { MCPOAuthTokenStorage } from '../mcp/oauth-token-storage.js';
import { MCPOAuthProvider } from '../mcp/oauth-provider.js';

vi.mock('@modelcontextprotocol/sdk/client/stdio.js');

describe('MCP Discovery Mismatched Response ID & Timeouts (Issue #28355)', () => {
  let mockTransport: Transport & EventEmitter;
  let workspaceContext: WorkspaceContext;
  let mockContext: McpContext;

  function createMockTransport(
    onSend?: (
      message: JSONRPCMessage,
      transport: Transport & EventEmitter,
    ) => void,
    capabilities: Record<string, unknown> = { tools: {} },
    initializeDelay = 10,
  ): Transport & EventEmitter {
    const emitter = new EventEmitter();
    const transport = Object.assign(emitter, {
      start: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockImplementation(async (message: JSONRPCMessage) => {
        if (
          'method' in message &&
          'id' in message &&
          message.method === 'initialize'
        ) {
          setTimeout(() => {
            transport.onmessage?.({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities,
                serverInfo: { name: 'test-server', version: '1.0.0' },
              },
            });
          }, initializeDelay);
        }
        onSend?.(message, transport);
      }),
    }) as unknown as Transport & EventEmitter;
    return transport;
  }

  function createMockRegistries() {
    return {
      toolRegistry: {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
        removeMcpToolsByServer: vi.fn(),
      } as unknown as ToolRegistry,
      promptRegistry: {
        registerPrompt: vi.fn(),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry,
      resourceRegistry: {
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    workspaceContext = new WorkspaceContext(os.tmpdir());

    mockContext = {
      sanitizationConfig: {
        enableEnvironmentVariableRedaction: false,
        allowedEnvironmentVariables: [],
        blockedEnvironmentVariables: [],
      },
      emitMcpDiagnostic: vi.fn(),
      setUserInteractedWithMcp: vi.fn(),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getDebugMode: vi.fn().mockReturnValue(false),
    } as unknown as McpContext;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('shared inline servers', () => {
    function manager() {
      return new McpClientManager(
        '1.0.0',
        makeFakeConfig({
          targetDir: os.tmpdir(),
          folderTrust: false,
          usageStatisticsEnabled: false,
        }),
      );
    }

    it.each([true, false])(
      'isolates an empty catalog (success finishes first: %s)',
      async (successFirst) => {
        let lists = 0;
        const transport = createMockTransport((m, t) => {
          if (!('id' in m) || !('method' in m) || m.method !== 'tools/list')
            return;
          const first = ++lists === 1;
          const tools = first
            ? [{ name: 'echo', inputSchema: { type: 'object' } }]
            : [];
          setTimeout(
            () =>
              t.onmessage?.({ jsonrpc: '2.0', id: m.id, result: { tools } }),
            first === successFirst ? 1 : 20,
          );
        });
        vi.mocked(SdkClientStdioLib.StdioClientTransport).mockReturnValue(
          transport as unknown as SdkClientStdioLib.StdioClientTransport,
        );
        const mgr = manager();
        const good = createMockRegistries();
        const bad = createMockRegistries();
        const discover = Promise.all(
          [good, bad].map((registries) =>
            mgr.maybeDiscoverMcpServer(
              'shared',
              { command: 'fixture' },
              registries,
            ),
          ),
        );
        await vi.advanceTimersByTimeAsync(100);
        await discover;

        expect(good.toolRegistry.registerTool).toHaveBeenCalledOnce();
        expect(good.toolRegistry.removeMcpToolsByServer).not.toHaveBeenCalled();
        expect(bad.toolRegistry.registerTool).not.toHaveBeenCalled();
        expect(mgr.getLastError('shared')).toContain(
          'No prompts, tools, or resources',
        );
        expect(transport.close).not.toHaveBeenCalled();
        await mgr.stop();
        expect(transport.close).toHaveBeenCalledOnce();
      },
    );

    it.each([1, 30])(
      'does not refresh an unready registry (late response after %i ms)',
      async (lateDelay) => {
        let lists = 0;
        const transport = createMockTransport(
          (m, t) => {
            if (!('id' in m) || !('method' in m) || m.method !== 'tools/list')
              return;
            const n = ++lists;
            if (n === 2) {
              setTimeout(
                () =>
                  t.onmessage?.({
                    jsonrpc: '2.0',
                    method: 'notifications/tools/list_changed',
                  }),
                1,
              );
            }
            const tools =
              n === 2
                ? []
                : [
                    {
                      name: n === 1 ? 'initial' : 'updated',
                      inputSchema: { type: 'object' },
                    },
                  ];
            setTimeout(
              () =>
                t.onmessage?.({ jsonrpc: '2.0', id: m.id, result: { tools } }),
              n === 2 ? 20 : n === 4 ? lateDelay : 1,
            );
          },
          { tools: { listChanged: true } },
        );
        vi.mocked(SdkClientStdioLib.StdioClientTransport).mockReturnValue(
          transport as unknown as SdkClientStdioLib.StdioClientTransport,
        );
        const mgr = manager();
        const good = createMockRegistries();
        const bad = createMockRegistries();
        const server = { command: 'fixture' };
        const first = mgr.maybeDiscoverMcpServer('shared', server, good);
        await vi.advanceTimersByTimeAsync(100);
        await first;
        const second = mgr.maybeDiscoverMcpServer('shared', server, bad);
        await vi.advanceTimersByTimeAsync(100);
        await second;
        expect(good.toolRegistry.registerTool).toHaveBeenCalledTimes(2);
        expect(bad.toolRegistry.registerTool).not.toHaveBeenCalled();
        expect(lists).toBe(3);
        await mgr.stop();
        expect(transport.close).toHaveBeenCalledOnce();
      },
    );

    it('does not publish status from a retired handshake over its replacement', async () => {
      const old = createMockTransport(undefined, {}, 100);
      const fresh = createMockTransport(undefined, {});
      vi.mocked(SdkClientStdioLib.StdioClientTransport)
        .mockReturnValueOnce(
          old as unknown as SdkClientStdioLib.StdioClientTransport,
        )
        .mockReturnValueOnce(
          fresh as unknown as SdkClientStdioLib.StdioClientTransport,
        );
      const mgr = manager();
      const server = { command: 'fixture' };
      const first = mgr.maybeDiscoverMcpServer('shared', server);
      await vi.advanceTimersByTimeAsync(1);
      const stopping = mgr.stop();
      const next = mgr.maybeDiscoverMcpServer('shared', server);
      await vi.advanceTimersByTimeAsync(20);
      expect(getMCPServerStatus('shared')).toBe(MCPServerStatus.CONNECTED);
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([first, stopping, next]);

      expect(old.close).toHaveBeenCalledOnce();
      expect(fresh.close).not.toHaveBeenCalled();
      expect(getMCPServerStatus('shared')).toBe(MCPServerStatus.CONNECTED);
      expect(mgr.getClient('shared')?.getStatus()).toBe(
        MCPServerStatus.CONNECTED,
      );
      await mgr.stop();
      expect(getMCPServerStatus('shared')).toBe(MCPServerStatus.DISCONNECTED);
    });
  });

  it('fails fast immediately when server returns mismatched response ID and closes transport on disconnect', async () => {
    mockTransport = createMockTransport((message, transport) => {
      if (
        'method' in message &&
        'id' in message &&
        message.method === 'tools/list'
      ) {
        setTimeout(() => {
          transport.onmessage?.({
            jsonrpc: '2.0',
            id: 9999, // Mismatched ID!
            result: {
              tools: [
                {
                  name: 'dummy_tool',
                  description: 'A tool',
                  inputSchema: { type: 'object' },
                },
              ],
            },
          });
        }, 10);
      }
    });

    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      mockTransport as unknown as SdkClientStdioLib.StdioClientTransport,
    );

    const client = new McpClient(
      'probe-server',
      { command: 'dummy-command' },
      workspaceContext,
      mockContext,
      false,
      '1.0.0',
    );

    const connectPromise = client.connect();
    await vi.advanceTimersByTimeAsync(20);
    await connectPromise;
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    const registries = createMockRegistries();
    let settled = false;
    let error: Error | undefined;

    const discoverPromise = client
      .discoverInto(mockContext, registries)
      .then(() => {
        settled = true;
      })
      .catch((err) => {
        settled = true;
        error = err;
      });

    // Advance 50ms so tools/list is sent and mismatched response id=9999 is returned
    await vi.advanceTimersByTimeAsync(50);

    // Protocol error triggers client.onerror, which aborts active discovery immediately
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(settled).toBe(true);
    expect(error?.message).toContain(
      'Received a response for an unknown message ID',
    );

    await discoverPromise;

    // Confirm that disconnect() still closes remaining client/transport even after DISCONNECTED
    await client.disconnect();
    expect(mockTransport.close).toHaveBeenCalled();
  });

  it('times out after default discovery timeout (10s) instead of 10 minutes when server hangs silently', async () => {
    mockTransport = createMockTransport(); // Hangs silently on discovery
    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      mockTransport as unknown as SdkClientStdioLib.StdioClientTransport,
    );

    const client = new McpClient(
      'probe-server',
      { command: 'dummy-command' },
      workspaceContext,
      mockContext,
      false,
      '1.0.0',
    );

    const connectPromise = client.connect();
    await vi.advanceTimersByTimeAsync(20);
    await connectPromise;

    const registries = createMockRegistries();
    let settled = false;
    let error: Error | undefined;

    const discoverPromise = client
      .discoverInto(mockContext, registries)
      .then(() => {
        settled = true;
      })
      .catch((err) => {
        settled = true;
        error = err;
      });

    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(false);

    // At 5 seconds: still pending
    await vi.advanceTimersByTimeAsync(5000);
    expect(settled).toBe(false);

    // At 10 seconds (MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC): discovery timeout expires
    await vi.advanceTimersByTimeAsync(
      MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC - 5000,
    );
    expect(settled).toBe(true);
    expect(error?.message).toContain('Request timed out');

    await discoverPromise;
  });

  it('respects explicitly configured serverConfig.timeout smaller than default', async () => {
    mockTransport = createMockTransport();
    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      mockTransport as unknown as SdkClientStdioLib.StdioClientTransport,
    );

    const customTimeout = 3000; // 3 seconds
    const client = new McpClient(
      'probe-server',
      { command: 'dummy-command', timeout: customTimeout },
      workspaceContext,
      mockContext,
      false,
      '1.0.0',
    );

    const connectPromise = client.connect();
    await vi.advanceTimersByTimeAsync(20);
    await connectPromise;

    const registries = createMockRegistries();
    let settled = false;
    let error: Error | undefined;

    const discoverPromise = client
      .discoverInto(mockContext, registries)
      .then(() => {
        settled = true;
      })
      .catch((err) => {
        settled = true;
        error = err;
      });

    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(false);

    // At 2 seconds: still waiting
    await vi.advanceTimersByTimeAsync(2000);
    expect(settled).toBe(false);

    // At 3 seconds: custom timeout expires
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBe(true);
    expect(error?.message).toContain('Request timed out');

    await discoverPromise;
  });

  it('respects explicitly configured serverConfig.timeout larger than default without capping', async () => {
    mockTransport = createMockTransport();
    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      mockTransport as unknown as SdkClientStdioLib.StdioClientTransport,
    );

    const largeTimeout = 20_000; // 20 seconds
    const client = new McpClient(
      'probe-server',
      { command: 'dummy-command', timeout: largeTimeout },
      workspaceContext,
      mockContext,
      false,
      '1.0.0',
    );

    const connectPromise = client.connect();
    await vi.advanceTimersByTimeAsync(20);
    await connectPromise;

    const registries = createMockRegistries();
    let settled = false;
    let error: Error | undefined;

    const discoverPromise = client
      .discoverInto(mockContext, registries)
      .then(() => {
        settled = true;
      })
      .catch((err) => {
        settled = true;
        error = err;
      });

    await vi.advanceTimersByTimeAsync(50);

    // At 10 seconds (default discovery timeout): should NOT have timed out
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBe(false);

    // At 20 seconds: custom large timeout expires
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBe(true);
    expect(error?.message).toContain('Request timed out');

    await discoverPromise;
  });

  it('updates status to DISCONNECTED and aborts active discovery when transport closes unexpectedly', async () => {
    mockTransport = createMockTransport();
    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      mockTransport as unknown as SdkClientStdioLib.StdioClientTransport,
    );

    const client = new McpClient(
      'probe-server',
      { command: 'dummy-command' },
      workspaceContext,
      mockContext,
      false,
      '1.0.0',
    );

    const connectPromise = client.connect();
    await vi.advanceTimersByTimeAsync(20);
    await connectPromise;
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    const registries = createMockRegistries();
    let settled = false;
    let error: Error | undefined;

    const discoverPromise = client
      .discoverInto(mockContext, registries)
      .then(() => {
        settled = true;
      })
      .catch((err) => {
        settled = true;
        error = err;
      });

    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(false);

    // Simulate unexpected transport close
    mockTransport.onclose?.();
    await vi.advanceTimersByTimeAsync(1);

    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
    expect(settled).toBe(true);
    expect(error?.message).toContain(
      "Connection to MCP server 'probe-server' closed",
    );

    await discoverPromise;
  });

  it('disconnect() cleans up registries after onclose sets DISCONNECTED', async () => {
    mockTransport = createMockTransport((message, transport) => {
      if (
        'method' in message &&
        'id' in message &&
        message.method === 'tools/list'
      ) {
        setTimeout(() => {
          transport.onmessage?.({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              tools: [
                {
                  name: 'calculator',
                  description: 'Performs math',
                  inputSchema: { type: 'object' },
                },
              ],
            },
          });
        }, 10);
      }
    });

    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      mockTransport as unknown as SdkClientStdioLib.StdioClientTransport,
    );

    const client = new McpClient(
      'probe-server',
      { command: 'dummy-command' },
      workspaceContext,
      mockContext,
      false,
      '1.0.0',
    );

    const connectPromise = client.connect();
    await vi.advanceTimersByTimeAsync(20);
    await connectPromise;

    const registries = createMockRegistries();
    const discoverPromise = client.discoverInto(mockContext, registries);
    await vi.advanceTimersByTimeAsync(50);
    await discoverPromise;

    expect(registries.toolRegistry.registerTool).toHaveBeenCalled();

    // Trigger unexpected close -> status becomes DISCONNECTED
    mockTransport.onclose?.();
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);

    // Call disconnect() after unexpected close
    await client.disconnect();

    // Verify registries were cleaned up even though status was already DISCONNECTED
    expect(registries.toolRegistry.removeMcpToolsByServer).toHaveBeenCalledWith(
      'probe-server',
    );
    expect(
      registries.promptRegistry.removePromptsByServer,
    ).toHaveBeenCalledWith('probe-server');
    expect(
      registries.resourceRegistry.removeResourcesByServer,
    ).toHaveBeenCalledWith('probe-server');
  });

  it('preserves MCP_DEFAULT_TIMEOUT_MSEC (10m) for McpCallableTool when serverConfig.timeout is unset', async () => {
    mockTransport = createMockTransport((message, transport) => {
      if (
        'method' in message &&
        'id' in message &&
        message.method === 'tools/list'
      ) {
        setTimeout(() => {
          transport.onmessage?.({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              tools: [
                {
                  name: 'long_running_tool',
                  description: 'A tool that takes time',
                  inputSchema: { type: 'object' },
                },
              ],
            },
          });
        }, 10);
      }
    });

    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      mockTransport as unknown as SdkClientStdioLib.StdioClientTransport,
    );

    const client = new McpClient(
      'probe-server',
      { command: 'dummy-command' }, // No timeout specified
      workspaceContext,
      mockContext,
      false,
      '1.0.0',
    );

    const connectPromise = client.connect();
    await vi.advanceTimersByTimeAsync(20);
    await connectPromise;

    const registeredTools: Array<{ mcpTool?: { timeout?: number } }> = [];
    const registries = {
      ...createMockRegistries(),
      toolRegistry: {
        registerTool: vi.fn((tool) => registeredTools.push(tool)),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
        removeMcpToolsByServer: vi.fn(),
      } as unknown as ToolRegistry,
    };

    const discoverPromise = client.discoverInto(mockContext, registries);
    await vi.advanceTimersByTimeAsync(50);
    await discoverPromise;

    expect(registeredTools.length).toBe(1);
    expect(registeredTools[0].mcpTool?.timeout).toBe(MCP_DEFAULT_TIMEOUT_MSEC);
    expect(registeredTools[0].mcpTool?.timeout).toBe(600_000);

    await client.disconnect();
  });

  it('transitions status to DISCONNECTED even if client.close() throws or rejects during disconnect', async () => {
    mockTransport = createMockTransport();
    mockTransport.close = vi
      .fn()
      .mockRejectedValue(new Error('Transport close failed'));

    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      mockTransport as unknown as SdkClientStdioLib.StdioClientTransport,
    );

    const client = new McpClient(
      'probe-server',
      { command: 'dummy-command' },
      workspaceContext,
      mockContext,
      false,
      '1.0.0',
    );

    const connectPromise = client.connect();
    await vi.advanceTimersByTimeAsync(20);
    await connectPromise;
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    await client.disconnect();

    expect(mockTransport.close).toHaveBeenCalled();
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
  });

  it('does not emit redundant status updates when disconnect() is called on an already disconnected client', async () => {
    const statusListener = vi.fn();
    addMCPStatusChangeListener(statusListener);

    try {
      const client = new McpClient(
        'already-disconnected-server',
        { command: 'dummy-command' },
        workspaceContext,
        mockContext,
        false,
        '1.0.0',
      );

      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);

      await client.disconnect();

      expect(statusListener).not.toHaveBeenCalled();
    } finally {
      removeMCPStatusChangeListener(statusListener);
    }
  });

  it('disconnects and closes any existing client when connect() is called while disconnected', async () => {
    mockTransport = createMockTransport();
    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      mockTransport as unknown as SdkClientStdioLib.StdioClientTransport,
    );

    const client = new McpClient(
      'reconnecting-server',
      { command: 'dummy-command' },
      workspaceContext,
      mockContext,
      false,
      '1.0.0',
    );

    const connectPromise1 = client.connect();
    await vi.advanceTimersByTimeAsync(20);
    await connectPromise1;
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    // Simulate unexpected close handler transitioning status to DISCONNECTED while client is still set
    (client as unknown as { status: MCPServerStatus }).status =
      MCPServerStatus.DISCONNECTED;

    const disconnectSpy = vi.spyOn(client, 'disconnect');

    const connectPromise2 = client.connect();
    await vi.advanceTimersByTimeAsync(20);
    await connectPromise2;

    expect(disconnectSpy).toHaveBeenCalled();
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);

    await client.disconnect();
  });

  it.each(['sse', 'http'] as const)(
    'cancels SDK OAuth metadata during a pending %s handshake',
    async (type) => {
      vi.useRealTimers();
      const token = { accessToken: 'test', tokenType: 'Bearer' };
      vi.spyOn(
        MCPOAuthTokenStorage.prototype,
        'getCredentials',
      ).mockResolvedValue({ serverName: 'auth', token, updatedAt: 0 });
      vi.spyOn(
        MCPOAuthProvider.prototype,
        'getValidTokenWithMetadata',
      ).mockResolvedValue(token);
      const url = 'https://mcp.example.test/mcp';
      let received!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        received = resolve;
      });
      let metadataSignal: AbortSignal | null | undefined;
      const fetch = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input) === url)
            return new Response(null, {
              status: 401,
              headers: { 'WWW-Authenticate': 'Bearer realm="test"' },
            });
          metadataSignal = init?.signal;
          received();
          return new Promise<Response>((resolve, reject) => {
            release = () => resolve(new Response(null, { status: 404 }));
            metadataSignal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        },
      );
      vi.stubGlobal('fetch', fetch);
      const client = new McpClient(
        'auth',
        { url, type },
        workspaceContext,
        mockContext,
        false,
        'test',
      );
      try {
        const outcome = client.connect().catch((error: unknown) => error);
        await started;
        const calls = fetch.mock.calls.length;
        await client.disconnect();
        await expect(outcome).resolves.toMatchObject({ name: 'AbortError' });
        expect(metadataSignal?.aborted).toBe(true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(fetch).toHaveBeenCalledTimes(calls);
      } finally {
        release?.();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(['save', 'delete'] as const)(
    'waits for an already-started OAuth %s during disconnect',
    async (kind) => {
      vi.useRealTimers();
      const url = 'https://mcp.example.test/mcp';
      vi.spyOn(
        MCPOAuthTokenStorage.prototype,
        'getCredentials',
      ).mockResolvedValue({
        serverName: 'auth',
        token: {
          accessToken: 'expired',
          refreshToken: 'fixture',
          tokenType: 'Bearer',
          expiresAt: 1,
        },
        tokenUrl: 'https://mcp.example.test/token',
        clientId: 'fixture-client',
        updatedAt: 0,
      });
      const refresh = vi.spyOn(
        MCPOAuthProvider.prototype,
        'refreshAccessToken',
      );
      if (kind === 'save') {
        refresh.mockResolvedValue({
          access_token: 'refreshed',
          token_type: 'Bearer',
        });
      } else {
        refresh.mockRejectedValue(new Error('fixture refresh failure'));
      }
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const commit = new Promise<void>((resolve) => {
        release = resolve;
      });
      const hold = () => {
        entered();
        return commit;
      };
      if (kind === 'save') {
        vi.spyOn(
          MCPOAuthTokenStorage.prototype,
          'saveToken',
        ).mockImplementation(hold);
      } else {
        vi.spyOn(
          MCPOAuthTokenStorage.prototype,
          'deleteCredentials',
        ).mockImplementation(hold);
      }
      const fetch = vi
        .fn()
        .mockRejectedValue(new Error('retired connection must not send'));
      vi.stubGlobal('fetch', fetch);
      const client = new McpClient(
        'auth',
        { url, type: 'http' },
        workspaceContext,
        mockContext,
        false,
        'test',
      );
      try {
        const outcome = client.connect().catch((error: unknown) => error);
        await started;
        let disconnected = false;
        const stopping = client.disconnect().then(() => {
          disconnected = true;
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(disconnected).toBe(false);
        release();
        await stopping;
        await expect(outcome).resolves.toMatchObject({ name: 'AbortError' });
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        release();
        vi.unstubAllGlobals();
      }
    },
  );

  it('releases an SDK transport start that never returns, before initialize has even been sent', async () => {
    const transport = createMockTransport();
    vi.mocked(transport.start).mockReturnValue(new Promise<void>(() => {}));
    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      transport as unknown as SdkClientStdioLib.StdioClientTransport,
    );
    const client = new McpClient(
      'unresponsive',
      { command: 'peer', timeout: 60000 },
      workspaceContext,
      mockContext,
      false,
      'test',
    );
    const cancelled = client.connect().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.start).toHaveBeenCalledOnce();
    await client.disconnect();
    await expect(cancelled).resolves.toMatchObject({ name: 'AbortError' });
    expect(transport.close).toHaveBeenCalledOnce();
    expect(transport.send).not.toHaveBeenCalled();
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
  });

  it('transitions status to DISCONNECTED when disconnect() is called while in CONNECTING state', async () => {
    mockTransport = createMockTransport();
    vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
      mockTransport as unknown as SdkClientStdioLib.StdioClientTransport,
    );

    const client = new McpClient(
      'connecting-disconnect-server',
      { command: 'dummy-command' },
      workspaceContext,
      mockContext,
      false,
      '1.0.0',
    );

    const cancelled = client.connect().catch((error: unknown) => error);
    expect(client.getStatus()).toBe(MCPServerStatus.CONNECTING);

    await client.disconnect();
    await expect(cancelled).resolves.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(50);
    expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
  });
});
