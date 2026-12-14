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
  McpClient,
  MCPServerStatus,
  MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC,
} from './mcp-client.js';
import type { ToolRegistry } from './tool-registry.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import type { McpContext } from './mcp-client.js';

vi.mock('@modelcontextprotocol/sdk/client/stdio.js');

describe('MCP Discovery Mismatched Response ID & Timeouts (Issue #28355)', () => {
  let mockTransport: Transport & EventEmitter;
  let workspaceContext: WorkspaceContext;
  let mockContext: McpContext;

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

  it('fails fast immediately when server returns mismatched response ID', async () => {
    const emitter = new EventEmitter();
    mockTransport = Object.assign(emitter, {
      start: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockImplementation(async (message: JSONRPCMessage) => {
        if (
          'method' in message &&
          'id' in message &&
          message.method === 'initialize'
        ) {
          setTimeout(() => {
            mockTransport.onmessage?.({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'test-server', version: '1.0.0' },
              },
            });
          }, 10);
        }

        if ('method' in message && message.method === 'tools/list') {
          setTimeout(() => {
            mockTransport.onmessage?.({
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
      }),
    }) as unknown as Transport & EventEmitter;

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

    const mockedToolRegistry = {
      registerTool: vi.fn(),
      sortTools: vi.fn(),
      getToolsByServer: vi.fn().mockReturnValue([]),
      getMessageBus: vi.fn().mockReturnValue(undefined),
    } as unknown as ToolRegistry;

    const registries = {
      toolRegistry: mockedToolRegistry,
      promptRegistry: new PromptRegistry(),
      resourceRegistry: new ResourceRegistry(),
    };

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
    expect(error).toBeDefined();

    await discoverPromise;
  });

  it('times out after default discovery timeout (10s) instead of 10 minutes when server hangs silently', async () => {
    const emitter = new EventEmitter();
    mockTransport = Object.assign(emitter, {
      start: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockImplementation(async (message: JSONRPCMessage) => {
        if (
          'method' in message &&
          'id' in message &&
          message.method === 'initialize'
        ) {
          setTimeout(() => {
            mockTransport.onmessage?.({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'test-server', version: '1.0.0' },
              },
            });
          }, 10);
        }
        // tools/list: server hangs silently without responding
      }),
    }) as unknown as Transport & EventEmitter;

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

    const mockedToolRegistry = {
      registerTool: vi.fn(),
      sortTools: vi.fn(),
      getToolsByServer: vi.fn().mockReturnValue([]),
      getMessageBus: vi.fn().mockReturnValue(undefined),
    } as unknown as ToolRegistry;

    const registries = {
      toolRegistry: mockedToolRegistry,
      promptRegistry: new PromptRegistry(),
      resourceRegistry: new ResourceRegistry(),
    };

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

  it('respects explicitly configured serverConfig.timeout if provided', async () => {
    const emitter = new EventEmitter();
    mockTransport = Object.assign(emitter, {
      start: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockImplementation(async (message: JSONRPCMessage) => {
        if (
          'method' in message &&
          'id' in message &&
          message.method === 'initialize'
        ) {
          setTimeout(() => {
            mockTransport.onmessage?.({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'test-server', version: '1.0.0' },
              },
            });
          }, 10);
        }
        // tools/list: server hangs silently without responding
      }),
    }) as unknown as Transport & EventEmitter;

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

    const mockedToolRegistry = {
      registerTool: vi.fn(),
      sortTools: vi.fn(),
      getToolsByServer: vi.fn().mockReturnValue([]),
      getMessageBus: vi.fn().mockReturnValue(undefined),
    } as unknown as ToolRegistry;

    const registries = {
      toolRegistry: mockedToolRegistry,
      promptRegistry: new PromptRegistry(),
      resourceRegistry: new ResourceRegistry(),
    };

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

  it('updates status to DISCONNECTED and aborts active discovery when transport closes unexpectedly', async () => {
    const emitter = new EventEmitter();
    mockTransport = Object.assign(emitter, {
      start: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockImplementation(async (message: JSONRPCMessage) => {
        if (
          'method' in message &&
          'id' in message &&
          message.method === 'initialize'
        ) {
          setTimeout(() => {
            mockTransport.onmessage?.({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'test-server', version: '1.0.0' },
              },
            });
          }, 10);
        }
      }),
    }) as unknown as Transport & EventEmitter;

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

    const mockedToolRegistry = {
      registerTool: vi.fn(),
      sortTools: vi.fn(),
      getToolsByServer: vi.fn().mockReturnValue([]),
      getMessageBus: vi.fn().mockReturnValue(undefined),
    } as unknown as ToolRegistry;

    const registries = {
      toolRegistry: mockedToolRegistry,
      promptRegistry: new PromptRegistry(),
      resourceRegistry: new ResourceRegistry(),
    };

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
});
