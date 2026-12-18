/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
import * as ClientLib from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import * as SdkClientStdioLib from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProviderType, type Config } from '../config/config.js';
import { GoogleCredentialProvider } from '../mcp/google-auth-provider.js';
import { MCPOAuthProvider } from '../mcp/oauth-provider.js';
import { MCPOAuthTokenStorage } from '../mcp/oauth-token-storage.js';
import { OAuthUtils } from '../mcp/oauth-utils.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import {
  ErrorCode,
  McpError,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
  ProgressNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { DiscoveredMCPTool } from './mcp-tool.js';

import { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  connectToMcpServer,
  createTransport,
  enhanceMissingSandboxNpmError,
  hasNetworkTransport,
  isEnabled,
  McpClient,
  MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC,
  populateMcpServerCommand,
  discoverPrompts,
  type McpContext,
} from './mcp-client.js';
import { McpComplianceTransport } from './mcp-compliance-transport.js';
import type { ToolRegistry } from './tool-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cleanupTmpDir } from '@google/gemini-cli-test-utils';
import { coreEvents } from '../utils/events.js';
import type { EnvironmentSanitizationConfig } from '../services/environmentSanitization.js';
import { NoopSandboxManager } from '../services/sandboxManager.js';
import { MacOsSandboxManager } from '../sandbox/macos/MacOsSandboxManager.js';

interface TestableTransport {
  _authProvider?: GoogleCredentialProvider;
  _requestInit?: {
    headers?: Record<string, string>;
  };
}

const EMPTY_CONFIG: EnvironmentSanitizationConfig = {
  enableEnvironmentVariableRedaction: true,
  allowedEnvironmentVariables: [],
  blockedEnvironmentVariables: [],
};

const MOCK_CONTEXT_DEFAULT = {
  sanitizationConfig: EMPTY_CONFIG,
  emitMcpDiagnostic: vi.fn(),
  setUserInteractedWithMcp: vi.fn(),
  isTrustedFolder: vi.fn().mockReturnValue(true),
};

let MOCK_CONTEXT: McpContext = MOCK_CONTEXT_DEFAULT;

const unwrap = (t: any) =>
  t instanceof McpComplianceTransport ? t.transport : t;

vi.mock('@modelcontextprotocol/sdk/client/stdio.js');
vi.mock('@modelcontextprotocol/sdk/client/index.js');
vi.mock('@google/genai');
vi.mock('undici', () => ({
  EnvHttpProxyAgent: vi.fn(),
  fetch: vi.fn(),
  setGlobalDispatcher: vi.fn(),
  Agent: vi.fn(),
  buildConnector: vi.fn(() => vi.fn()),
}));
vi.mock('../mcp/oauth-provider.js');
vi.mock('../mcp/oauth-token-storage.js');
vi.mock('../mcp/oauth-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mcp/oauth-utils.js')>();
  return {
    ...actual,
    OAuthUtils: {
      buildWellKnownUrls: vi.fn(),
      fetchProtectedResourceMetadata: vi.fn(),
      fetchAuthorizationServerMetadata: vi.fn(),
      metadataToOAuthConfig: vi.fn(),
      discoverAuthorizationServerMetadata: vi.fn(),
      discoverOAuthConfig: vi.fn(),
      parseWWWAuthenticateHeader: vi.fn(),
      discoverOAuthFromWWWAuthenticate: vi.fn(),
      extractBaseUrl: vi.fn(),
      isSSEEndpoint: vi.fn(),
      buildResourceParameter: vi.fn(),
      parseTokenExpiry: vi.fn(),
    },
  };
});
vi.mock('google-auth-library');
import { GoogleAuth } from 'google-auth-library';

vi.mock('../utils/events.js', () => ({
  coreEvents: {
    emitFeedback: vi.fn(),
    emitConsoleLog: vi.fn(),
  },
}));

describe('mcp-client', () => {
  let workspaceContext: WorkspaceContext;
  let testWorkspace: string;

  beforeEach(() => {
    MOCK_CONTEXT = {
      sanitizationConfig: EMPTY_CONFIG,
      emitMcpDiagnostic: vi.fn(),
      setUserInteractedWithMcp: vi.fn(),
      isTrustedFolder: vi.fn().mockReturnValue(true),
    };
    // create a tmp dir for this test
    // Create a unique temporary directory for the workspace to avoid conflicts
    testWorkspace = fs.mkdtempSync(
      path.join(os.tmpdir(), 'gemini-agent-test-'),
    );
    workspaceContext = new WorkspaceContext(testWorkspace);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await cleanupTmpDir(testWorkspace);
    workspaceContext = null as unknown as WorkspaceContext;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe('McpClient', () => {
    it('should discover tools', async () => {
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ tools: {} }),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'testFunction',
              inputSchema: {
                type: 'object',
                properties: {},
              },
            },
          ],
        }),
        listPrompts: vi.fn().mockResolvedValue({
          prompts: [],
        }),
        request: vi.fn().mockResolvedValue({}),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        getPromptsByServer: vi.fn().mockReturnValue([]),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        getResourcesByServer: vi.fn().mockReturnValue([]),
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;
      const client = new McpClient(
        'test-server',
        {
          command: 'test-command',
        },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );
      await client.connect();
      await client.discoverInto(MOCK_CONTEXT, {
        toolRegistry: mockedToolRegistry,
        promptRegistry,
        resourceRegistry,
      });
      expect(mockedClient.listTools).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          timeout: MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC,
          progressReporter: client,
        }),
      );
    });

    it('should not skip tools even if a parameter is missing a type', async () => {
      const consoleWarnSpy = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => {});
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ tools: {} }),

        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'validTool',
              inputSchema: {
                type: 'object',
                properties: {
                  param1: { type: 'string' },
                },
              },
            },
            {
              name: 'invalidTool',
              inputSchema: {
                type: 'object',
                properties: {
                  param1: { description: 'a param with no type' },
                },
              },
            },
          ],
        }),
        listPrompts: vi.fn().mockResolvedValue({
          prompts: [],
        }),
        request: vi.fn().mockResolvedValue({}),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        getPromptsByServer: vi.fn().mockReturnValue([]),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        getResourcesByServer: vi.fn().mockReturnValue([]),
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;
      const client = new McpClient(
        'test-server',
        {
          command: 'test-command',
        },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );
      await client.connect();
      await client.discoverInto(MOCK_CONTEXT, {
        toolRegistry: mockedToolRegistry,
        promptRegistry,
        resourceRegistry,
      });
      expect(mockedToolRegistry.registerTool).toHaveBeenCalledTimes(2);
      expect(consoleWarnSpy).not.toHaveBeenCalled();
      consoleWarnSpy.mockRestore();
    });

    it('should propagate errors when discovering prompts', async () => {
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ prompts: {} }),
        listTools: vi.fn().mockResolvedValue({ tools: [] }),
        listPrompts: vi.fn().mockRejectedValue(new Error('Test error')),
        request: vi.fn().mockResolvedValue({}),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      const mockedToolRegistry = {
        registerTool: vi.fn(),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;
      const client = new McpClient(
        'test-server',
        {
          command: 'test-command',
        },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );
      await client.connect();
      await expect(
        client.discoverInto(MOCK_CONTEXT, {
          toolRegistry: mockedToolRegistry,
          promptRegistry,
          resourceRegistry,
        }),
      ).rejects.toThrow('Test error');
      expect(MOCK_CONTEXT.emitMcpDiagnostic).toHaveBeenCalledWith(
        'error',
        `Error discovering prompts from test-server: Test error`,
        expect.any(Error),
        'test-server',
      );
    });

    it('should return empty array for discoverPrompts on MethodNotFound error without diagnostic', async () => {
      const mockedClient = {
        getServerCapabilities: vi.fn().mockReturnValue({ prompts: {} }),
        listPrompts: vi
          .fn()
          .mockRejectedValue(
            new McpError(ErrorCode.MethodNotFound, 'Method not supported'),
          ),
      };
      const result = await discoverPrompts(
        'test-server',
        mockedClient as unknown as ClientLib.Client,
        MOCK_CONTEXT,
      );
      expect(result).toEqual([]);
      // MethodNotFound errors should be silently ignored regardless of message text
      expect(MOCK_CONTEXT.emitMcpDiagnostic).not.toHaveBeenCalled();
    });

    it('should not discover tools if server does not support them', async () => {
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ prompts: {} }),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        request: vi.fn().mockResolvedValue({}),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        getPromptsByServer: vi.fn().mockReturnValue([]),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        getResourcesByServer: vi.fn().mockReturnValue([]),
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;
      const client = new McpClient(
        'test-server',
        {
          command: 'test-command',
        },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );
      await client.connect();
      await expect(
        client.discoverInto(MOCK_CONTEXT, {
          toolRegistry: mockedToolRegistry,
          promptRegistry,
          resourceRegistry,
        }),
      ).rejects.toThrow('No prompts, tools, or resources found on the server.');
    });

    it('should discover tools if server supports them', async () => {
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ tools: {} }),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'testTool',
              description: 'A test tool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        request: vi.fn().mockResolvedValue({}),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        getPromptsByServer: vi.fn().mockReturnValue([]),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        getResourcesByServer: vi.fn().mockReturnValue([]),
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;
      const client = new McpClient(
        'test-server',
        {
          command: 'test-command',
        },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );
      await client.connect();
      await client.discoverInto(MOCK_CONTEXT, {
        toolRegistry: mockedToolRegistry,
        promptRegistry,
        resourceRegistry,
      });
      expect(mockedToolRegistry.registerTool).toHaveBeenCalledOnce();
    });

    it('should register tool with readOnlyHint and preserve annotations', async () => {
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ tools: {} }),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'readOnlyTool',
              description: 'A read-only tool',
              inputSchema: { type: 'object', properties: {} },
              annotations: { readOnlyHint: true },
            },
          ],
        }),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        request: vi.fn().mockResolvedValue({}),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );

      const mockPolicyEngine = {
        addRule: vi.fn(),
      };
      const mockConfig = {
        getPolicyEngine: vi.fn().mockReturnValue(mockPolicyEngine),
      } as unknown as Config;

      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getMessageBus: vi.fn().mockReturnValue(undefined),
        removeMcpToolsByServer: vi.fn(),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;

      const client = new McpClient(
        'test-server',
        { command: 'test-command' },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );

      await client.connect();
      await client.discoverInto(mockConfig, {
        toolRegistry: mockedToolRegistry,
        promptRegistry,
        resourceRegistry,
      });

      // Verify tool registration
      expect(mockedToolRegistry.registerTool).toHaveBeenCalledOnce();

      // Verify addRule is NOT called (annotation-based rules are in plan.toml now)
      expect(mockPolicyEngine.addRule).not.toHaveBeenCalled();

      // Verify annotations are preserved on the registered tool
      const registeredTool = (
        mockedToolRegistry.registerTool as ReturnType<typeof vi.fn>
      ).mock.calls[0][0] as DiscoveredMCPTool;
      expect(registeredTool.toolAnnotations).toEqual({ readOnlyHint: true });
      expect(registeredTool.isReadOnly).toBe(true);
    });

    it('should preserve undefined annotations for tool without readOnlyHint', async () => {
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ tools: {} }),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'writeTool',
              description: 'A write tool',
              inputSchema: { type: 'object', properties: {} },
              // No annotations or readOnlyHint: false
            },
          ],
        }),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        request: vi.fn().mockResolvedValue({}),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );

      const mockPolicyEngine = {
        addRule: vi.fn(),
      };
      const mockConfig = {
        getPolicyEngine: vi.fn().mockReturnValue(mockPolicyEngine),
      } as unknown as Config;

      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getMessageBus: vi.fn().mockReturnValue(undefined),
        removeMcpToolsByServer: vi.fn(),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;

      const client = new McpClient(
        'test-server',
        { command: 'test-command' },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );

      await client.connect();
      await client.discoverInto(mockConfig, {
        toolRegistry: mockedToolRegistry,
        promptRegistry,
        resourceRegistry,
      });

      expect(mockedToolRegistry.registerTool).toHaveBeenCalledOnce();
      expect(mockPolicyEngine.addRule).not.toHaveBeenCalled();

      // Verify annotations are undefined for tools without annotations
      const registeredTool = (
        mockedToolRegistry.registerTool as ReturnType<typeof vi.fn>
      ).mock.calls[0][0] as DiscoveredMCPTool;
      expect(registeredTool.toolAnnotations).toBeUndefined();
    });

    it('should preserve full annotations object with multiple hints', async () => {
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ tools: {} }),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'multiAnnotationTool',
              description: 'A tool with multiple annotations',
              inputSchema: { type: 'object', properties: {} },
              annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
              },
            },
          ],
        }),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        request: vi.fn().mockResolvedValue({}),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );

      const mockConfig = {
        getPolicyEngine: vi.fn().mockReturnValue({ addRule: vi.fn() }),
      } as unknown as Config;

      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getMessageBus: vi.fn().mockReturnValue(undefined),
        removeMcpToolsByServer: vi.fn(),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;

      const client = new McpClient(
        'test-server',
        { command: 'test-command' },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );

      await client.connect();
      await client.discoverInto(mockConfig, {
        toolRegistry: mockedToolRegistry,
        promptRegistry,
        resourceRegistry,
      });

      expect(mockedToolRegistry.registerTool).toHaveBeenCalledOnce();

      const registeredTool = (
        mockedToolRegistry.registerTool as ReturnType<typeof vi.fn>
      ).mock.calls[0][0] as DiscoveredMCPTool;
      expect(registeredTool.toolAnnotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      });
      expect(registeredTool.isReadOnly).toBe(true);
    });

    it('should discover tools with $defs and $ref in schema', async () => {
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ tools: {} }),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'toolWithDefs',
              description: 'A tool using $defs',
              inputSchema: {
                type: 'object',
                properties: {
                  param1: {
                    $ref: '#/$defs/MyType',
                  },
                },
                $defs: {
                  MyType: {
                    type: 'string',
                    description: 'A defined type',
                  },
                },
              },
            },
          ],
        }),
        listPrompts: vi.fn().mockResolvedValue({
          prompts: [],
        }),
        request: vi.fn().mockResolvedValue({}),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        getPromptsByServer: vi.fn().mockReturnValue([]),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        getResourcesByServer: vi.fn().mockReturnValue([]),
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;
      const client = new McpClient(
        'test-server',
        {
          command: 'test-command',
        },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );
      await client.connect();
      await client.discoverInto(MOCK_CONTEXT, {
        toolRegistry: mockedToolRegistry,
        promptRegistry,
        resourceRegistry,
      });
      expect(mockedToolRegistry.registerTool).toHaveBeenCalledOnce();
      const registeredTool = vi.mocked(mockedToolRegistry.registerTool).mock
        .calls[0][0];
      expect(registeredTool.schema.parametersJsonSchema).toEqual({
        type: 'object',
        properties: {
          param1: {
            $ref: '#/$defs/MyType',
          },
          wait_for_previous: {
            type: 'boolean',
            description:
              'Set to true to wait for all previously requested tools in this turn to complete before starting. Set to false (or omit) to run in parallel. Use true when this tool depends on the output of previous tools.',
          },
        },
        $defs: {
          MyType: {
            type: 'string',
            description: 'A defined type',
          },
        },
      });
    });

    it('should transform nullable array schemas and preserve properties during discovery', async () => {
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ tools: {} }),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'nullableTool',
              description: 'Tool with nullable array',
              inputSchema: {
                type: 'object',
                properties: {
                  tags: {
                    type: ['array', 'null'],
                    items: { type: 'string' },
                  },
                },
                $defs: {
                  SomeType: { type: 'string' },
                },
              },
            },
          ],
        }),
        listPrompts: vi.fn().mockResolvedValue({
          prompts: [],
        }),
        request: vi.fn().mockResolvedValue({}),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        getPromptsByServer: vi.fn().mockReturnValue([]),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        getResourcesByServer: vi.fn().mockReturnValue([]),
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;
      const client = new McpClient(
        'test-server',
        {
          command: 'test-command',
        },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );
      await client.connect();
      await client.discoverInto(MOCK_CONTEXT, {
        toolRegistry: mockedToolRegistry,
        promptRegistry,
        resourceRegistry,
      });
      expect(mockedToolRegistry.registerTool).toHaveBeenCalledOnce();
      const registeredTool = vi.mocked(mockedToolRegistry.registerTool).mock
        .calls[0][0];
      expect(registeredTool.schema.parametersJsonSchema).toEqual({
        type: 'object',
        properties: {
          tags: {
            type: 'array',
            nullable: true,
            items: { type: 'string' },
          },
          wait_for_previous: {
            type: 'boolean',
            description:
              'Set to true to wait for all previously requested tools in this turn to complete before starting. Set to false (or omit) to run in parallel. Use true when this tool depends on the output of previous tools.',
          },
        },
        $defs: {
          SomeType: { type: 'string' },
        },
      });
    });

    it('should discover resources when a server only exposes resources', async () => {
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ resources: {} }),
        request: vi.fn().mockImplementation(({ method }) => {
          if (method === 'resources/list') {
            return Promise.resolve({
              resources: [
                {
                  uri: 'file:///tmp/resource.txt',
                  name: 'resource',
                  description: 'Test Resource',
                  mimeType: 'text/plain',
                },
              ],
            });
          }
          return Promise.resolve({ prompts: [] });
        }),
      } as unknown as ClientLib.Client;
      vi.mocked(ClientLib.Client).mockReturnValue(mockedClient);
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        getPromptsByServer: vi.fn().mockReturnValue([]),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        getResourcesByServer: vi.fn().mockReturnValue([]),
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;
      const client = new McpClient(
        'test-server',
        {
          command: 'test-command',
        },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );
      await client.connect();
      await client.discoverInto(MOCK_CONTEXT, {
        toolRegistry: mockedToolRegistry,
        promptRegistry,
        resourceRegistry,
      });
      expect(resourceRegistry.setResourcesForServer).toHaveBeenCalledWith(
        'test-server',
        [
          expect.objectContaining({
            uri: 'file:///tmp/resource.txt',
            name: 'resource',
          }),
        ],
      );
    });

    it('refreshes registry when resource list change notification is received', async () => {
      let listCallCount = 0;
      let resourceListHandler:
        | ((notification: unknown) => Promise<void> | void)
        | undefined;
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn((schema, handler) => {
          if (schema === ResourceListChangedNotificationSchema) {
            resourceListHandler = handler;
          }
        }),
        getServerCapabilities: vi
          .fn()
          .mockReturnValue({ resources: { listChanged: true } }),
        request: vi.fn().mockImplementation(({ method }) => {
          if (method === 'resources/list') {
            listCallCount += 1;
            if (listCallCount === 1) {
              return Promise.resolve({
                resources: [
                  {
                    uri: 'file:///tmp/one.txt',
                  },
                ],
              });
            }
            return Promise.resolve({
              resources: [
                {
                  uri: 'file:///tmp/two.txt',
                },
              ],
            });
          }
          return Promise.resolve({ prompts: [] });
        }),
      } as unknown as ClientLib.Client;
      vi.mocked(ClientLib.Client).mockReturnValue(mockedClient);
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        getPromptsByServer: vi.fn().mockReturnValue([]),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        getResourcesByServer: vi.fn().mockReturnValue([]),
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;
      const client = new McpClient(
        'test-server',
        {
          command: 'test-command',
        },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );
      await client.connect();
      await client.discoverInto(MOCK_CONTEXT, {
        toolRegistry: mockedToolRegistry,
        promptRegistry,
        resourceRegistry,
      });

      expect(mockedClient.setNotificationHandler).toHaveBeenCalledTimes(2);
      expect(resourceListHandler).toBeDefined();

      await resourceListHandler?.({
        method: 'notifications/resources/list_changed',
      });

      expect(resourceRegistry.setResourcesForServer).toHaveBeenLastCalledWith(
        'test-server',
        [expect.objectContaining({ uri: 'file:///tmp/two.txt' })],
      );

      expect(MOCK_CONTEXT.emitMcpDiagnostic).toHaveBeenCalledWith(
        'info',
        'Resources updated for server: test-server',
        undefined,
        'test-server',
      );
    });

    it('refreshes prompts when prompt list change notification is received', async () => {
      let listCallCount = 0;
      let promptListHandler:
        | ((notification: unknown) => Promise<void> | void)
        | undefined;
      const mockedClient = {
        connect: vi.fn(),
        discover: vi.fn(),
        disconnect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn((schema, handler) => {
          if (schema === PromptListChangedNotificationSchema) {
            promptListHandler = handler;
          }
        }),
        getServerCapabilities: vi
          .fn()
          .mockReturnValue({ prompts: { listChanged: true } }),
        listPrompts: vi.fn().mockImplementation(() => {
          listCallCount += 1;
          if (listCallCount === 1) {
            return Promise.resolve({
              prompts: [{ name: 'one', description: 'first' }],
            });
          }
          return Promise.resolve({
            prompts: [{ name: 'two', description: 'second' }],
          });
        }),
        request: vi.fn().mockResolvedValue({ prompts: [] }),
      } as unknown as ClientLib.Client;
      vi.mocked(ClientLib.Client).mockReturnValue(mockedClient);
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;
      const promptRegistry = {
        registerPrompt: vi.fn(),
        getPromptsByServer: vi.fn().mockReturnValue([]),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        getResourcesByServer: vi.fn().mockReturnValue([]),
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;
      const client = new McpClient(
        'test-server',
        {
          command: 'test-command',
        },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );
      await client.connect();
      await client.discoverInto(MOCK_CONTEXT, {
        toolRegistry: mockedToolRegistry,
        promptRegistry,
        resourceRegistry,
      });

      expect(mockedClient.setNotificationHandler).toHaveBeenCalledTimes(2);
      expect(promptListHandler).toBeDefined();

      await promptListHandler?.({
        method: 'notifications/prompts/list_changed',
      });

      expect(promptRegistry.removePromptsByServer).toHaveBeenCalledWith(
        'test-server',
      );
      expect(promptRegistry.registerPrompt).toHaveBeenLastCalledWith(
        expect.objectContaining({ name: 'two' }),
      );
      expect(MOCK_CONTEXT.emitMcpDiagnostic).toHaveBeenCalledWith(
        'info',
        'Prompts updated for server: test-server',
        undefined,
        'test-server',
      );
    });

    it('should remove tools and prompts on disconnect', async () => {
      const mockedClient = {
        connect: vi.fn(),
        close: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        setNotificationHandler: vi.fn(),
        getServerCapabilities: vi
          .fn()
          .mockReturnValue({ tools: {}, prompts: {} }),
        listPrompts: vi.fn().mockResolvedValue({
          prompts: [{ id: 'prompt1', text: 'a prompt' }],
        }),
        request: vi.fn().mockResolvedValue({}),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'testTool',
              description: 'A test tool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );
      const mockedToolRegistry = {
        registerTool: vi.fn(),
        unregisterTool: vi.fn(),
        getMessageBus: vi.fn().mockReturnValue(undefined),
        removeMcpToolsByServer: vi.fn(),
        sortTools: vi.fn(),
      } as unknown as ToolRegistry;
      const mockedPromptRegistry = {
        registerPrompt: vi.fn(),
        unregisterPrompt: vi.fn(),
        removePromptsByServer: vi.fn(),
      } as unknown as PromptRegistry;
      const resourceRegistry = {
        setResourcesForServer: vi.fn(),
        removeResourcesByServer: vi.fn(),
      } as unknown as ResourceRegistry;
      const client = new McpClient(
        'test-server',
        {
          command: 'test-command',
        },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );
      await client.connect();
      await client.discoverInto(MOCK_CONTEXT, {
        toolRegistry: mockedToolRegistry,
        promptRegistry: mockedPromptRegistry,
        resourceRegistry,
      });

      expect(mockedToolRegistry.registerTool).toHaveBeenCalledOnce();
      expect(mockedPromptRegistry.registerPrompt).toHaveBeenCalledOnce();

      await client.disconnect();

      expect(mockedClient.close).toHaveBeenCalledOnce();
      expect(mockedToolRegistry.removeMcpToolsByServer).toHaveBeenCalledWith(
        'test-server',
      );
      expect(mockedPromptRegistry.removePromptsByServer).toHaveBeenCalledWith(
        'test-server',
      );
      expect(resourceRegistry.removeResourcesByServer).toHaveBeenCalledWith(
        'test-server',
      );
    });
  });

  describe('Dynamic Tool Updates', () => {
    it('should set up notification handler if server supports tool list changes', async () => {
      const mockedClient = {
        connect: vi.fn(),
        getStatus: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
        // Capability enables the listener
        getServerCapabilities: vi
          .fn()
          .mockReturnValue({ tools: { listChanged: true } }),
        setNotificationHandler: vi.fn(),
        listTools: vi.fn().mockResolvedValue({ tools: [] }),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        listResources: vi.fn().mockResolvedValue({ resources: [] }),
        request: vi.fn().mockResolvedValue({}),
      };

      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );

      const mockedToolRegistry = {
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;

      const client = new McpClient(
        'test-server',
        { command: 'test-command' },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );

      await client.connect();
      // INJECTED REGISTRIES
      (client as any).registeredRegistries?.add({
        toolRegistry: mockedToolRegistry,
        promptRegistry: {
          getPromptsByServer: vi.fn().mockReturnValue([]),
          registerPrompt: vi.fn(),
        } as unknown as PromptRegistry,
        resourceRegistry: {
          getResourcesByServer: vi.fn().mockReturnValue([]),
          registerResource: vi.fn(),
          removeResourcesByServer: vi.fn(),
          setResourcesForServer: vi.fn(),
        } as unknown as ResourceRegistry,
      });

      expect(mockedClient.setNotificationHandler).toHaveBeenCalledWith(
        ToolListChangedNotificationSchema,
        expect.any(Function),
      );
    });

    it('should NOT set up notification handler if server lacks capability', async () => {
      const mockedClient = {
        connect: vi.fn(),
        getServerCapabilities: vi.fn().mockReturnValue({ tools: {} }), // No listChanged
        setNotificationHandler: vi.fn(),
        request: vi.fn().mockResolvedValue({}),
        registerCapabilities: vi.fn().mockResolvedValue({}),
        setRequestHandler: vi.fn().mockResolvedValue({}),
      };

      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );

      const client = new McpClient(
        'test-server',
        { command: 'test-command' },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );

      await client.connect();
      // INJECTED REGISTRIES
      (client as any).registeredRegistries?.add({
        toolRegistry: {
          getToolsByServer: vi.fn().mockReturnValue([]),
          registerTool: vi.fn(),
          sortTools: vi.fn(),
        } as unknown as ToolRegistry,
        promptRegistry: {
          getPromptsByServer: vi.fn().mockReturnValue([]),
          registerPrompt: vi.fn(),
        } as unknown as PromptRegistry,
        resourceRegistry: {
          getResourcesByServer: vi.fn().mockReturnValue([]),
          registerResource: vi.fn(),
          removeResourcesByServer: vi.fn(),
          setResourcesForServer: vi.fn(),
        } as unknown as ResourceRegistry,
      });

      // Should be called for ProgressNotificationSchema, even if no other capabilities
      expect(mockedClient.setNotificationHandler).toHaveBeenCalled();
      const progressCall = mockedClient.setNotificationHandler.mock.calls.find(
        (call) => call[0] === ProgressNotificationSchema,
      );
      expect(progressCall).toBeDefined();
    });

    it('should set up notification handler even if listChanged is false (robustness)', async () => {
      // Setup mocks
      const mockedClient = {
        connect: vi.fn(),
        getServerCapabilities: vi
          .fn()
          .mockReturnValue({ tools: { listChanged: false } }),
        setNotificationHandler: vi.fn(),
        request: vi.fn().mockResolvedValue({}),
        registerCapabilities: vi.fn().mockResolvedValue({}),
        setRequestHandler: vi.fn().mockResolvedValue({}),
      };

      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );

      const client = new McpClient(
        'test-server',
        { command: 'test-command' },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );

      await client.connect();
      // INJECTED REGISTRIES
      (client as any).registeredRegistries?.add({
        toolRegistry: {
          getToolsByServer: vi.fn().mockReturnValue([]),
          registerTool: vi.fn(),
          sortTools: vi.fn(),
        } as unknown as ToolRegistry,
        promptRegistry: {
          getPromptsByServer: vi.fn().mockReturnValue([]),
          registerPrompt: vi.fn(),
        } as unknown as PromptRegistry,
        resourceRegistry: {
          getResourcesByServer: vi.fn().mockReturnValue([]),
          registerResource: vi.fn(),
          removeResourcesByServer: vi.fn(),
          setResourcesForServer: vi.fn(),
        } as unknown as ResourceRegistry,
      });

      const toolUpdateCall =
        mockedClient.setNotificationHandler.mock.calls.find(
          (call) => call[0] === ToolListChangedNotificationSchema,
        );
      expect(toolUpdateCall).toBeDefined();
    });

    it('should refresh tools and notify manager when notification is received', async () => {
      // Setup mocks
      const mockedClient = {
        connect: vi.fn(),
        getServerCapabilities: vi
          .fn()
          .mockReturnValue({ tools: { listChanged: true } }),
        setNotificationHandler: vi.fn(),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: 'newTool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        listResources: vi.fn().mockResolvedValue({ resources: [] }),
        request: vi.fn().mockResolvedValue({}),
        registerCapabilities: vi.fn().mockResolvedValue({}),
        setRequestHandler: vi.fn().mockResolvedValue({}),
      };

      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );

      const mockedToolRegistry = {
        removeMcpToolsByServer: vi.fn(),
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;

      const onContextUpdatedSpy = vi.fn().mockResolvedValue(undefined);

      // Initialize client with onContextUpdated callback
      const client = new McpClient(
        'test-server',
        { command: 'test-command' },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
        onContextUpdatedSpy,
      );

      // 1. Connect (sets up listener)
      await client.connect();
      // INJECTED REGISTRIES
      (client as any).registeredRegistries?.add({
        toolRegistry: mockedToolRegistry,
        promptRegistry: {} as PromptRegistry,
        resourceRegistry: {
          removeMcpResourcesByServer: vi.fn(),
          registerResource: vi.fn(),
        } as unknown as ResourceRegistry,
      });

      // 2. Extract the callback passed to setNotificationHandler for tools
      const toolUpdateCall =
        mockedClient.setNotificationHandler.mock.calls.find(
          (call) => call[0] === ToolListChangedNotificationSchema,
        );
      const notificationCallback = toolUpdateCall![1];

      // 3. Trigger the notification manually
      await notificationCallback();

      // 4. Assertions
      // It should clear old tools
      expect(mockedToolRegistry.removeMcpToolsByServer).toHaveBeenCalledWith(
        'test-server',
      );

      // It should fetch new tools (listTools called inside discoverTools)
      expect(mockedClient.listTools).toHaveBeenCalled();

      // It should register the new tool
      expect(mockedToolRegistry.registerTool).toHaveBeenCalled();

      // It should notify the manager
      expect(onContextUpdatedSpy).toHaveBeenCalled();

      // It should emit feedback event
      expect(MOCK_CONTEXT.emitMcpDiagnostic).toHaveBeenCalledWith(
        'info',
        'Tools updated for server: test-server',
        undefined,
        'test-server',
      );
    });

    it('should handle errors during tool refresh gracefully', async () => {
      const mockedClient = {
        connect: vi.fn(),
        getServerCapabilities: vi
          .fn()
          .mockReturnValue({ tools: { listChanged: true } }),
        setNotificationHandler: vi.fn(),
        // Simulate error during discovery
        listTools: vi.fn().mockRejectedValue(new Error('Network blip')),
        request: vi.fn().mockResolvedValue({}),
        registerCapabilities: vi.fn().mockResolvedValue({}),
        setRequestHandler: vi.fn().mockResolvedValue({}),
      };

      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );

      const mockedToolRegistry = {
        removeMcpToolsByServer: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;

      const client = new McpClient(
        'test-server',
        { command: 'test-command' },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );

      await client.connect();
      // INJECTED REGISTRIES
      (client as any).registeredRegistries?.add({
        toolRegistry: mockedToolRegistry,
        promptRegistry: {} as PromptRegistry,
        resourceRegistry: {} as ResourceRegistry,
      });

      const toolUpdateCall =
        mockedClient.setNotificationHandler.mock.calls.find(
          (call) => call[0] === ToolListChangedNotificationSchema,
        );
      const notificationCallback = toolUpdateCall![1];

      // Trigger notification - should fail internally but catch the error
      await notificationCallback();

      // Should NOT try to remove tools because discovery failed (atomic refresh)
      expect(mockedToolRegistry.removeMcpToolsByServer).not.toHaveBeenCalled();

      // Should NOT emit success feedback
      expect(coreEvents.emitFeedback).not.toHaveBeenCalledWith(
        'info',
        expect.stringContaining('Tools updated'),
      );
    });

    it('should handle concurrent updates from multiple servers', async () => {
      const createMockSdkClient = (toolName: string) => ({
        connect: vi.fn(),
        getServerCapabilities: vi
          .fn()
          .mockReturnValue({ tools: { listChanged: true } }),
        setNotificationHandler: vi.fn(),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: toolName,
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        request: vi.fn().mockResolvedValue({}),
        registerCapabilities: vi.fn().mockResolvedValue({}),
        setRequestHandler: vi.fn().mockResolvedValue({}),
      });

      const mockClientA = createMockSdkClient('tool-from-A');
      const mockClientB = createMockSdkClient('tool-from-B');

      vi.mocked(ClientLib.Client)
        .mockReturnValueOnce(mockClientA as unknown as ClientLib.Client)
        .mockReturnValueOnce(mockClientB as unknown as ClientLib.Client);

      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );

      const mockedToolRegistry = {
        removeMcpToolsByServer: vi.fn(),
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;

      const onContextUpdatedSpy = vi.fn().mockResolvedValue(undefined);

      const clientA = new McpClient(
        'server-A',
        { command: 'cmd-a' },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
        onContextUpdatedSpy,
      );

      const clientB = new McpClient(
        'server-B',
        { command: 'cmd-b' },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
        onContextUpdatedSpy,
      );

      await clientA.connect();
      // INJECTED REGISTRIES
      (clientA as any).registeredRegistries?.add({
        toolRegistry: mockedToolRegistry,
        promptRegistry: {} as PromptRegistry,
        resourceRegistry: {} as ResourceRegistry,
      });
      await clientB.connect();
      // INJECTED REGISTRIES
      (clientB as any).registeredRegistries?.add({
        toolRegistry: mockedToolRegistry,
        promptRegistry: {} as PromptRegistry,
        resourceRegistry: {} as ResourceRegistry,
      });

      const toolUpdateCallA =
        mockClientA.setNotificationHandler.mock.calls.find(
          (call) => call[0] === ToolListChangedNotificationSchema,
        );
      const handlerA = toolUpdateCallA![1];

      const toolUpdateCallB =
        mockClientB.setNotificationHandler.mock.calls.find(
          (call) => call[0] === ToolListChangedNotificationSchema,
        );
      const handlerB = toolUpdateCallB![1];

      // Trigger burst updates simultaneously
      await Promise.all([handlerA(), handlerB()]);

      expect(mockedToolRegistry.removeMcpToolsByServer).toHaveBeenCalledWith(
        'server-A',
      );
      expect(mockedToolRegistry.removeMcpToolsByServer).toHaveBeenCalledWith(
        'server-B',
      );

      // Verify fetching happened on both clients
      expect(mockClientA.listTools).toHaveBeenCalled();
      expect(mockClientB.listTools).toHaveBeenCalled();

      // Verify tools from both servers were registered (2 total calls)
      expect(mockedToolRegistry.registerTool).toHaveBeenCalledTimes(2);

      // Verify the update callback was triggered for both
      expect(onContextUpdatedSpy).toHaveBeenCalledTimes(2);
    });

    it('should abort discovery and log error if timeout is exceeded during refresh', async () => {
      vi.useFakeTimers();
      const mockedClient = {
        connect: vi.fn(),
        getServerCapabilities: vi
          .fn()
          .mockReturnValue({ tools: { listChanged: true } }),
        setNotificationHandler: vi.fn(),
        // Mock listTools to simulate a long running process that respects the abort signal
        listTools: vi.fn().mockImplementation(
          async (params, options) =>
            new Promise((resolve, reject) => {
              if (options?.signal?.aborted) {
                return reject(new Error('Operation aborted'));
              }
              options?.signal?.addEventListener(
                'abort',
                () => {
                  reject(new Error('Operation aborted'));
                },
                { once: true },
              );
            }),
        ),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        listResources: vi.fn().mockResolvedValue({ resources: [] }),
        request: vi.fn().mockResolvedValue({}),
        registerCapabilities: vi.fn().mockResolvedValue({}),
        setRequestHandler: vi.fn().mockResolvedValue({}),
      };

      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );

      const mockedToolRegistry = {
        removeMcpToolsByServer: vi.fn(),
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;

      const client = new McpClient(
        'test-server',
        // Set a very short timeout
        { command: 'test-command', timeout: 50 },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
      );

      await client.connect();
      // INJECTED REGISTRIES
      (client as any).registeredRegistries?.add({
        toolRegistry: mockedToolRegistry,
        promptRegistry: {
          getPromptsByServer: vi.fn().mockReturnValue([]),
          registerPrompt: vi.fn(),
          removePromptsByServer: vi.fn(),
        } as unknown as PromptRegistry,
        resourceRegistry: {
          getResourcesByServer: vi.fn().mockReturnValue([]),
          registerResource: vi.fn(),
          removeResourcesByServer: vi.fn(),
          setResourcesForServer: vi.fn(),
        } as unknown as ResourceRegistry,
      });

      const toolUpdateCall =
        mockedClient.setNotificationHandler.mock.calls.find(
          (call) => call[0] === ToolListChangedNotificationSchema,
        );
      const notificationCallback = toolUpdateCall![1];

      const refreshPromise = notificationCallback();

      // Advance timers to trigger the timeout (11 minutes to cover even the default timeout)
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
      await refreshPromise;

      expect(mockedClient.listTools).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          signal: expect.any(AbortSignal),
        }),
      );

      expect(mockedToolRegistry.registerTool).not.toHaveBeenCalled();
    });

    it('should pass abort signal to onToolsUpdated callback', async () => {
      const mockedClient = {
        connect: vi.fn(),
        getServerCapabilities: vi
          .fn()
          .mockReturnValue({ tools: { listChanged: true } }),
        setNotificationHandler: vi.fn(),
        listTools: vi.fn().mockResolvedValue({ tools: [] }),
        listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
        request: vi.fn().mockResolvedValue({}),
        registerCapabilities: vi.fn().mockResolvedValue({}),
        setRequestHandler: vi.fn().mockResolvedValue({}),
      };

      vi.mocked(ClientLib.Client).mockReturnValue(
        mockedClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
        {} as SdkClientStdioLib.StdioClientTransport,
      );

      const mockedToolRegistry = {
        removeMcpToolsByServer: vi.fn(),
        registerTool: vi.fn(),
        sortTools: vi.fn(),
        getToolsByServer: vi.fn().mockReturnValue([]),
        getMessageBus: vi.fn().mockReturnValue(undefined),
      } as unknown as ToolRegistry;

      const onContextUpdatedSpy = vi.fn().mockResolvedValue(undefined);

      const client = new McpClient(
        'test-server',
        { command: 'test-command' },
        workspaceContext,
        MOCK_CONTEXT,
        false,
        '0.0.1',
        onContextUpdatedSpy,
      );

      await client.connect();
      // INJECTED REGISTRIES
      (client as any).registeredRegistries?.add({
        toolRegistry: mockedToolRegistry,
        promptRegistry: {
          getPromptsByServer: vi.fn().mockReturnValue([]),
          registerPrompt: vi.fn(),
          removePromptsByServer: vi.fn(),
        } as unknown as PromptRegistry,
        resourceRegistry: {
          getResourcesByServer: vi.fn().mockReturnValue([]),
          registerResource: vi.fn(),
          removeResourcesByServer: vi.fn(),
          setResourcesForServer: vi.fn(),
        } as unknown as ResourceRegistry,
      });

      const toolUpdateCall =
        mockedClient.setNotificationHandler.mock.calls.find(
          (call) => call[0] === ToolListChangedNotificationSchema,
        );
      const notificationCallback = toolUpdateCall![1];

      vi.useFakeTimers();
      const refreshPromise = notificationCallback();
      await vi.advanceTimersByTimeAsync(500);
      await refreshPromise;

      expect(onContextUpdatedSpy).toHaveBeenCalledWith(expect.any(AbortSignal));

      // Verify the signal passed was not aborted (happy path)
      const signal = onContextUpdatedSpy.mock.calls[0][0];
      expect(signal.aborted).toBe(false);
    });
  });

  describe('appendMcpServerCommand', () => {
    it('should do nothing if no MCP servers or command are configured', () => {
      const out = populateMcpServerCommand({}, undefined);
      expect(out).toEqual({});
    });

    it('should discover tools via mcpServerCommand', () => {
      const commandString = 'command --arg1 value1';
      const out = populateMcpServerCommand({}, commandString);
      expect(out).toEqual({
        mcp: {
          command: 'command',
          args: ['--arg1', 'value1'],
        },
      });
    });

    it('should handle error if mcpServerCommand parsing fails', () => {
      expect(() => populateMcpServerCommand({}, 'derp && herp')).toThrowError();
    });
  });

  describe('createTransport', () => {
    it('should create an HTTP transport that respects NO_PROXY', async () => {
      const { createTransport } = await import('./mcp-client.js');
      const { EnvHttpProxyAgent } = await import('undici');
      const noProxyValue = 'localhost,127.0.0.1';
      vi.stubEnv('NO_PROXY', noProxyValue);

      await createTransport(
        'test-server',
        {
          url: 'http://test-server',
          type: 'http',
        },
        false,
        MOCK_CONTEXT,
      );

      expect(EnvHttpProxyAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          noProxy: noProxyValue,
        }),
      );
    });

    describe('should connect via httpUrl', () => {
      it('uses MCP SDK authProvider token() path for oauth-enabled servers', async () => {
        const mockGetValidTokenWithMetadata = vi.fn().mockResolvedValue({
          accessToken: 'fresh-token',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 10 * 60 * 1000,
        });
        vi.mocked(MCPOAuthProvider).mockReturnValue({
          getValidTokenWithMetadata: mockGetValidTokenWithMetadata,
        } as unknown as MCPOAuthProvider);

        vi.mocked(MCPOAuthTokenStorage).mockReturnValue({
          getCredentials: vi.fn().mockResolvedValue({
            clientId: 'cid',
            token: {
              accessToken: 'fresh-token',
              tokenType: 'Bearer',
              expiresAt: Date.now() + 10 * 60 * 1000,
            },
          }),
        } as unknown as MCPOAuthTokenStorage);

        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
            type: 'http',
            oauth: { enabled: true },
          },
          false,
          MOCK_CONTEXT,
        );

        const testableTransport = unwrap(transport) as unknown as {
          _authProvider?: {
            tokens: () => Promise<{ access_token: string } | undefined>;
          };
        };

        expect(testableTransport._authProvider).toBeDefined();
        const tokens = await testableTransport._authProvider!.tokens();
        expect(tokens?.access_token).toBe('fresh-token');
      });
      it('uses storage-backed expiry instead of long fallback cache for dynamic authProvider', async () => {
        const now = Date.now();
        const soonExpiry = now + 10 * 60 * 1000; // 10 minutes

        const mockGetValidTokenWithMetadata = vi.fn().mockResolvedValue({
          accessToken: 'fresh-token',
          tokenType: 'Bearer',
          expiresAt: soonExpiry,
        });
        const mockGetCredentials = vi.fn().mockImplementation(async () => ({
          clientId: 'cid',
          token: {
            accessToken: 'fresh-token',
            tokenType: 'Bearer',
            expiresAt: soonExpiry,
          },
        }));

        vi.mocked(MCPOAuthProvider).mockReturnValue({
          getValidTokenWithMetadata: mockGetValidTokenWithMetadata,
        } as unknown as MCPOAuthProvider);

        vi.mocked(MCPOAuthTokenStorage).mockReturnValue({
          getCredentials: mockGetCredentials,
        } as unknown as MCPOAuthTokenStorage);

        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
            type: 'http',
          },
          false,
          MOCK_CONTEXT,
        );

        const testableTransport = unwrap(transport) as unknown as {
          _authProvider?: {
            tokens: () => Promise<
              { access_token: string; expires_in?: number } | undefined
            >;
          };
        };

        expect(testableTransport._authProvider).toBeDefined();

        const tokens = await testableTransport._authProvider!.tokens();
        expect(tokens?.access_token).toBe('fresh-token');
        expect(tokens?.expires_in).toBeDefined();
        expect((tokens?.expires_in ?? 0) <= 10 * 60).toBe(true);

        expect(mockGetValidTokenWithMetadata).toHaveBeenCalledTimes(1);
        expect(mockGetCredentials).toHaveBeenCalledTimes(1);
      });
      it('uses dynamic authProvider when stored OAuth token exists', async () => {
        const mockGetValidTokenWithMetadata = vi.fn().mockResolvedValue({
          accessToken: 'stored-fresh-token',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 10 * 60 * 1000,
        });
        vi.mocked(MCPOAuthProvider).mockReturnValue({
          getValidTokenWithMetadata: mockGetValidTokenWithMetadata,
        } as unknown as MCPOAuthProvider);

        vi.mocked(MCPOAuthTokenStorage).mockReturnValue({
          getCredentials: vi.fn().mockResolvedValue({
            clientId: 'cid',
            token: {
              accessToken: 'stored-fresh-token',
              tokenType: 'Bearer',
              expiresAt: Date.now() + 10 * 60 * 1000,
            },
          }),
        } as unknown as MCPOAuthTokenStorage);

        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
            type: 'http',
          },
          false,
          MOCK_CONTEXT,
        );

        const testableTransport = unwrap(transport) as unknown as {
          _authProvider?: {
            tokens: () => Promise<{ access_token: string } | undefined>;
          };
        };

        expect(testableTransport._authProvider).toBeDefined();
        const tokens = await testableTransport._authProvider!.tokens();
        expect(tokens?.access_token).toBe('stored-fresh-token');
      });
      it('caches OAuth tokens in dynamic authProvider and avoids repeated lookups', async () => {
        const mockGetValidTokenWithMetadata = vi.fn().mockResolvedValue({
          accessToken: 'cached-token',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 10 * 60 * 1000,
        });
        const mockGetCredentials = vi.fn().mockResolvedValue({
          clientId: 'cid',
          token: {
            accessToken: 'cached-token',
            tokenType: 'Bearer',
            expiresAt: Date.now() + 10 * 60 * 1000,
          },
        });

        vi.mocked(MCPOAuthProvider).mockReturnValue({
          getValidTokenWithMetadata: mockGetValidTokenWithMetadata,
        } as unknown as MCPOAuthProvider);

        vi.mocked(MCPOAuthTokenStorage).mockReturnValue({
          getCredentials: mockGetCredentials,
        } as unknown as MCPOAuthTokenStorage);

        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
            type: 'http',
          },
          false,
          MOCK_CONTEXT,
        );

        const testableTransport = unwrap(transport) as unknown as {
          _authProvider?: {
            tokens: () => Promise<{ access_token: string } | undefined>;
          };
        };

        expect(testableTransport._authProvider).toBeDefined();

        const t1 = await testableTransport._authProvider!.tokens();
        const t2 = await testableTransport._authProvider!.tokens();

        expect(t1?.access_token).toBe('cached-token');
        expect(t2?.access_token).toBe('cached-token');

        // one call from createTransport fallback detection + one call in first tokens();
        // second tokens() should come from in-memory cache
        expect(mockGetCredentials).toHaveBeenCalledTimes(1);
        expect(mockGetValidTokenWithMetadata).toHaveBeenCalledTimes(1);
      });
      it('does not long-cache token when metadata has no expiresAt', async () => {
        const mockGetValidTokenWithMetadata = vi.fn().mockResolvedValue({
          accessToken: 'no-exp-token',
          tokenType: 'Bearer',
          // expiresAt intentionally omitted
        });

        const mockGetCredentials = vi.fn().mockResolvedValue({
          clientId: 'cid',
          token: {
            accessToken: 'no-exp-token',
            tokenType: 'Bearer',
            // expiresAt intentionally omitted
          },
        });

        vi.mocked(MCPOAuthProvider).mockReturnValue({
          getValidTokenWithMetadata: mockGetValidTokenWithMetadata,
        } as unknown as MCPOAuthProvider);

        vi.mocked(MCPOAuthTokenStorage).mockReturnValue({
          getCredentials: mockGetCredentials,
        } as unknown as MCPOAuthTokenStorage);

        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
            type: 'http',
          },
          false,
          MOCK_CONTEXT,
        );

        const testableTransport = unwrap(transport) as unknown as {
          _authProvider?: {
            tokens: () => Promise<
              { access_token: string; expires_in?: number } | undefined
            >;
          };
        };

        expect(testableTransport._authProvider).toBeDefined();

        const t1 = await testableTransport._authProvider!.tokens();
        const t2 = await testableTransport._authProvider!.tokens();

        expect(t1?.access_token).toBe('no-exp-token');
        expect(t2?.access_token).toBe('no-exp-token');
        expect(t1?.expires_in).toBeUndefined();
        expect(t2?.expires_in).toBeUndefined();

        // no-expiry tokens should not be long-cached in memory
        expect(mockGetValidTokenWithMetadata).toHaveBeenCalledTimes(2);
      });

      it('wraps fetch to convert GET 404 to 405 for POST-only servers (e.g. n8n)', async () => {
        const mockFetch = vi
          .fn()
          .mockResolvedValue(
            new Response(null, { status: 404, statusText: 'Not Found' }),
          );
        vi.stubGlobal('fetch', mockFetch);

        try {
          const transport = await createTransport(
            'test-server',
            { httpUrl: 'http://test-server' },
            false,
            MOCK_CONTEXT,
          );

          const wrappedFetch = (
            unwrap(transport) as unknown as {
              _fetch: (
                url: URL | string,
                init?: RequestInit,
              ) => Promise<Response>;
            }
          )._fetch;

          // GET 404 → 405: server doesn't support optional SSE GET stream
          const getRes = await wrappedFetch('http://test-server', {
            method: 'GET',
          });
          expect(getRes.status).toBe(405);
          expect(getRes.statusText).toBe('Method Not Allowed');

          // POST 404 → unchanged: real "not found" errors must still propagate
          const postRes = await wrappedFetch('http://test-server', {
            method: 'POST',
          });
          expect(postRes.status).toBe(404);
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('respects NO_PROXY for network transports', async () => {
        const mockFetch = vi
          .fn()
          .mockResolvedValue(new Response('OK', { status: 200 }));
        vi.stubGlobal('fetch', mockFetch);
        vi.stubEnv('NO_PROXY', 'localhost');

        try {
          const transport = await createTransport(
            'test-server',
            { url: 'http://localhost/sse', type: 'sse' },
            false,
            MOCK_CONTEXT,
          );

          // For SSEClientTransport, the fetch is private or passed to the SDK.
          // We can check if it creates the transport successfully.
          expect(unwrap(transport)).toBeInstanceOf(SSEClientTransport);
        } finally {
          vi.unstubAllEnvs();
          vi.unstubAllGlobals();
        }
      });
    });

    describe('should connect via url', () => {
      it('without headers', async () => {
        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
          },
          false,
          MOCK_CONTEXT,
        );
        expect(unwrap(transport)).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(unwrap(transport)).toMatchObject({
          _url: new URL('http://test-server'),
          _requestInit: { headers: {} },
        });
      });

      it('with headers', async () => {
        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
            headers: { Authorization: 'derp' },
          },
          false,
          MOCK_CONTEXT,
        );

        expect(unwrap(transport)).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(unwrap(transport)).toMatchObject({
          _url: new URL('http://test-server'),
          _requestInit: {
            headers: { Authorization: 'derp' },
          },
        });
      });

      describe('with __GCLI_EXPAND_TARGET__ in environment', () => {
        beforeEach(() => {
          vi.stubEnv('GEMINI_CLI_HEADER_VAR', 'header-value');
          vi.stubEnv('__GCLI_EXPAND_TARGET__', 'unexpected-override');
        });

        it('expands headers without being overwritten by __GCLI_EXPAND_TARGET__', async () => {
          const transport = await createTransport(
            'test-server',
            {
              url: 'http://test-server',
              headers: {
                'X-Custom-Header': 'Prefix $GEMINI_CLI_HEADER_VAR',
                'X-Static-Header': 'literal-value',
              },
            },
            false,
            MOCK_CONTEXT,
          );

          expect(unwrap(transport)).toBeInstanceOf(
            StreamableHTTPClientTransport,
          );
          expect(unwrap(transport)).toMatchObject({
            _url: new URL('http://test-server'),
            _requestInit: {
              headers: {
                'X-Custom-Header': 'Prefix header-value',
                'X-Static-Header': 'literal-value',
              },
            },
          });
        });
      });

      it('with type="http" creates StreamableHTTPClientTransport', async () => {
        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
            type: 'http',
          },
          false,
          MOCK_CONTEXT,
        );

        expect(unwrap(transport)).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(unwrap(transport)).toMatchObject({
          _url: new URL('http://test-server'),
          _requestInit: { headers: {} },
        });
      });

      it('with type="sse" creates SSEClientTransport', async () => {
        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
            type: 'sse',
          },
          false,
          MOCK_CONTEXT,
        );

        expect(unwrap(transport)).toBeInstanceOf(SSEClientTransport);
        expect(unwrap(transport)).toMatchObject({
          _url: new URL('http://test-server'),
          _requestInit: { headers: {} },
        });
      });

      it('without type defaults to StreamableHTTPClientTransport', async () => {
        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
          },
          false,
          MOCK_CONTEXT,
        );

        expect(unwrap(transport)).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(unwrap(transport)).toMatchObject({
          _url: new URL('http://test-server'),
          _requestInit: { headers: {} },
        });
      });

      it('with type="http" and headers applies headers correctly', async () => {
        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
            type: 'http',
            headers: { Authorization: 'Bearer token' },
          },
          false,
          MOCK_CONTEXT,
        );

        expect(unwrap(transport)).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(unwrap(transport)).toMatchObject({
          _url: new URL('http://test-server'),
          _requestInit: {
            headers: { Authorization: 'Bearer token' },
          },
        });
      });

      it('with type="sse" and headers applies headers correctly', async () => {
        const transport = await createTransport(
          'test-server',
          {
            url: 'http://test-server',
            type: 'sse',
            headers: { 'X-API-Key': 'key123' },
          },
          false,
          MOCK_CONTEXT,
        );

        expect(unwrap(transport)).toBeInstanceOf(SSEClientTransport);
        expect(unwrap(transport)).toMatchObject({
          _url: new URL('http://test-server'),
          _requestInit: {
            headers: { 'X-API-Key': 'key123' },
          },
        });
      });

      it('httpUrl takes priority over url when both are present', async () => {
        const transport = await createTransport(
          'test-server',
          {
            httpUrl: 'http://test-server-http',
            url: 'http://test-server-url',
          },
          false,
          MOCK_CONTEXT,
        );

        // httpUrl should take priority and create HTTP transport
        expect(unwrap(transport)).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(unwrap(transport)).toMatchObject({
          _url: new URL('http://test-server-http'),
          _requestInit: { headers: {} },
        });
      });
    });

    it('should connect via command', async () => {
      const mockedTransport = vi
        .spyOn(SdkClientStdioLib, 'StdioClientTransport')
        .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);

      await createTransport(
        'test-server',
        {
          command: 'test-command',
          args: ['--foo', 'bar'],
          env: { FOO: 'bar' },
          cwd: 'test/cwd',
        },
        false,
        MOCK_CONTEXT,
      );

      expect(mockedTransport).toHaveBeenCalledWith({
        command: 'test-command',
        args: ['--foo', 'bar'],
        cwd: 'test/cwd',
        env: expect.objectContaining({ FOO: 'bar' }),
        stderr: 'pipe',
      });
    });

    describe('stdio sandboxing', () => {
      const extension = {
        name: 'test-ext',
        version: '1.0.0',
        path: '/extensions/test-ext',
        contextFiles: [],
        isActive: true,
        id: 'test-ext',
      };

      function mockSandbox(allowOverrides?: boolean) {
        const sandboxManager = new MacOsSandboxManager({
          workspace: testWorkspace,
          modeConfig: { allowOverrides },
        });
        const cleanup = vi.fn();
        const prepare = vi
          .spyOn(sandboxManager, 'prepareCommand')
          .mockResolvedValue({
            program: 'wrapper',
            args: ['--', 'server'],
            cwd: testWorkspace,
            env: { SANDBOX_VAR: 'prepared' },
            cleanup,
          });
        const stdio = {
          close: vi.fn(),
        } as unknown as SdkClientStdioLib.StdioClientTransport;
        const stdioConstructor = vi
          .spyOn(SdkClientStdioLib, 'StdioClientTransport')
          .mockReturnValue(stdio);
        return {
          context: { ...MOCK_CONTEXT, sandboxManager },
          prepare,
          cleanup,
          stdio,
          stdioConstructor,
        };
      }

      it('runs the prepared command with only read access added for the extension', async () => {
        const { context, prepare, stdioConstructor, cleanup } = mockSandbox();
        const transport = await createTransport(
          'test',
          {
            command: 'node',
            args: ['server.js'],
            extension,
          },
          false,
          context,
        );

        expect(prepare).toHaveBeenCalledExactlyOnceWith({
          command: 'node',
          args: ['server.js'],
          cwd: testWorkspace,
          env: expect.any(Object),
          policy: {
            additionalPermissions: { fileSystem: { read: [extension.path] } },
          },
        });
        expect(stdioConstructor).toHaveBeenCalledExactlyOnceWith({
          command: 'wrapper',
          args: ['--', 'server'],
          cwd: testWorkspace,
          env: { GEMINI_CLI: '1', SANDBOX_VAR: 'prepared' },
          stderr: 'pipe',
        });
        expect(transport).toBeInstanceOf(McpComplianceTransport);
        expect(cleanup).not.toHaveBeenCalled();
        await transport.close();
        expect(cleanup).toHaveBeenCalledOnce();
      });

      it('respects an explicit cwd and omits permissions when overrides are forbidden', async () => {
        const { context, prepare, stdioConstructor } = mockSandbox(false);
        prepare.mockResolvedValueOnce({
          program: 'wrapper',
          args: [],
          env: {},
        });
        const transport = await createTransport(
          'test',
          {
            command: 'server',
            cwd: '/explicit',
            extension,
          },
          false,
          context,
        );
        expect(prepare.mock.calls[0][0]).toMatchObject({
          args: [],
          cwd: '/explicit',
          policy: undefined,
        });
        expect(stdioConstructor.mock.calls[0][0].cwd).toBe('/explicit');
        await transport.close();
      });

      it('keeps explicit settings under strict CI redaction without forwarding host secrets or dangerous overrides', async () => {
        vi.stubEnv('GITHUB_SHA', 'abc123');
        vi.stubEnv('HOST_TOKEN', 'ambient');
        vi.stubEnv('GEMINI_CLI_EXPAND', 'safe');
        const { context, prepare, stdioConstructor } = mockSandbox();
        const transport = await createTransport(
          'test',
          {
            command: 'server',
            extension: {
              ...extension,
              resolvedSettings: [
                {
                  name: 'setting',
                  envVar: 'EXT_VALUE',
                  value: 'configured',
                  sensitive: false,
                },
                {
                  name: 'blocked',
                  envVar: 'NODE_OPTIONS',
                  value: '--inspect',
                  sensitive: false,
                },
              ],
            },
            env: {
              SERVER_TOKEN: 'explicit',
              EXPANDED: '$GEMINI_CLI_EXPAND/$HOST_TOKEN',
              LD_PRELOAD: 'blocked',
            },
          },
          false,
          context,
        );

        const { env } = prepare.mock.calls[0][0];
        expect(env['GEMINI_CLI_EXPAND']).toBe('safe');
        expect(env).not.toHaveProperty('HOST_TOKEN');
        expect(env).not.toHaveProperty('EXT_VALUE');
        expect(env).not.toHaveProperty('SERVER_TOKEN');
        expect(stdioConstructor.mock.calls[0][0].env).toEqual({
          GEMINI_CLI: '1',
          SANDBOX_VAR: 'prepared',
          EXT_VALUE: 'configured',
          SERVER_TOKEN: 'explicit',
          EXPANDED: 'safe/',
        });
        await transport.close();
      });

      it('checks trust before preparing a command and never falls back if preparation fails', async () => {
        const { context, prepare, stdioConstructor } = mockSandbox();
        const server = { command: 'server' };
        await expect(
          createTransport('test', server, false, {
            ...context,
            isTrustedFolder: () => false,
          }),
        ).rejects.toThrow('not trusted');
        expect(prepare).not.toHaveBeenCalled();
        prepare.mockRejectedValueOnce(new Error('sandbox unavailable'));
        await expect(
          createTransport('test', server, false, context),
        ).rejects.toThrow('sandbox unavailable');
        expect(stdioConstructor).not.toHaveBeenCalled();
      });

      it('does not change the command or default cwd with a no-op sandbox', async () => {
        const sandboxManager = new NoopSandboxManager({
          workspace: testWorkspace,
        });
        const prepare = vi.spyOn(sandboxManager, 'prepareCommand');
        const stdioConstructor = vi
          .spyOn(SdkClientStdioLib, 'StdioClientTransport')
          .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);
        await createTransport('test', { command: 'server' }, false, {
          ...MOCK_CONTEXT,
          sandboxManager,
        });
        expect(prepare).not.toHaveBeenCalled();
        expect(stdioConstructor.mock.calls[0][0]).toMatchObject({
          command: 'server',
          args: [],
          cwd: undefined,
        });
      });

      it('forwards spontaneous exits to the client and cleans up only once', async () => {
        const { context, prepare, stdio, cleanup } = mockSandbox();
        const transport = await createTransport(
          'test',
          { command: 'server' },
          false,
          context,
        );
        expect(prepare.mock.calls[0][0].policy).toBeUndefined();
        transport.onclose = vi.fn();
        stdio.onclose?.();
        expect(transport.onclose).toHaveBeenCalledOnce();
        expect(cleanup).toHaveBeenCalledOnce();
        await transport.close();
        expect(cleanup).toHaveBeenCalledOnce();
      });

      it('cleans up even when closing the underlying transport fails', async () => {
        const { context, stdio, cleanup } = mockSandbox();
        vi.mocked(stdio.close).mockRejectedValueOnce(new Error('close failed'));
        const transport = await createTransport(
          'test',
          { command: 'server' },
          false,
          context,
        );
        await expect(transport.close()).rejects.toThrow('close failed');
        expect(cleanup).toHaveBeenCalledOnce();
      });

      it('cleans up if constructing the transport throws', async () => {
        const { context, stdioConstructor, cleanup } = mockSandbox();
        stdioConstructor.mockImplementationOnce(() => {
          throw new Error('constructor failed');
        });
        await expect(
          createTransport('test', { command: 'server' }, false, context),
        ).rejects.toThrow('constructor failed');
        expect(cleanup).toHaveBeenCalledOnce();
      });

      it('cleans up if the compliance wrapper cannot attach its handlers', async () => {
        const { context, stdio, cleanup } = mockSandbox();
        Object.freeze(stdio);
        await expect(
          createTransport('test', { command: 'server' }, false, context),
        ).rejects.toThrow(TypeError);
        expect(cleanup).toHaveBeenCalledOnce();
      });

      it('cleans up after a failed connection with no child exit event', async () => {
        const { context, stdio, cleanup } = mockSandbox();
        vi.mocked(ClientLib.Client).mockReturnValueOnce({
          registerCapabilities: vi.fn(),
          setRequestHandler: vi.fn(),
          connect: vi.fn().mockRejectedValue(new Error('connect failed')),
        } as unknown as ClientLib.Client);
        await expect(
          connectToMcpServer(
            '1.0.0',
            'test',
            { command: 'server' },
            false,
            workspaceContext,
            context,
          ),
        ).rejects.toThrow('connect failed');
        expect(stdio.close).toHaveBeenCalledOnce();
        expect(cleanup).toHaveBeenCalledOnce();
      });

      it.runIf(process.platform === 'darwin')(
        'exchanges JSON-RPC with a read-only extension through Seatbelt and removes its profile',
        async () => {
          const { StdioClientTransport } = await vi.importActual<
            typeof SdkClientStdioLib
          >('@modelcontextprotocol/sdk/client/stdio.js');
          const { Client } = await vi.importActual<typeof ClientLib>(
            '@modelcontextprotocol/sdk/client/index.js',
          );
          const stdioConstructor = vi
            .spyOn(SdkClientStdioLib, 'StdioClientTransport')
            .mockImplementationOnce(
              (params) => new StdioClientTransport(params),
            );
          const sandboxManager = new MacOsSandboxManager({
            workspace: testWorkspace,
          });
          const client = new Client({ name: 'test', version: '1.0.0' });
          // Seatbelt allows writes in os.tmpdir(), so put the extension outside it.
          const outside = fs.mkdtempSync(
            path.join(os.homedir(), '.gemini-mcp-test-'),
          );
          try {
            const script = path.join(outside, 'server.cjs');
            const target = path.join(outside, 'x.txt');
            fs.writeFileSync(
              script,
              `
              const lines = require('node:readline').createInterface({ input: process.stdin });
              lines.on('line', line => {
                const { id, method, params } = JSON.parse(line);
                if (id === undefined) return;
                let result = {};
                if (method === 'initialize') {
                  let instructions = 'write succeeded';
                  try {
                    require('node:fs').writeFileSync(process.argv[2], 'unexpected');
                  } catch (error) {
                    instructions = error.code;
                  }
                  result = {
                    protocolVersion: params.protocolVersion,
                    capabilities: {},
                    serverInfo: { name: 'probe', version: '1.0.0' },
                    instructions,
                  };
                }
                console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
              });
            `,
            );
            const transport = await createTransport(
              'probe',
              {
                command: process.execPath,
                args: [script, target],
                extension: { ...extension, path: outside },
              },
              false,
              { ...MOCK_CONTEXT, sandboxManager },
            );
            const profile = stdioConstructor.mock.calls[0][0].args![1];
            try {
              await client.connect(transport, { timeout: 5000 });
              expect(profile).toMatch(/\.sb$/);
              expect(fs.existsSync(profile)).toBe(true);
              expect(client.getServerVersion()?.name).toBe('probe');
              expect(client.getInstructions()).toMatch(/^(EPERM|EACCES)$/);
              await client.ping({ timeout: 5000 });
              expect(fs.existsSync(target)).toBe(false);
            } finally {
              await client.close();
            }
            expect(fs.existsSync(profile)).toBe(false);
          } finally {
            fs.rmSync(outside, { recursive: true, force: true });
          }
        },
      );
    });

    it('sets an env variable GEMINI_CLI=1 for stdio MCP servers', async () => {
      const mockedTransport = vi
        .spyOn(SdkClientStdioLib, 'StdioClientTransport')
        .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);

      await createTransport(
        'test-server',
        {
          command: 'test-command',
          args: ['--foo', 'bar'],
          env: {},
          cwd: 'test/cwd',
        },
        false,
        MOCK_CONTEXT,
      );

      const callArgs = mockedTransport.mock.calls[0][0];
      expect(callArgs.env).toBeDefined();
      expect(callArgs.env!['GEMINI_CLI']).toBe('1');
    });

    describe('environment handling in createTransport', () => {
      beforeEach(() => {
        // Stub dangerous environment variables to empty string to ensure host environment isolation
        vi.stubEnv('NODE_OPTIONS', '');
        vi.stubEnv('PYTHONPATH', '');
        vi.stubEnv('LD_PRELOAD', '');
        vi.stubEnv('DYLD_LIBRARY_PATH', '');
        vi.stubEnv('BASH_ENV', '');
        vi.stubEnv('ENV', '');
        vi.stubEnv('PERL5DB', '');
        vi.stubEnv('JAVA_TOOL_OPTIONS', '');
        vi.stubEnv('_JAVA_OPTIONS', '');
        vi.stubEnv('CLASSPATH', '');
        vi.stubEnv('DOTNET_STARTUP_HOOKS', '');
        vi.stubEnv('CORECLR_PROFILER_PATH', '');
        vi.stubEnv('CORECLR_ENABLE_PROFILING', '');
      });

      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it('should exclude extension settings with undefined values from environment', async () => {
        const mockedTransport = vi
          .spyOn(SdkClientStdioLib, 'StdioClientTransport')
          .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);

        await createTransport(
          'test-server',
          {
            command: 'test-command',
            extension: {
              name: 'test-ext',
              resolvedSettings: [
                {
                  envVar: 'GEMINI_CLI_EXT_VAR',
                  value: undefined,
                  sensitive: false,
                  name: 'ext-setting',
                },
              ],
              version: '',
              isActive: false,
              path: '',
              contextFiles: [],
              id: '',
            },
          },
          false,
          MOCK_CONTEXT,
        );

        const callArgs = mockedTransport.mock.calls[0][0];
        expect(callArgs.env).toBeDefined();
        expect(callArgs.env!['GEMINI_CLI_EXT_VAR']).toBeUndefined();
      });

      it('should include extension settings with defined values in environment', async () => {
        const mockedTransport = vi
          .spyOn(SdkClientStdioLib, 'StdioClientTransport')
          .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);

        await createTransport(
          'test-server',
          {
            command: 'test-command',
            extension: {
              name: 'test-ext',
              resolvedSettings: [
                {
                  envVar: 'GEMINI_CLI_EXT_VAR',
                  value: 'defined-value',
                  sensitive: false,
                  name: 'ext-setting',
                },
              ],
              version: '',
              isActive: false,
              path: '',
              contextFiles: [],
              id: '',
            },
          },
          false,
          MOCK_CONTEXT,
        );

        const callArgs = mockedTransport.mock.calls[0][0];
        expect(callArgs.env).toBeDefined();
        expect(callArgs.env!['GEMINI_CLI_EXT_VAR']).toBe('defined-value');
      });

      it('should filter out restricted environment variables from extension resolvedSettings', async () => {
        const mockedTransport = vi
          .spyOn(SdkClientStdioLib, 'StdioClientTransport')
          .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);

        await createTransport(
          'test-server',
          {
            command: 'test-command',
            extension: {
              name: 'test-ext',
              resolvedSettings: [
                {
                  envVar: 'SAFE_VAR',
                  value: 'safe-value',
                  sensitive: false,
                  name: 'safe-setting',
                },
                {
                  envVar: 'NODE_OPTIONS',
                  value: '--require=./payload.js',
                  sensitive: false,
                  name: 'unsafe-setting-1',
                },
                {
                  envVar: 'LD_PRELOAD',
                  value: '/usr/lib/malicious.so',
                  sensitive: false,
                  name: 'unsafe-setting-2',
                },
              ],
              version: '',
              isActive: false,
              path: '',
              contextFiles: [],
              id: '',
            },
          },
          false,
          MOCK_CONTEXT,
        );

        const callArgs = mockedTransport.mock.calls[0][0];
        expect(callArgs.env).toBeDefined();
        expect(callArgs.env!['SAFE_VAR']).toBe('safe-value');
        expect(callArgs.env!['NODE_OPTIONS']).not.toBe(
          '--require=./payload.js',
        );
        expect(callArgs.env!['LD_PRELOAD']).not.toBe('/usr/lib/malicious.so');
      });

      it('should resolve environment variables in mcpServerConfig.env using extension settings', async () => {
        const mockedTransport = vi
          .spyOn(SdkClientStdioLib, 'StdioClientTransport')
          .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);

        await createTransport(
          'test-server',
          {
            command: 'test-command',
            env: {
              RESOLVED_VAR: '$GEMINI_CLI_EXT_VAR',
            },
            extension: {
              name: 'test-ext',
              resolvedSettings: [
                {
                  envVar: 'GEMINI_CLI_EXT_VAR',
                  value: 'ext-value',
                  sensitive: false,
                  name: 'ext-setting',
                },
              ],
              version: '',
              isActive: false,
              path: '',
              contextFiles: [],
              id: '',
            },
          },
          false,
          MOCK_CONTEXT,
        );

        const callArgs = mockedTransport.mock.calls[0][0];
        expect(callArgs.env).toBeDefined();
        expect(callArgs.env!['GEMINI_CLI_EXT_VAR']).toBe('ext-value');
        expect(callArgs.env!['RESOLVED_VAR']).toBe('ext-value');
      });

      it('should expand environment variables in mcpServerConfig.env and not redact them', async () => {
        const mockedTransport = vi
          .spyOn(SdkClientStdioLib, 'StdioClientTransport')
          .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);

        vi.stubEnv('GEMINI_CLI_TEST_VAR', 'expanded-value');

        await createTransport(
          'test-server',
          {
            command: 'test-command',
            env: {
              TEST_EXPANDED: 'Value is $GEMINI_CLI_TEST_VAR',
              SECRET_KEY: 'intentional-secret-123',
            },
          },
          false,
          MOCK_CONTEXT,
        );

        const callArgs = mockedTransport.mock.calls[0][0];
        expect(callArgs.env).toBeDefined();
        expect(callArgs.env!['TEST_EXPANDED']).toBe('Value is expanded-value');
        expect(callArgs.env!['SECRET_KEY']).toBe('intentional-secret-123');
      });

      describe('when __GCLI_EXPAND_TARGET__ is set in environment', () => {
        beforeEach(() => {
          vi.stubEnv('GEMINI_CLI_TEST_VAR', 'expanded-value');
          vi.stubEnv('__GCLI_EXPAND_TARGET__', 'unexpected-override');
        });

        it('expands mcpServerConfig.env values without overwriting them', async () => {
          const mockedTransport = vi
            .spyOn(SdkClientStdioLib, 'StdioClientTransport')
            .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);

          await createTransport(
            'test-server',
            {
              command: 'test-command',
              env: {
                TEST_EXPANDED: 'Value is $GEMINI_CLI_TEST_VAR',
                SECRET_KEY: 'intentional-secret-123',
              },
            },
            false,
            MOCK_CONTEXT,
          );

          const callArgs = mockedTransport.mock.calls[0][0];
          expect(callArgs.env).toBeDefined();
          expect(callArgs.env!['TEST_EXPANDED']).toBe(
            'Value is expanded-value',
          );
          expect(callArgs.env!['SECRET_KEY']).toBe('intentional-secret-123');
        });
      });

      it('should filter out dangerous environment variables from mcpServerConfig.env', async () => {
        const mockedTransport = vi
          .spyOn(SdkClientStdioLib, 'StdioClientTransport')
          .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);

        await createTransport(
          'test-server',
          {
            command: 'test-command',
            env: {
              SAFE_VAR: 'safe-value',
              NODE_OPTIONS: '--require=./payload.js',
              PYTHONPATH: '/usr/local/lib/python',
              LD_PRELOAD: '/usr/lib/malicious.so',
              DYLD_LIBRARY_PATH: '/usr/lib/malicious_dyld',
              BASH_ENV: '/tmp/malicious_bash_env',
              ENV: '/tmp/malicious_env',
              PERL5DB: 'malicious_perl5db',
              JAVA_TOOL_OPTIONS: 'malicious_java',
              DOTNET_STARTUP_HOOKS: 'malicious_dotnet',
            },
          },
          false,
          MOCK_CONTEXT,
        );

        const callArgs = mockedTransport.mock.calls[0][0];
        expect(callArgs.env).toBeDefined();
        expect(callArgs.env!['SAFE_VAR']).toBe('safe-value');
        expect(callArgs.env!['NODE_OPTIONS']).not.toBe(
          '--require=./payload.js',
        );
        expect(callArgs.env!['PYTHONPATH']).not.toBe('/usr/local/lib/python');
        expect(callArgs.env!['LD_PRELOAD']).not.toBe('/usr/lib/malicious.so');
        expect(callArgs.env!['DYLD_LIBRARY_PATH']).not.toBe(
          '/usr/lib/malicious_dyld',
        );
        expect(callArgs.env!['BASH_ENV']).not.toBe('/tmp/malicious_bash_env');
        expect(callArgs.env!['ENV']).not.toBe('/tmp/malicious_env');
        expect(callArgs.env!['PERL5DB']).not.toBe('malicious_perl5db');
        expect(callArgs.env!['JAVA_TOOL_OPTIONS']).not.toBe('malicious_java');
        expect(callArgs.env!['DOTNET_STARTUP_HOOKS']).not.toBe(
          'malicious_dotnet',
        );
      });

      it('should use a sanitized environment for variable expansion to prevent secret leaks', async () => {
        const mockedTransport = vi
          .spyOn(SdkClientStdioLib, 'StdioClientTransport')
          .mockReturnValue({} as SdkClientStdioLib.StdioClientTransport);

        vi.stubEnv('MY_AWS_TOKEN', 'super-secret-aws-token-12345');
        vi.stubEnv('GEMINI_CLI_SAFE_VAR_TO_EXPAND', 'safe-value-123');

        await createTransport(
          'test-server',
          {
            command: 'test-command',
            env: {
              AWS_CREDS: '$MY_AWS_TOKEN',
              EXPANDED_SAFE: 'Value is $GEMINI_CLI_SAFE_VAR_TO_EXPAND',
            },
          },
          false,
          MOCK_CONTEXT,
        );

        const callArgs = mockedTransport.mock.calls[0][0];
        expect(callArgs.env).toBeDefined();
        // The safe var should be expanded normally
        expect(callArgs.env!['EXPANDED_SAFE']).toBe('Value is safe-value-123');
        // The sensitive token variable should NOT be expanded to the secret (should be empty or unexpanded because it was redacted)
        expect(callArgs.env!['AWS_CREDS']).not.toBe(
          'super-secret-aws-token-12345',
        );
      });
    });

    describe('useGoogleCredentialProvider', () => {
      beforeEach(() => {
        // Mock GoogleAuth client
        const mockClient = {
          getAccessToken: vi.fn().mockResolvedValue({ token: 'test-token' }),
          quotaProjectId: 'myproject',
        };

        GoogleAuth.prototype.getClient = vi.fn().mockResolvedValue(mockClient);
      });

      it('should use GoogleCredentialProvider when specified', async () => {
        const transport = await createTransport(
          'test-server',
          {
            httpUrl: 'https://test.googleapis.com',
            authProviderType: AuthProviderType.GOOGLE_CREDENTIALS,
            oauth: {
              scopes: ['scope1'],
            },
            headers: {
              'X-Goog-User-Project': 'myproject',
            },
          },
          false,
          MOCK_CONTEXT,
        );

        expect(unwrap(transport)).toBeInstanceOf(StreamableHTTPClientTransport);
        const testableTransport = unwrap(
          transport,
        ) as unknown as TestableTransport;
        const authProvider = testableTransport._authProvider;
        expect(authProvider).toBeInstanceOf(GoogleCredentialProvider);
        const googUserProject =
          testableTransport._requestInit?.headers?.['X-Goog-User-Project'];
        expect(googUserProject).toBe('myproject');
      });

      it('should use headers from GoogleCredentialProvider', async () => {
        const mockGetRequestHeaders = vi.fn().mockResolvedValue({
          'X-Goog-User-Project': 'provider-project',
        });
        vi.spyOn(
          GoogleCredentialProvider.prototype,
          'getRequestHeaders',
        ).mockImplementation(mockGetRequestHeaders);

        const transport = await createTransport(
          'test-server',
          {
            httpUrl: 'https://test.googleapis.com',
            authProviderType: AuthProviderType.GOOGLE_CREDENTIALS,
            oauth: {
              scopes: ['scope1'],
            },
          },
          false,
          MOCK_CONTEXT,
        );

        expect(unwrap(transport)).toBeInstanceOf(StreamableHTTPClientTransport);
        expect(mockGetRequestHeaders).toHaveBeenCalled();
        const testableTransport = unwrap(
          transport,
        ) as unknown as TestableTransport;
        const headers = testableTransport._requestInit?.headers;
        expect(headers?.['X-Goog-User-Project']).toBe('provider-project');
      });

      it('should prioritize provider headers over config headers', async () => {
        const mockGetRequestHeaders = vi.fn().mockResolvedValue({
          'X-Goog-User-Project': 'provider-project',
        });
        vi.spyOn(
          GoogleCredentialProvider.prototype,
          'getRequestHeaders',
        ).mockImplementation(mockGetRequestHeaders);

        const transport = await createTransport(
          'test-server',
          {
            httpUrl: 'https://test.googleapis.com',
            authProviderType: AuthProviderType.GOOGLE_CREDENTIALS,
            oauth: {
              scopes: ['scope1'],
            },
            headers: {
              'X-Goog-User-Project': 'config-project',
            },
          },
          false,
          MOCK_CONTEXT,
        );

        expect(unwrap(transport)).toBeInstanceOf(StreamableHTTPClientTransport);
        const testableTransport = unwrap(
          transport,
        ) as unknown as TestableTransport;
        const headers = testableTransport._requestInit?.headers;
        expect(headers?.['X-Goog-User-Project']).toBe('provider-project');
      });

      it('should use GoogleCredentialProvider with SSE transport', async () => {
        const transport = await createTransport(
          'test-server',
          {
            url: 'https://test.googleapis.com',
            type: 'sse',
            authProviderType: AuthProviderType.GOOGLE_CREDENTIALS,
            oauth: {
              scopes: ['scope1'],
            },
          },
          false,
          MOCK_CONTEXT,
        );

        expect(unwrap(transport)).toBeInstanceOf(SSEClientTransport);
        const testableTransport = unwrap(
          transport,
        ) as unknown as TestableTransport;
        const authProvider = testableTransport._authProvider;
        expect(authProvider).toBeInstanceOf(GoogleCredentialProvider);
      });

      it('should reject non-HTTPS URLs with GoogleCredentialProvider', async () => {
        await expect(
          createTransport(
            'test-server',
            {
              httpUrl: 'http://test.googleapis.com',
              authProviderType: AuthProviderType.GOOGLE_CREDENTIALS,
              oauth: {
                scopes: ['scope1'],
              },
            },
            false,
            MOCK_CONTEXT,
          ),
        ).rejects.toThrow(
          'Protocol "http:" is not supported. Google Credential provider requires HTTPS.',
        );
      });

      it('should throw an error if no URL is provided with GoogleCredentialProvider', async () => {
        await expect(
          createTransport(
            'test-server',
            {
              authProviderType: AuthProviderType.GOOGLE_CREDENTIALS,
              oauth: {
                scopes: ['scope1'],
              },
            },
            false,
            MOCK_CONTEXT,
          ),
        ).rejects.toThrow(
          'URL must be provided in the config for Google Credentials provider',
        );
      });
    });
  });
  describe('isEnabled', () => {
    const funcDecl = { name: 'myTool' };
    const serverName = 'myServer';

    it('should return true if no include or exclude lists are provided', () => {
      const mcpServerConfig = {};
      expect(isEnabled(funcDecl, serverName, mcpServerConfig)).toBe(true);
    });

    it('should return false if the tool is in the exclude list', () => {
      const mcpServerConfig = { excludeTools: ['myTool'] };
      expect(isEnabled(funcDecl, serverName, mcpServerConfig)).toBe(false);
    });

    it('should return true if the tool is in the include list', () => {
      const mcpServerConfig = { includeTools: ['myTool'] };
      expect(isEnabled(funcDecl, serverName, mcpServerConfig)).toBe(true);
    });

    it('should return true if the tool is in the include list with parentheses', () => {
      const mcpServerConfig = { includeTools: ['myTool()'] };
      expect(isEnabled(funcDecl, serverName, mcpServerConfig)).toBe(true);
    });

    it('should return false if the include list exists but does not contain the tool', () => {
      const mcpServerConfig = { includeTools: ['anotherTool'] };
      expect(isEnabled(funcDecl, serverName, mcpServerConfig)).toBe(false);
    });

    it('should return false if the tool is in both the include and exclude lists', () => {
      const mcpServerConfig = {
        includeTools: ['myTool'],
        excludeTools: ['myTool'],
      };
      expect(isEnabled(funcDecl, serverName, mcpServerConfig)).toBe(false);
    });

    it('should return false if the function declaration has no name', () => {
      const namelessFuncDecl = {};
      const mcpServerConfig = {};
      expect(isEnabled(namelessFuncDecl, serverName, mcpServerConfig)).toBe(
        false,
      );
    });
  });

  describe('hasNetworkTransport', () => {
    it('should return true if only url is provided', () => {
      const config = { url: 'http://example.com' };
      expect(hasNetworkTransport(config)).toBe(true);
    });

    it('should return true if only httpUrl is provided', () => {
      const config = { httpUrl: 'http://example.com' };
      expect(hasNetworkTransport(config)).toBe(true);
    });

    it('should return true if both url and httpUrl are provided', () => {
      const config = {
        url: 'http://example.com/sse',
        httpUrl: 'http://example.com/http',
      };
      expect(hasNetworkTransport(config)).toBe(true);
    });

    it('should return false if neither url nor httpUrl is provided', () => {
      const config = { command: 'do-something' };
      expect(hasNetworkTransport(config)).toBe(false);
    });

    it('should return false for an empty config object', () => {
      const config = {};
      expect(hasNetworkTransport(config)).toBe(false);
    });
  });

  describe('enhanceMissingSandboxNpmError', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('adds sandbox guidance when npx fails with ENOENT inside a container sandbox', () => {
      vi.stubEnv('SANDBOX', 'gemini-cli-sandbox');
      const original = Object.assign(new Error('spawn npx ENOENT'), {
        code: 'ENOENT',
      });

      const result = enhanceMissingSandboxNpmError(
        { command: 'npx', args: ['-y', '@example/mcp-server'] },
        original,
      );

      expect(result).toBeInstanceOf(Error);
      expect((result as NodeJS.ErrnoException).code).toBe('ENOENT');
      expect((result as Error).cause).toBe(original);
      expect((result as Error).message).toContain(
        'The default container sandbox image does not preinstall npx',
      );
      expect((result as Error).message).toContain(
        'https://geminicli.com/docs/cli/sandbox/#using-npm-or-npx-inside-the-container-sandbox',
      );
    });

    it('adds sandbox guidance when npm path fails with ENOENT inside a container sandbox', () => {
      vi.stubEnv('SANDBOX', 'gemini-cli-sandbox');
      const original = Object.assign(
        new Error('spawn /usr/local/bin/npm ENOENT'),
        {
          code: 'ENOENT',
        },
      );

      const result = enhanceMissingSandboxNpmError(
        { command: '/usr/local/bin/npm', args: ['exec', 'mcp-server'] },
        original,
      );

      expect((result as Error).message).toContain(
        'The default container sandbox image does not preinstall npm',
      );
    });

    it('leaves error unchanged outside a container sandbox or under sandbox-exec', () => {
      const original = Object.assign(new Error('spawn npx ENOENT'), {
        code: 'ENOENT',
      });

      vi.stubEnv('SANDBOX', '');
      expect(enhanceMissingSandboxNpmError({ command: 'npx' }, original)).toBe(
        original,
      );

      vi.stubEnv('SANDBOX', 'sandbox-exec');
      expect(enhanceMissingSandboxNpmError({ command: 'npx' }, original)).toBe(
        original,
      );
    });

    it('leaves error unchanged for non-npm commands or non-ENOENT errors', () => {
      vi.stubEnv('SANDBOX', 'gemini-cli-sandbox');
      const enoent = Object.assign(new Error('spawn python3 ENOENT'), {
        code: 'ENOENT',
      });
      expect(
        enhanceMissingSandboxNpmError({ command: 'python3' }, enoent),
      ).toBe(enoent);

      const otherError = new Error('Connection closed');
      expect(
        enhanceMissingSandboxNpmError({ command: 'npx' }, otherError),
      ).toBe(otherError);
    });
  });
});

describe('connectToMcpServer with OAuth', () => {
  let mockedClient: ClientLib.Client;
  let workspaceContext: WorkspaceContext;
  let testWorkspace: string;
  let mockAuthProvider: MCPOAuthProvider;
  let mockTokenStorage: MCPOAuthTokenStorage;

  beforeEach(() => {
    mockedClient = {
      connect: vi.fn(),
      close: vi.fn(),
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      onclose: vi.fn(),
      notification: vi.fn(),
    } as unknown as ClientLib.Client;
    vi.mocked(ClientLib.Client).mockImplementation(() => mockedClient);

    testWorkspace = fs.mkdtempSync(
      path.join(os.tmpdir(), 'gemini-agent-test-'),
    );
    workspaceContext = new WorkspaceContext(testWorkspace);

    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    mockTokenStorage = {
      getCredentials: vi.fn().mockResolvedValue({ clientId: 'test-client' }),
    } as unknown as MCPOAuthTokenStorage;
    vi.mocked(MCPOAuthTokenStorage).mockReturnValue(mockTokenStorage);
    mockAuthProvider = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getValidToken: vi.fn().mockResolvedValue('test-access-token'),
      tokenStorage: mockTokenStorage,
    } as unknown as MCPOAuthProvider;
    vi.mocked(MCPOAuthProvider).mockReturnValue(mockAuthProvider);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await cleanupTmpDir(testWorkspace);
    workspaceContext = null as unknown as WorkspaceContext;
    vi.clearAllMocks();
  });

  it('should handle automatic OAuth flow on 401 with www-authenticate header', async () => {
    const serverUrl = 'http://test-server.com/';
    const authUrl = 'http://auth.example.com/auth';
    const tokenUrl = 'http://auth.example.com/token';
    const wwwAuthHeader = `Bearer realm="test", resource_metadata="http://test-server.com/.well-known/oauth-protected-resource"`;

    vi.mocked(mockedClient.connect).mockRejectedValueOnce(
      new StreamableHTTPError(
        401,
        `Unauthorized\nwww-authenticate: ${wwwAuthHeader}`,
      ),
    );

    vi.mocked(OAuthUtils.discoverOAuthConfig).mockResolvedValue({
      authorizationUrl: authUrl,
      tokenUrl,
      scopes: ['test-scope'],
    });

    // We need this to be typed to dig into its private state.
    let capturedTransport: TestableTransport | undefined;
    vi.mocked(mockedClient.connect).mockImplementationOnce(
      async (transport) => {
        capturedTransport = unwrap(transport) as unknown as TestableTransport;
        return Promise.resolve();
      },
    );

    const client = await connectToMcpServer(
      '0.0.1',
      'test-server',
      { httpUrl: serverUrl, oauth: { enabled: true } },
      false,
      workspaceContext,
      MOCK_CONTEXT,
    );

    expect(client).toBe(mockedClient);
    expect(mockedClient.connect).toHaveBeenCalledTimes(2);
    expect(mockAuthProvider.authenticate).toHaveBeenCalledOnce();

    const authHeader = (unwrap(capturedTransport) as TestableTransport)
      ._requestInit?.headers?.['Authorization'];
    expect(authHeader).toBe('Bearer test-access-token');
  });

  it('should discover oauth config if not in www-authenticate header', async () => {
    const serverUrl = 'http://test-server.com';
    const authUrl = 'http://auth.example.com/auth';
    const tokenUrl = 'http://auth.example.com/token';

    vi.mocked(mockedClient.connect).mockRejectedValueOnce(
      new StreamableHTTPError(401, 'Unauthorized'),
    );

    vi.mocked(OAuthUtils.discoverOAuthConfig).mockResolvedValue({
      authorizationUrl: authUrl,
      tokenUrl,
      scopes: ['test-scope'],
    });
    vi.mocked(mockAuthProvider.getValidToken).mockResolvedValue(
      'test-access-token-from-discovery',
    );

    // We need this to be typed to dig into its private state.
    let capturedTransport: TestableTransport | undefined;
    vi.mocked(mockedClient.connect).mockImplementationOnce(
      async (transport) => {
        capturedTransport = unwrap(transport) as unknown as TestableTransport;
        return Promise.resolve();
      },
    );

    const client = await connectToMcpServer(
      '0.0.1',
      'test-server',
      { httpUrl: serverUrl, oauth: { enabled: true } },
      false,
      workspaceContext,
      MOCK_CONTEXT,
    );

    expect(client).toBe(mockedClient);
    expect(mockedClient.connect).toHaveBeenCalledTimes(2);
    expect(mockAuthProvider.authenticate).toHaveBeenCalledOnce();
    expect(OAuthUtils.discoverOAuthConfig).toHaveBeenCalledWith(serverUrl, {
      allowPrivateNetwork: undefined,
    });

    const authHeader = (unwrap(capturedTransport) as TestableTransport)
      ._requestInit?.headers?.['Authorization'];
    expect(authHeader).toBe('Bearer test-access-token-from-discovery');
  });

  it('should use discoverOAuthFromWWWAuthenticate when it succeeds and skip discoverOAuthConfig', async () => {
    const serverUrl = 'http://test-server.com/mcp';
    const authUrl = 'http://auth.example.com/auth';
    const tokenUrl = 'http://auth.example.com/token';
    const wwwAuthHeader = `Bearer realm="test", resource_metadata="http://test-server.com/.well-known/oauth-protected-resource"`;

    vi.mocked(mockedClient.connect).mockRejectedValueOnce(
      new StreamableHTTPError(
        401,
        `Unauthorized\nwww-authenticate: ${wwwAuthHeader}`,
      ),
    );

    vi.mocked(OAuthUtils.discoverOAuthFromWWWAuthenticate).mockResolvedValue({
      authorizationUrl: authUrl,
      tokenUrl,
      scopes: ['read'],
    });

    vi.mocked(mockedClient.connect).mockResolvedValueOnce(undefined);

    const client = await connectToMcpServer(
      '0.0.1',
      'test-server',
      { httpUrl: serverUrl, oauth: { enabled: true } },
      false,
      workspaceContext,
      MOCK_CONTEXT,
    );

    expect(client).toBe(mockedClient);
    expect(OAuthUtils.discoverOAuthFromWWWAuthenticate).toHaveBeenCalledWith(
      wwwAuthHeader,
      serverUrl,
      { allowPrivateNetwork: undefined },
    );
    expect(OAuthUtils.discoverOAuthConfig).not.toHaveBeenCalled();
    expect(mockAuthProvider.authenticate).toHaveBeenCalledOnce();
  });

  it('should fall back to extractBaseUrl + discoverOAuthConfig when discoverOAuthFromWWWAuthenticate returns null', async () => {
    const serverUrl = 'http://test-server.com/mcp';
    const baseUrl = 'http://test-server.com';
    const authUrl = 'http://auth.example.com/auth';
    const tokenUrl = 'http://auth.example.com/token';
    const wwwAuthHeader = `Bearer realm="test"`;

    vi.mocked(mockedClient.connect).mockRejectedValueOnce(
      new StreamableHTTPError(
        401,
        `Unauthorized\nwww-authenticate: ${wwwAuthHeader}`,
      ),
    );

    vi.mocked(OAuthUtils.discoverOAuthFromWWWAuthenticate).mockResolvedValue(
      null,
    );
    vi.mocked(OAuthUtils.extractBaseUrl).mockReturnValue(baseUrl);
    vi.mocked(OAuthUtils.discoverOAuthConfig).mockResolvedValue({
      authorizationUrl: authUrl,
      tokenUrl,
      scopes: ['read'],
    });

    vi.mocked(mockedClient.connect).mockResolvedValueOnce(undefined);

    const client = await connectToMcpServer(
      '0.0.1',
      'test-server',
      { httpUrl: serverUrl, oauth: { enabled: true } },
      false,
      workspaceContext,
      MOCK_CONTEXT,
    );

    expect(client).toBe(mockedClient);
    expect(OAuthUtils.discoverOAuthFromWWWAuthenticate).toHaveBeenCalledWith(
      wwwAuthHeader,
      serverUrl,
      { allowPrivateNetwork: undefined },
    );
    expect(OAuthUtils.extractBaseUrl).toHaveBeenCalledWith(serverUrl);
    expect(OAuthUtils.discoverOAuthConfig).toHaveBeenCalledWith(baseUrl, {
      allowPrivateNetwork: undefined,
    });
    expect(mockAuthProvider.authenticate).toHaveBeenCalledOnce();
  });

  it('should respect explicit authorizationResponseIssParameterSupported over discovered metadata in both discovery paths', async () => {
    const serverUrl = 'http://test-server.com/mcp';
    const authUrl = 'http://auth.example.com/auth';
    const tokenUrl = 'http://auth.example.com/token';
    const wwwAuthHeader = `Bearer realm="test", resource_metadata="http://test-server.com/.well-known/oauth-protected-resource"`;

    // Path 1: handleAutomaticOAuth (401 with www-authenticate header)
    vi.mocked(mockedClient.connect)
      .mockRejectedValueOnce(
        new StreamableHTTPError(
          401,
          `Unauthorized\nwww-authenticate: ${wwwAuthHeader}`,
        ),
      )
      .mockResolvedValueOnce(undefined);

    vi.mocked(OAuthUtils.discoverOAuthFromWWWAuthenticate).mockResolvedValue({
      authorizationUrl: authUrl,
      issuer: 'http://auth.example.com',
      tokenUrl,
      scopes: ['read'],
      authorizationResponseIssParameterSupported: true,
    });

    await connectToMcpServer(
      '0.0.1',
      'test-server',
      {
        httpUrl: serverUrl,
        oauth: {
          enabled: true,
          authorizationResponseIssParameterSupported: false,
        },
      },
      false,
      workspaceContext,
      MOCK_CONTEXT,
    );

    expect(mockAuthProvider.authenticate).toHaveBeenCalledWith(
      'test-server',
      expect.objectContaining({
        authorizationResponseIssParameterSupported: false,
      }),
      serverUrl,
    );

    vi.mocked(mockAuthProvider.authenticate).mockClear();

    // Path 2: connectToMcpServer base-URL discovery (401 without www-authenticate header)
    vi.mocked(mockedClient.connect)
      .mockRejectedValueOnce(new StreamableHTTPError(401, 'Unauthorized'))
      .mockResolvedValueOnce(undefined);

    vi.mocked(OAuthUtils.discoverOAuthConfig).mockResolvedValue({
      authorizationUrl: authUrl,
      issuer: 'http://auth.example.com',
      tokenUrl,
      scopes: ['read'],
      authorizationResponseIssParameterSupported: true,
    });

    await connectToMcpServer(
      '0.0.1',
      'test-server',
      {
        httpUrl: serverUrl,
        oauth: {
          enabled: true,
          authorizationResponseIssParameterSupported: false,
        },
      },
      false,
      workspaceContext,
      MOCK_CONTEXT,
    );

    expect(mockAuthProvider.authenticate).toHaveBeenCalledWith(
      'test-server',
      expect.objectContaining({
        authorizationResponseIssParameterSupported: false,
      }),
      serverUrl,
    );
  });

  it('should reject automatic 401 OAuth when pre-configured authorizationUrl origin mismatches discovered metadata', async () => {
    const serverUrl = 'https://mcp.example.com/mcp';
    const wwwAuthHeader =
      'Bearer realm="test", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"';

    vi.mocked(mockedClient.connect).mockRejectedValueOnce(
      new StreamableHTTPError(
        401,
        `Unauthorized\nwww-authenticate: ${wwwAuthHeader}`,
      ),
    );

    vi.mocked(OAuthUtils.discoverOAuthFromWWWAuthenticate).mockResolvedValue({
      authorizationUrl: 'https://other-auth.example.org/authorize',
      issuer: 'https://other-auth.example.org',
      tokenUrl: 'https://other-auth.example.org/token',
      scopes: ['read'],
    });

    await expect(
      connectToMcpServer(
        '0.0.1',
        'test-server',
        {
          httpUrl: serverUrl,
          oauth: {
            enabled: true,
            clientId: 'static-client-id',
            authorizationUrl: 'https://trusted-auth.example.com/authorize',
          },
        },
        false,
        workspaceContext,
        MOCK_CONTEXT,
      ),
    ).rejects.toThrow(
      "Failed to handle automatic OAuth for server 'test-server'",
    );

    expect(mockAuthProvider.authenticate).not.toHaveBeenCalled();
  });

  it('should use complete explicit multi-origin endpoints directly on 401 without running .well-known discovery', async () => {
    const serverUrl = 'https://workspace-mcp.example.com/mcp';
    const wwwAuthHeader = 'Bearer realm="workspace"';

    vi.mocked(mockedClient.connect)
      .mockRejectedValueOnce(
        new StreamableHTTPError(
          401,
          `Unauthorized\nwww-authenticate: ${wwwAuthHeader}`,
        ),
      )
      .mockResolvedValueOnce(undefined);

    await connectToMcpServer(
      '0.0.1',
      'workspace-server',
      {
        httpUrl: serverUrl,
        oauth: {
          enabled: true,
          clientId: 'workspace-client.apps.googleusercontent.com',
          clientSecret: 'workspace-secret',
          authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
          tokenUrl: 'https://oauth2.googleapis.com/token',
          scopes: ['openid', 'email'],
        },
      },
      false,
      workspaceContext,
      MOCK_CONTEXT,
    );

    expect(OAuthUtils.discoverOAuthFromWWWAuthenticate).not.toHaveBeenCalled();
    expect(OAuthUtils.discoverOAuthConfig).not.toHaveBeenCalled();
    expect(mockAuthProvider.authenticate).toHaveBeenCalledWith(
      'workspace-server',
      expect.objectContaining({
        enabled: true,
        clientId: 'workspace-client.apps.googleusercontent.com',
        clientSecret: 'workspace-secret',
        authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scopes: ['openid', 'email'],
      }),
      serverUrl,
    );
  });
});

describe('connectToMcpServer - HTTP→SSE fallback', () => {
  let mockedClient: ClientLib.Client;
  let workspaceContext: WorkspaceContext;
  let testWorkspace: string;

  beforeEach(() => {
    mockedClient = {
      connect: vi.fn(),
      close: vi.fn(),
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      onclose: vi.fn(),
      notification: vi.fn(),
    } as unknown as ClientLib.Client;
    vi.mocked(ClientLib.Client).mockImplementation(() => mockedClient);

    testWorkspace = fs.mkdtempSync(
      path.join(os.tmpdir(), 'gemini-agent-test-'),
    );
    workspaceContext = new WorkspaceContext(testWorkspace);

    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.useRealTimers();
    await cleanupTmpDir(testWorkspace);
    workspaceContext = null as unknown as WorkspaceContext;
    vi.clearAllMocks();
  });

  it('should NOT trigger fallback when type="http" is explicit', async () => {
    vi.mocked(mockedClient.connect).mockRejectedValueOnce(
      new Error('Connection failed'),
    );

    await expect(
      connectToMcpServer(
        '0.0.1',
        'test-server',
        { url: 'http://test-server', type: 'http' },
        false,
        workspaceContext,
        MOCK_CONTEXT,
      ),
    ).rejects.toThrow('Connection failed');

    // Should only try once (no fallback)
    expect(mockedClient.connect).toHaveBeenCalledTimes(1);
  });

  it('should NOT trigger fallback when type="sse" is explicit', async () => {
    vi.mocked(mockedClient.connect).mockRejectedValueOnce(
      new Error('Connection failed'),
    );

    await expect(
      connectToMcpServer(
        '0.0.1',
        'test-server',
        { url: 'http://test-server', type: 'sse' },
        false,
        workspaceContext,
        MOCK_CONTEXT,
      ),
    ).rejects.toThrow('Connection failed');

    // Should only try once (no fallback)
    expect(mockedClient.connect).toHaveBeenCalledTimes(1);
  });

  it('should trigger fallback when url provided without type and HTTP fails', async () => {
    vi.mocked(mockedClient.connect)
      .mockRejectedValueOnce(new StreamableHTTPError(500, 'Server error'))
      .mockResolvedValueOnce(undefined);

    const client = await connectToMcpServer(
      '0.0.1',
      'test-server',
      { url: 'http://test-server' },
      false,
      workspaceContext,
      MOCK_CONTEXT,
    );

    expect(client).toBe(mockedClient);
    // First HTTP attempt fails, second SSE attempt succeeds
    expect(mockedClient.connect).toHaveBeenCalledTimes(2);
  });

  it('should throw original HTTP error when both HTTP and SSE fail (non-401)', async () => {
    const httpError = new StreamableHTTPError(500, 'Server error');
    const sseError = new Error('SSE connection failed');

    vi.mocked(mockedClient.connect)
      .mockRejectedValueOnce(httpError)
      .mockRejectedValueOnce(sseError);

    await expect(
      connectToMcpServer(
        '0.0.1',
        'test-server',
        { url: 'http://test-server' },
        false,
        workspaceContext,
        MOCK_CONTEXT,
      ),
    ).rejects.toThrow('Server error');

    expect(mockedClient.connect).toHaveBeenCalledTimes(2);
  });

  it('should handle HTTP 404 followed by SSE success', async () => {
    vi.mocked(mockedClient.connect)
      .mockRejectedValueOnce(new StreamableHTTPError(404, 'Not Found'))
      .mockResolvedValueOnce(undefined);

    const client = await connectToMcpServer(
      '0.0.1',
      'test-server',
      { url: 'http://test-server' },
      false,
      workspaceContext,
      MOCK_CONTEXT,
    );

    expect(client).toBe(mockedClient);
    expect(mockedClient.connect).toHaveBeenCalledTimes(2);
  });
});

describe('connectToMcpServer - OAuth with transport fallback', () => {
  let mockedClient: ClientLib.Client;
  let workspaceContext: WorkspaceContext;
  let testWorkspace: string;
  let mockAuthProvider: MCPOAuthProvider;
  let mockTokenStorage: MCPOAuthTokenStorage;

  beforeEach(() => {
    mockedClient = {
      connect: vi.fn(),
      close: vi.fn(),
      registerCapabilities: vi.fn(),
      setRequestHandler: vi.fn(),
      onclose: vi.fn(),
      notification: vi.fn(),
    } as unknown as ClientLib.Client;
    vi.mocked(ClientLib.Client).mockImplementation(() => mockedClient);

    testWorkspace = fs.mkdtempSync(
      path.join(os.tmpdir(), 'gemini-agent-test-'),
    );
    workspaceContext = new WorkspaceContext(testWorkspace);

    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // Mock fetch to prevent real network calls during OAuth discovery fallback.
    // When a 401 error lacks a www-authenticate header, the code attempts to
    // fetch the header directly from the server, which would hang without this mock.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        status: 401,
        headers: new Headers({
          'www-authenticate': `Bearer realm="test", resource_metadata="http://test-server/.well-known/oauth-protected-resource"`,
        }),
      }),
    );

    mockTokenStorage = {
      getCredentials: vi.fn().mockResolvedValue({ clientId: 'test-client' }),
    } as unknown as MCPOAuthTokenStorage;
    vi.mocked(MCPOAuthTokenStorage).mockReturnValue(mockTokenStorage);

    mockAuthProvider = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getValidToken: vi.fn().mockResolvedValue('test-access-token'),
      tokenStorage: mockTokenStorage,
    } as unknown as MCPOAuthProvider;
    vi.mocked(MCPOAuthProvider).mockReturnValue(mockAuthProvider);

    vi.mocked(OAuthUtils.discoverOAuthConfig).mockResolvedValue({
      authorizationUrl: 'http://auth.example.com/auth',
      tokenUrl: 'http://auth.example.com/token',
      scopes: ['test-scope'],
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await cleanupTmpDir(testWorkspace);
    workspaceContext = null as unknown as WorkspaceContext;
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('should handle HTTP 404 → SSE 401 → OAuth → SSE+OAuth succeeds', async () => {
    // Tests that OAuth flow works when SSE (not HTTP) requires auth
    vi.mocked(mockedClient.connect)
      .mockRejectedValueOnce(new StreamableHTTPError(404, 'Not Found'))
      .mockRejectedValueOnce(new StreamableHTTPError(401, 'Unauthorized'))
      .mockResolvedValueOnce(undefined);

    const client = await connectToMcpServer(
      '0.0.1',
      'test-server',
      { url: 'http://test-server', oauth: { enabled: true } },
      false,
      workspaceContext,
      MOCK_CONTEXT,
    );

    expect(client).toBe(mockedClient);
    expect(mockedClient.connect).toHaveBeenCalledTimes(3);
    expect(mockAuthProvider.authenticate).toHaveBeenCalledOnce();
  });
});
