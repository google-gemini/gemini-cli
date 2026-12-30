/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mocked,
  type MockInstance,
} from 'vitest';
import { Config, type ConfigParameters } from '../config/config.js';
import { ApprovalMode } from '../policy/types.js';

import { ToolRegistry, DiscoveredTool } from './tool-registry.js';
import {
  DISCOVERED_TOOL_PREFIX,
  UPDATE_TOPIC_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
} from './tool-names.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { coreEvents } from '../utils/events.js';
import { resetToolLimitWarningDeduplicationForTesting } from './constants.js';
import {
  mcpToTool,
  type FunctionDeclaration,
  type CallableTool,
} from '@google/genai';
import { spawn } from 'node:child_process';

import fs from 'node:fs';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolErrorType } from './tool-error.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';

vi.mock('node:fs');

// Mock node:child_process
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual('node:child_process');
  return {
    ...actual,
    execSync: vi.fn(),
    spawn: vi.fn(),
  };
});

// Mock MCP SDK Client and Transports
const mockMcpClientConnect = vi.fn();
const mockMcpClientOnError = vi.fn();
const mockStdioTransportClose = vi.fn();
const mockSseTransportClose = vi.fn();

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => {
  const MockClient = vi.fn().mockImplementation(() => ({
    connect: mockMcpClientConnect,
    set onerror(handler: any) {
      mockMcpClientOnError(handler);
    },
  }));
  return { Client: MockClient };
});

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => {
  const MockStdioClientTransport = vi.fn().mockImplementation(() => ({
    stderr: {
      on: vi.fn(),
    },
    close: mockStdioTransportClose,
  }));
  return { StdioClientTransport: MockStdioClientTransport };
});

vi.mock('@modelcontextprotocol/sdk/client/sse.js', () => {
  const MockSSEClientTransport = vi.fn().mockImplementation(() => ({
    close: mockSseTransportClose,
  }));
  return { SSEClientTransport: MockSSEClientTransport };
});

// Mock @google/genai mcpToTool
vi.mock('@google/genai', async () => {
  const actualGenai =
    await vi.importActual<typeof import('@google/genai')>('@google/genai');
  return {
    ...actualGenai,
    mcpToTool: vi.fn().mockImplementation(() => ({
      tool: vi.fn().mockResolvedValue({ functionDeclarations: [] }),
      callTool: vi.fn(),
    })),
  };
});

// Mock tool-names to provide a consistent alias for testing
vi.mock('./tool-names.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./tool-names.js')>();
  const mockedAliases: Record<string, string> = {
    ...actual.TOOL_LEGACY_ALIASES,
    legacy_test_tool: 'current_test_tool',
  };
  return {
    ...actual,
    TOOL_LEGACY_ALIASES: mockedAliases,
    // Override getToolAliases to use the mocked aliases map
    getToolAliases: (name: string): string[] => {
      const aliases = new Set<string>([name]);
      const canonicalName = mockedAliases[name] ?? name;
      aliases.add(canonicalName);
      for (const [legacyName, currentName] of Object.entries(mockedAliases)) {
        if (currentName === canonicalName) {
          aliases.add(legacyName);
        }
      }
      return Array.from(aliases);
    },
  };
});

// Helper to create a mock CallableTool for specific test needs
const createMockCallableTool = (
  toolDeclarations: FunctionDeclaration[],
): Mocked<CallableTool> => ({
  tool: vi.fn().mockResolvedValue({ functionDeclarations: toolDeclarations }),
  callTool: vi.fn(),
});

// Helper to create a DiscoveredMCPTool
const mockMessageBusForHelper = {
  publish: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
} as unknown as MessageBus;

const createMCPTool = (
  serverName: string,
  toolName: string,
  description: string,
  mockCallable: CallableTool = {} as CallableTool,
) =>
  new DiscoveredMCPTool(
    mockCallable,
    serverName,
    toolName,
    description,
    {},
    mockMessageBusForHelper,
  );

// Helper to create a mock spawn process for tool discovery
const createDiscoveryProcess = (toolDeclarations: FunctionDeclaration[]) => {
  const mockProcess = {
    stdout: { on: vi.fn(), removeListener: vi.fn() },
    stderr: { on: vi.fn(), removeListener: vi.fn() },
    on: vi.fn(),
  };

  mockProcess.stdout.on.mockImplementation((event, callback) => {
    if (event === 'data') {
      callback(
        Buffer.from(
          JSON.stringify([{ functionDeclarations: toolDeclarations }]),
        ),
      );
    }
    return mockProcess as any;
  });

  mockProcess.on.mockImplementation((event, callback) => {
    if (event === 'close') {
      callback(0);
    }
    return mockProcess as any;
  });

  return mockProcess;
};

// Helper to create a mock spawn process for tool execution
const createExecutionProcess = (exitCode: number, stderrMessage?: string) => {
  const mockProcess = {
    stdout: { on: vi.fn(), removeListener: vi.fn() },
    stderr: { on: vi.fn(), removeListener: vi.fn() },
    stdin: { write: vi.fn(), end: vi.fn() },
    on: vi.fn(),
    connected: true,
    disconnect: vi.fn(),
    removeListener: vi.fn(),
  };

  if (stderrMessage) {
    mockProcess.stderr.on.mockImplementation((event, callback) => {
      if (event === 'data') {
        callback(Buffer.from(stderrMessage));
      }
    });
  }

  mockProcess.on.mockImplementation((event, callback) => {
    if (event === 'close') {
      callback(exitCode);
    }
  });

  return mockProcess;
};

const baseConfigParams: ConfigParameters = {
  cwd: '/tmp',
  model: 'test-model',
  embeddingModel: 'test-embedding-model',
  sandbox: undefined,
  targetDir: '/test/dir',
  debugMode: false,
  userMemory: '',
  geminiMdFileCount: 0,
  approvalMode: ApprovalMode.DEFAULT,
  sessionId: 'test-session-id',
};

describe('ToolRegistry', () => {
  let config: Config;
  let toolRegistry: ToolRegistry;
  const mockMessageBus = {
    publish: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
  } as unknown as MessageBus;
  let mockConfigGetToolDiscoveryCommand: ReturnType<typeof vi.spyOn>;
  let mockConfigGetExcludedTools: MockInstance<
    typeof Config.prototype.getExcludeTools
  >;

  beforeEach(() => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.statSync).mockReturnValue({
      isDirectory: () => true,
    } as fs.Stats);
    config = new Config(baseConfigParams);
    toolRegistry = new ToolRegistry(config, mockMessageBus);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    mockMcpClientConnect.mockReset().mockResolvedValue(undefined);
    mockStdioTransportClose.mockReset();
    mockSseTransportClose.mockReset();
    vi.mocked(mcpToTool).mockClear();
    vi.mocked(mcpToTool).mockReturnValue(createMockCallableTool([]));

    mockConfigGetToolDiscoveryCommand = vi.spyOn(
      config,
      'getToolDiscoveryCommand',
    );
    mockConfigGetExcludedTools = vi.spyOn(config, 'getExcludeTools');
    vi.spyOn(config, 'getMcpServers');
    vi.spyOn(config, 'getMcpServerCommand');
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue({
      clear: vi.fn(),
      removePromptsByServer: vi.fn(),
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe('registerTool', () => {
    it('should register a new tool', () => {
      const tool = new MockTool({ name: 'mock-tool' });
      toolRegistry.registerTool(tool);
      expect(toolRegistry.getTool('mock-tool')).toBe(tool);
    });

    it('should pass modelId to getSchema when getting function declarations', () => {
      const tool = new MockTool({ name: 'mock-tool' });
      const getSchemaSpy = vi.spyOn(tool, 'getSchema');
      toolRegistry.registerTool(tool);

      const modelId = 'test-model-id';
      toolRegistry.getFunctionDeclarations(modelId);

      expect(getSchemaSpy).toHaveBeenCalledWith(modelId);
    });
  });

  describe('removeMcpToolsByServer', () => {
    it('should remove all tools from a specific server', () => {
      const serverName = 'test-server';
      const mcpTool1 = createMCPTool(serverName, 'tool1', 'desc1');
      const mcpTool2 = createMCPTool(serverName, 'tool2', 'desc2');
      const otherTool = createMCPTool('other-server', 'tool3', 'desc3');

      toolRegistry.registerTool(mcpTool1);
      toolRegistry.registerTool(mcpTool2);
      toolRegistry.registerTool(otherTool);

      expect(toolRegistry.getToolsByServer(serverName)).toHaveLength(2);

      toolRegistry.removeMcpToolsByServer(serverName);

      expect(toolRegistry.getToolsByServer(serverName)).toHaveLength(0);
      expect(toolRegistry.getToolsByServer('other-server')).toHaveLength(1);
    });
  });

  describe('excluded tools', () => {
    const simpleTool = new MockTool({
      name: 'tool-a',
      displayName: 'Tool a',
    });
    const excludedTool = new ExcludedMockTool({
      name: 'excluded-tool-class',
      displayName: 'Excluded Tool Class',
    });
    const mcpTool = createMCPTool(
      'mcp-server',
      'excluded-mcp-tool',
      'description',
    );
    const allowedTool = new MockTool({
      name: 'allowed-tool',
      displayName: 'Allowed Tool',
    });

    it.each([
      {
        name: 'should match simple names',
        tools: [simpleTool],
        excludedTools: ['tool-a'],
      },
      {
        name: 'should match simple MCP tool names',
        tools: [mcpTool],
        excludedTools: [mcpTool.name],
      },
      {
        name: 'should match qualified MCP tool names',
        tools: [mcpTool],
        excludedTools: [mcpTool.name],
      },
      {
        name: 'should match class names',
        tools: [excludedTool],
        excludedTools: ['ExcludedMockTool'],
      },
      {
        name: 'should exclude a tool when its legacy alias is in excludeTools',
        tools: [
          new MockTool({
            name: 'current_test_tool',
            displayName: 'Current Test Tool',
          }),
        ],
        excludedTools: ['legacy_test_tool'],
      },
      {
        name: 'should exclude a tool when its current name is in excludeTools and tool is registered under current name',
        tools: [
          new MockTool({
            name: 'current_test_tool',
            displayName: 'Current Test Tool',
          }),
        ],
        excludedTools: ['current_test_tool'],
      },
    ])('$name', ({ tools, excludedTools }) => {
      toolRegistry.registerTool(allowedTool);
      for (const tool of tools) {
        toolRegistry.registerTool(tool);
      }
      mockConfigGetExcludedTools.mockReturnValue(new Set(excludedTools));

      expect(toolRegistry.getAllTools()).toEqual([allowedTool]);
      expect(toolRegistry.getAllToolNames()).toEqual([allowedTool.name]);
      expect(toolRegistry.getFunctionDeclarations()).toEqual(
        toolRegistry.getFunctionDeclarationsFiltered([allowedTool.name]),
      );
      for (const tool of tools) {
        expect(toolRegistry.getTool(tool.name)).toBeUndefined();
        expect(
          toolRegistry.getFunctionDeclarationsFiltered([tool.name]),
        ).toHaveLength(0);
        if (tool instanceof DiscoveredMCPTool) {
          expect(toolRegistry.getToolsByServer(tool.serverName)).toHaveLength(
            0,
          );
        }
      }
    });
  });

  describe('getAllTools', () => {
    it('should return all registered tools sorted alphabetically by displayName', () => {
      // Register tools with displayNames in non-alphabetical order
      const toolC = new MockTool({ name: 'c-tool', displayName: 'Tool C' });
      const toolA = new MockTool({ name: 'a-tool', displayName: 'Tool A' });
      const toolB = new MockTool({ name: 'b-tool', displayName: 'Tool B' });

      toolRegistry.registerTool(toolC);
      toolRegistry.registerTool(toolA);
      toolRegistry.registerTool(toolB);

      const allTools = toolRegistry.getAllTools();
      const displayNames = allTools.map((t) => t.displayName);

      // Assert that the returned array is sorted by displayName
      expect(displayNames).toEqual(['Tool A', 'Tool B', 'Tool C']);
    });
  });

  describe('getAllToolNames', () => {
    it('should return all registered tool names with qualified names for MCP tools', () => {
      // Register tools with displayNames in non-alphabetical order
      const toolC = new MockTool({ name: 'c-tool', displayName: 'Tool C' });
      const toolA = new MockTool({ name: 'a-tool', displayName: 'Tool A' });
      const mcpTool = createMCPTool('my-server', 'my-tool', 'desc');

      toolRegistry.registerTool(toolC);
      toolRegistry.registerTool(toolA);
      toolRegistry.registerTool(mcpTool);

      const toolNames = toolRegistry.getAllToolNames();

      // Assert that the returned array contains all tool names, with MCP qualified
      expect(toolNames).toContain('c-tool');
      expect(toolNames).toContain('a-tool');
      expect(toolNames).toContain('mcp_my-server_my-tool');
      expect(toolNames).toHaveLength(3);
    });

    it('should deduplicate tool names', () => {
      const serverName = 'my-server';
      const toolName = 'my-tool';
      const mcpTool = createMCPTool(serverName, toolName, 'desc');

      // Register same MCP tool twice
      toolRegistry.registerTool(mcpTool);
      toolRegistry.registerTool(mcpTool);

      const toolNames = toolRegistry.getAllToolNames();
      expect(toolNames).toEqual([`mcp_${serverName}_${toolName}`]);
    });
  });

  describe('getToolsByServer', () => {
    it('should return an empty array if no tools match the server name', () => {
      toolRegistry.registerTool(new MockTool({ name: 'mock-tool' }));
      expect(toolRegistry.getToolsByServer('any-mcp-server')).toEqual([]);
    });

    it('should return only tools matching the server name, sorted by name', async () => {
      const server1Name = 'mcp-server-uno';
      const server2Name = 'mcp-server-dos';
      const mcpTool1_c = createMCPTool(server1Name, 'zebra-tool', 'd1');
      const mcpTool1_a = createMCPTool(server1Name, 'apple-tool', 'd2');
      const mcpTool1_b = createMCPTool(server1Name, 'banana-tool', 'd3');
      const mcpTool2 = createMCPTool(server2Name, 'tool-on-server2', 'd4');
      const nonMcpTool = new MockTool({ name: 'regular-tool' });

      toolRegistry.registerTool(mcpTool1_c);
      toolRegistry.registerTool(mcpTool1_a);
      toolRegistry.registerTool(mcpTool1_b);
      toolRegistry.registerTool(mcpTool2);
      toolRegistry.registerTool(nonMcpTool);

      const toolsFromServer1 = toolRegistry.getToolsByServer(server1Name);
      const toolNames = toolsFromServer1.map((t) => t.name);

      // Assert that the array has the correct tools and is sorted by name
      expect(toolsFromServer1).toHaveLength(3);
      expect(toolNames).toEqual([
        'mcp_mcp-server-uno_apple-tool',
        'mcp_mcp-server-uno_banana-tool',
        'mcp_mcp-server-uno_zebra-tool',
      ]);

      // Assert that all returned tools are indeed from the correct server
      for (const tool of toolsFromServer1) {
        expect((tool as DiscoveredMCPTool).serverName).toBe(server1Name);
      }

      // Assert that the other server's tools are returned correctly
      const toolsFromServer2 = toolRegistry.getToolsByServer(server2Name);
      expect(toolsFromServer2).toHaveLength(1);
      expect(toolsFromServer2[0].name).toBe(mcpTool2.name);
    });
  });

  describe('sortTools', () => {
    it('should sort tools by priority: built-in, discovered, then MCP (by server name)', () => {
      const builtIn1 = new MockTool({ name: 'builtin-1' });
      const builtIn2 = new MockTool({ name: 'builtin-2' });
      const discovered1 = new DiscoveredTool(
        config,
        'discovered-1',
        DISCOVERED_TOOL_PREFIX + 'discovered-1',
        'desc',
        {},
        mockMessageBus,
      );
      const mcpZebra = createMCPTool('zebra-server', 'mcp-zebra', 'desc');
      const mcpApple = createMCPTool('apple-server', 'mcp-apple', 'desc');

      // Register in mixed order
      toolRegistry.registerTool(mcpZebra);
      toolRegistry.registerTool(discovered1);
      toolRegistry.registerTool(builtIn1);
      toolRegistry.registerTool(mcpApple);
      toolRegistry.registerTool(builtIn2);

      toolRegistry.sortTools();

      expect(toolRegistry.getAllToolNames()).toEqual([
        'builtin-1',
        'builtin-2',
        DISCOVERED_TOOL_PREFIX + 'discovered-1',
        'mcp_apple-server_mcp-apple',
        'mcp_zebra-server_mcp-zebra',
      ]);
    });
  });

  describe('discoverTools', () => {
    it('should will preserve tool parametersJsonSchema during discovery from command', async () => {
      const discoveryCommand = 'my-discovery-command';
      mockConfigGetToolDiscoveryCommand.mockReturnValue(discoveryCommand);

      const unsanitizedToolDeclaration: FunctionDeclaration = {
        name: 'tool-with-bad-format',
        description: 'A tool with an invalid format property',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            some_string: {
              type: 'string',
              format: 'uuid', // This is an unsupported format
            },
          },
        },
      };

      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValue(
        createDiscoveryProcess([unsanitizedToolDeclaration]) as any,
      );

      await toolRegistry.discoverAllTools();

      const discoveredTool = toolRegistry.getTool(
        DISCOVERED_TOOL_PREFIX + 'tool-with-bad-format',
      );
      expect(discoveredTool).toBeDefined();

      const registeredParams = (discoveredTool as DiscoveredTool).schema
        .parametersJsonSchema;
      expect(registeredParams).toStrictEqual({
        type: 'object',
        properties: {
          some_string: {
            type: 'string',
            format: 'uuid',
          },
          wait_for_previous: {
            type: 'boolean',
            description:
              'Set to true to wait for all previously requested tools in this turn to complete before starting. Set to false (or omit) to run in parallel. Use true when this tool depends on the output of previous tools.',
          },
        },
      });
    });

    it('should return a DISCOVERED_TOOL_EXECUTION_ERROR on tool failure', async () => {
      const discoveryCommand = 'my-discovery-command';
      mockConfigGetToolDiscoveryCommand.mockReturnValue(discoveryCommand);
      vi.spyOn(config, 'getToolCallCommand').mockReturnValue('my-call-command');

      const toolDeclaration: FunctionDeclaration = {
        name: 'failing-tool',
        description: 'A tool that fails',
        parametersJsonSchema: {
          type: 'object',
          properties: {},
        },
      };

      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValueOnce(
        createDiscoveryProcess([toolDeclaration]) as any,
      );

      await toolRegistry.discoverAllTools();
      const discoveredTool = toolRegistry.getTool(
        DISCOVERED_TOOL_PREFIX + 'failing-tool',
      );
      expect(discoveredTool).toBeDefined();

      mockSpawn.mockReturnValueOnce(
        createExecutionProcess(1, 'Something went wrong') as any,
      );

      const invocation = (discoveredTool as DiscoveredTool).build({});
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.error?.type).toBe(
        ToolErrorType.DISCOVERED_TOOL_EXECUTION_ERROR,
      );
      expect(result.llmContent).toContain('Stderr: Something went wrong');
      expect(result.llmContent).toContain('Exit Code: 1');
    });

    it('should pass MessageBus to DiscoveredTool and its invocations', async () => {
      const discoveryCommand = 'my-discovery-command';
      mockConfigGetToolDiscoveryCommand.mockReturnValue(discoveryCommand);

      const toolDeclaration: FunctionDeclaration = {
        name: 'policy-test-tool',
        description: 'tests policy',
        parametersJsonSchema: { type: 'object', properties: {} },
      };

      const mockSpawn = vi.mocked(spawn);
      mockSpawn.mockReturnValueOnce(
        createDiscoveryProcess([toolDeclaration]) as any,
      );

      await toolRegistry.discoverAllTools();
      const tool = toolRegistry.getTool(
        DISCOVERED_TOOL_PREFIX + 'policy-test-tool',
      );
      expect(tool).toBeDefined();
      expect((tool as any).messageBus).toBe(mockMessageBus);

      const invocation = tool!.build({});
      expect((invocation as any).messageBus).toBe(mockMessageBus);
    });
  });

  describe('getTool', () => {
    it('should retrieve an MCP tool by its fully qualified name', () => {
      const serverName = 'my-server';
      const toolName = 'my-tool';
      const mcpTool = createMCPTool(serverName, toolName, 'description');

      // Register tool
      toolRegistry.registerTool(mcpTool);

      // Verify it is available as 'mcp_my-server_my-tool'
      const fullyQualifiedName = `mcp_${serverName}_${toolName}`;
      const retrievedTool = toolRegistry.getTool(fullyQualifiedName);

      expect(retrievedTool).toBeDefined();
      expect(retrievedTool?.name).toBe(fullyQualifiedName);
    });

    it('should retrieve an MCP tool by its fully qualified name when tool name has special characters', () => {
      const serverName = 'my-server';
      // Use a space which is invalid and will be replaced by underscore
      const toolName = 'my tool';
      const validToolName = 'my_tool';
      const mcpTool = createMCPTool(serverName, toolName, 'description');

      // Register tool
      toolRegistry.registerTool(mcpTool);

      // Verify it is available as 'mcp_my-server_my_tool'
      const fullyQualifiedName = `mcp_${serverName}_${validToolName}`;
      const retrievedTool = toolRegistry.getTool(fullyQualifiedName);

      expect(retrievedTool).toBeDefined();
      expect(retrievedTool?.name).toBe(fullyQualifiedName);
    });

    it('should resolve qualified names in getFunctionDeclarationsFiltered', () => {
      const serverName = 'my-server';
      const toolName = 'my-tool';
      const mcpTool = createMCPTool(serverName, toolName, 'description');

      toolRegistry.registerTool(mcpTool);

      const fullyQualifiedName = `mcp_${serverName}_${toolName}`;
      const declarations = toolRegistry.getFunctionDeclarationsFiltered([
        fullyQualifiedName,
      ]);

      expect(declarations).toHaveLength(1);
      expect(declarations[0].name).toBe(fullyQualifiedName);
    });

    it('should retrieve a tool using its legacy alias', async () => {
      const legacyName = 'legacy_test_tool';
      const currentName = 'current_test_tool';

      const mockTool = new MockTool({
        name: currentName,
        description: 'Test Tool',
        messageBus: mockMessageBus,
      });

      toolRegistry.registerTool(mockTool);

      const retrievedTool = toolRegistry.getTool(legacyName);
      expect(retrievedTool).toBeDefined();
      expect(retrievedTool?.name).toBe(currentName);
    });
  });

  describe('getFunctionDeclarations', () => {
    it('should use fully qualified names for MCP tools in declarations', () => {
      const serverName = 'my-server';
      const toolName = 'my-tool';
      const mcpTool = createMCPTool(serverName, toolName, 'description');

      toolRegistry.registerTool(mcpTool);

      const declarations = toolRegistry.getFunctionDeclarations();
      expect(declarations).toHaveLength(1);
      expect(declarations[0].name).toBe(`mcp_${serverName}_${toolName}`);
    });

    it('should deduplicate MCP tools in declarations', () => {
      const serverName = 'my-server';
      const toolName = 'my-tool';
      const mcpTool = createMCPTool(serverName, toolName, 'description');

      toolRegistry.registerTool(mcpTool);
      toolRegistry.registerTool(mcpTool);

      const declarations = toolRegistry.getFunctionDeclarations();
      expect(declarations).toHaveLength(1);
      expect(declarations[0].name).toBe(`mcp_${serverName}_${toolName}`);
    });

    it('should limit tools to 128 and prioritize built-in tools and fair MCP distribution', () => {
      // Add 150 tools: 30 built-in, 120 MCP tools across 2 servers (60 on server1, 60 on server2)
      for (let i = 0; i < 30; i++) {
        const tool = new MockTool({
          name: `builtin_${i}`,
          description: `Built-in tool ${i}`,
        });
        toolRegistry.registerTool(tool);
      }

      for (let i = 0; i < 60; i++) {
        const tool = createMCPTool(
          'server1',
          `mcp1_${i}`,
          `MCP 1 tool ${i}`,
          createMockCallableTool([{ name: `mcp1_${i}`, description: '' }]),
        );
        toolRegistry.registerTool(tool);
      }

      for (let i = 0; i < 60; i++) {
        const tool = createMCPTool(
          'server2',
          `mcp2_${i}`,
          `MCP 2 tool ${i}`,
          createMockCallableTool([{ name: `mcp2_${i}`, description: '' }]),
        );
        toolRegistry.registerTool(tool);
      }

      const declarations = toolRegistry.getFunctionDeclarations();
      expect(declarations).toHaveLength(128);

      // Verify all 30 built-in tools are present
      for (let i = 0; i < 30; i++) {
        expect(declarations.some((d) => d.name === `builtin_${i}`)).toBe(true);
      }

      // 128 total - 30 built-in = 98 MCP slots. 98 / 2 = 49 per server.
      const s1Count = declarations.filter(
        (d) => d.name && d.name.includes('mcp1_'),
      ).length;
      const s2Count = declarations.filter(
        (d) => d.name && d.name.includes('mcp2_'),
      ).length;
      expect(s1Count).toBe(49);
      expect(s2Count).toBe(49);
    });

    it('should return all tools when total tools <= 128', () => {
      for (let i = 0; i < 50; i++) {
        toolRegistry.registerTool(
          new MockTool({
            name: `tool_${i}`,
            description: `Tool ${i}`,
          }),
        );
      }

      const declarations = toolRegistry.getFunctionDeclarations();
      expect(declarations).toHaveLength(50);
    });

    it('should prioritize DiscoveredTool (non-MCP) over MCP tools', () => {
      // 10 built-in, 30 DiscoveredTool, 120 MCP tools = 160 tools total
      for (let i = 0; i < 10; i++) {
        toolRegistry.registerTool(
          new MockTool({
            name: `builtin_${i}`,
            description: `Built-in tool ${i}`,
          }),
        );
      }
      for (let i = 0; i < 30; i++) {
        toolRegistry.registerTool(
          new DiscoveredTool(
            config,
            `disc_${i}`,
            DISCOVERED_TOOL_PREFIX + `disc_${i}`,
            `Discovered tool ${i}`,
            {},
            mockMessageBus,
          ),
        );
      }
      for (let i = 0; i < 120; i++) {
        toolRegistry.registerTool(
          createMCPTool(
            'server1',
            `mcp_${i}`,
            `MCP tool ${i}`,
            createMockCallableTool([{ name: `mcp_${i}`, description: '' }]),
          ),
        );
      }

      const declarations = toolRegistry.getFunctionDeclarations();
      expect(declarations).toHaveLength(128);

      // All 10 built-in present
      for (let i = 0; i < 10; i++) {
        expect(declarations.some((d) => d.name === `builtin_${i}`)).toBe(true);
      }
      // All 30 discovered present
      for (let i = 0; i < 30; i++) {
        expect(
          declarations.some(
            (d) => d.name === DISCOVERED_TOOL_PREFIX + `disc_${i}`,
          ),
        ).toBe(true);
      }
      // Remaining 88 slots for MCP tools
      const mcpCount = declarations.filter((d) =>
        d.name?.startsWith('mcp_server1_'),
      ).length;
      expect(mcpCount).toBe(88);
    });

    it('should handle uneven MCP server sizes fairly in round-robin allocation', () => {
      // 10 built-in, serverSmall with 5 tools, serverLarge with 150 tools
      for (let i = 0; i < 10; i++) {
        toolRegistry.registerTool(
          new MockTool({
            name: `builtin_${i}`,
            description: `Built-in tool ${i}`,
          }),
        );
      }
      for (let i = 0; i < 5; i++) {
        toolRegistry.registerTool(
          createMCPTool(
            'serverSmall',
            `small_${i}`,
            `Small tool ${i}`,
            createMockCallableTool([{ name: `small_${i}`, description: '' }]),
          ),
        );
      }
      for (let i = 0; i < 150; i++) {
        toolRegistry.registerTool(
          createMCPTool(
            'serverLarge',
            `large_${i}`,
            `Large tool ${i}`,
            createMockCallableTool([{ name: `large_${i}`, description: '' }]),
          ),
        );
      }

      const declarations = toolRegistry.getFunctionDeclarations();
      expect(declarations).toHaveLength(128);

      // All 5 from serverSmall are included
      const smallCount = declarations.filter((d) =>
        d.name?.startsWith('mcp_serverSmall_'),
      ).length;
      expect(smallCount).toBe(5);

      // Remaining 128 - 10 (builtin) - 5 (small) = 113 from serverLarge
      const largeCount = declarations.filter((d) =>
        d.name?.startsWith('mcp_serverLarge_'),
      ).length;
      expect(largeCount).toBe(113);
    });

    it('should cap at limit and include 0 MCP tools when builtIn and discovered exceed limit', () => {
      // 70 built-in + 70 discovered = 140 tools (exceeds 128), plus 20 MCP tools
      for (let i = 0; i < 70; i++) {
        toolRegistry.registerTool(
          new MockTool({
            name: `builtin_${i}`,
            description: `Built-in tool ${i}`,
          }),
        );
      }
      for (let i = 0; i < 70; i++) {
        toolRegistry.registerTool(
          new DiscoveredTool(
            config,
            `disc_${i}`,
            DISCOVERED_TOOL_PREFIX + `disc_${i}`,
            `Discovered tool ${i}`,
            {},
            mockMessageBus,
          ),
        );
      }
      for (let i = 0; i < 20; i++) {
        toolRegistry.registerTool(
          createMCPTool(
            'server1',
            `mcp_${i}`,
            `MCP tool ${i}`,
            createMockCallableTool([{ name: `mcp_${i}`, description: '' }]),
          ),
        );
      }

      const declarations = toolRegistry.getFunctionDeclarations();
      expect(declarations).toHaveLength(128);

      const mcpCount = declarations.filter((d) =>
        d.name?.startsWith('mcp_'),
      ).length;
      expect(mcpCount).toBe(0);
    });

    it('should distribute slots across MCP servers in deterministic alphabetical order', () => {
      // 127 built-in, serverZ with 10 tools, serverA with 10 tools
      // Only 1 slot remains: serverA must get it because of alphabetical sorting
      for (let i = 0; i < 127; i++) {
        toolRegistry.registerTool(
          new MockTool({
            name: `builtin_${i}`,
            description: `Built-in tool ${i}`,
          }),
        );
      }
      for (let i = 0; i < 10; i++) {
        toolRegistry.registerTool(
          createMCPTool(
            'serverZ',
            `z_${i}`,
            `Z tool ${i}`,
            createMockCallableTool([{ name: `z_${i}`, description: '' }]),
          ),
        );
      }
      for (let i = 0; i < 10; i++) {
        toolRegistry.registerTool(
          createMCPTool(
            'serverA',
            `a_${i}`,
            `A tool ${i}`,
            createMockCallableTool([{ name: `a_${i}`, description: '' }]),
          ),
        );
      }

      const declarations = toolRegistry.getFunctionDeclarations();
      expect(declarations).toHaveLength(128);

      const aCount = declarations.filter((d) =>
        d.name?.startsWith('mcp_serverA_'),
      ).length;
      const zCount = declarations.filter((d) =>
        d.name?.startsWith('mcp_serverZ_'),
      ).length;
      expect(aCount).toBe(1);
      expect(zCount).toBe(0);
    });

    it('should apply tool limiting in getFunctionDeclarationsFiltered', () => {
      const toolNames: string[] = [];
      for (let i = 0; i < 150; i++) {
        const name = `tool_${i}`;
        toolNames.push(name);
        toolRegistry.registerTool(
          new MockTool({
            name,
            description: `Tool ${i}`,
          }),
        );
      }

      const declarations =
        toolRegistry.getFunctionDeclarationsFiltered(toolNames);
      expect(declarations).toHaveLength(128);
    });

    it('should allow up to 512 declarations for gemini-3 models', () => {
      for (let i = 0; i < 200; i++) {
        toolRegistry.registerTool(
          new MockTool({
            name: `tool_${i}`,
            description: `Tool ${i}`,
          }),
        );
      }

      const declarations = toolRegistry.getFunctionDeclarations(
        'gemini-3-pro-preview',
      );
      expect(declarations).toHaveLength(200);
    });

    it('should respect GEMINI_MAX_FUNCTION_DECLARATIONS environment variable', () => {
      vi.stubEnv('GEMINI_MAX_FUNCTION_DECLARATIONS', '50');
      for (let i = 0; i < 80; i++) {
        toolRegistry.registerTool(
          new MockTool({
            name: `tool_${i}`,
            description: `Tool ${i}`,
          }),
        );
      }

      const declarations = toolRegistry.getFunctionDeclarations();
      expect(declarations).toHaveLength(50);
    });

    it('should emit a deduplicated warning via coreEvents when tools exceed limit', () => {
      resetToolLimitWarningDeduplicationForTesting();
      const emitFeedbackSpy = vi.spyOn(coreEvents, 'emitFeedback');

      for (let i = 0; i < 130; i++) {
        toolRegistry.registerTool(
          new MockTool({
            name: `tool_${i}`,
            description: `Tool ${i}`,
          }),
        );
      }

      toolRegistry.getFunctionDeclarations();
      expect(emitFeedbackSpy).toHaveBeenCalledTimes(1);
      expect(emitFeedbackSpy).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('More than 128 tools available (130)'),
      );

      // Second call should not emit again
      toolRegistry.getFunctionDeclarations();
      expect(emitFeedbackSpy).toHaveBeenCalledTimes(1);
      emitFeedbackSpy.mockRestore();
    });
  });

  describe('plan mode', () => {
    it('should only return policy-allowed tools in plan mode', () => {
      // Register several tools
      const globTool = new MockTool({ name: 'glob', displayName: 'Glob' });
      const readFileTool = new MockTool({
        name: 'read_file',
        displayName: 'ReadFile',
      });
      const shellTool = new MockTool({ name: 'shell', displayName: 'Shell' });
      const writeTool = new MockTool({
        name: 'write_file',
        displayName: 'WriteFile',
      });

      toolRegistry.registerTool(globTool);
      toolRegistry.registerTool(readFileTool);
      toolRegistry.registerTool(shellTool);
      toolRegistry.registerTool(writeTool);

      // Mock config in PLAN mode: exclude shell and write_file
      mockConfigGetExcludedTools.mockReturnValue(
        new Set(['shell', 'write_file']),
      );

      const allTools = toolRegistry.getAllTools();
      const toolNames = allTools.map((t) => t.name);

      expect(toolNames).toContain('glob');
      expect(toolNames).toContain('read_file');
      expect(toolNames).not.toContain('shell');
      expect(toolNames).not.toContain('write_file');
    });

    it('should include read-only MCP tools when allowed by policy in plan mode', () => {
      const readOnlyMcp = createMCPTool(
        'test-server',
        'read-only-tool',
        'A read-only MCP tool',
      );
      // Set readOnlyHint to true via toolAnnotations
      Object.defineProperty(readOnlyMcp, 'isReadOnly', { value: true });

      toolRegistry.registerTool(readOnlyMcp);

      // Policy allows this tool (not in excluded set)
      mockConfigGetExcludedTools.mockReturnValue(new Set());

      const allTools = toolRegistry.getAllTools();
      const toolNames = allTools.map((t) => t.name);
      expect(toolNames).toContain('mcp_test-server_read-only-tool');
    });

    it('should exclude non-read-only MCP tools when denied by policy in plan mode', () => {
      const writeMcp = createMCPTool(
        'test-server',
        'write-mcp-tool',
        'A write MCP tool',
      );

      toolRegistry.registerTool(writeMcp);

      // Policy excludes this tool
      mockConfigGetExcludedTools.mockReturnValue(new Set(['write-mcp-tool']));

      const allTools = toolRegistry.getAllTools();
      const toolNames = allTools.map((t) => t.name);
      expect(toolNames).not.toContain('mcp_test-server_write-mcp-tool');
    });

    it('should exclude topic tool when narration is disabled in config', () => {
      const topicTool = new MockTool({
        name: UPDATE_TOPIC_TOOL_NAME,
        displayName: 'Topic Tool',
      });
      toolRegistry.registerTool(topicTool);

      vi.spyOn(config, 'isTopicUpdateNarrationEnabled').mockReturnValue(false);
      mockConfigGetExcludedTools.mockReturnValue(new Set());

      expect(toolRegistry.getAllToolNames()).not.toContain(
        UPDATE_TOPIC_TOOL_NAME,
      );
      expect(toolRegistry.getTool(UPDATE_TOPIC_TOOL_NAME)).toBeUndefined();
    });

    it('should NOT exclude topic tool when narration is enabled in config', () => {
      const topicTool = new MockTool({
        name: UPDATE_TOPIC_TOOL_NAME,
        displayName: 'Topic Tool',
      });
      toolRegistry.registerTool(topicTool);

      vi.spyOn(config, 'isTopicUpdateNarrationEnabled').mockReturnValue(true);
      mockConfigGetExcludedTools.mockReturnValue(new Set());

      expect(toolRegistry.getAllToolNames()).toContain(UPDATE_TOPIC_TOOL_NAME);
      expect(toolRegistry.getTool(UPDATE_TOPIC_TOOL_NAME)).toBe(topicTool);
    });

    it('should show enter_plan_mode only when NOT in plan mode', () => {
      const enterTool = new MockTool({ name: ENTER_PLAN_MODE_TOOL_NAME });
      toolRegistry.registerTool(enterTool);

      // Not in plan mode
      vi.spyOn(config, 'getApprovalMode').mockReturnValue(ApprovalMode.DEFAULT);
      expect(toolRegistry.getAllToolNames()).toContain(
        ENTER_PLAN_MODE_TOOL_NAME,
      );

      // In plan mode
      vi.spyOn(config, 'getApprovalMode').mockReturnValue(ApprovalMode.PLAN);
      expect(toolRegistry.getAllToolNames()).not.toContain(
        ENTER_PLAN_MODE_TOOL_NAME,
      );
    });

    it('should show exit_plan_mode only when in plan mode', () => {
      const exitTool = new MockTool({ name: EXIT_PLAN_MODE_TOOL_NAME });
      toolRegistry.registerTool(exitTool);

      // Not in plan mode
      vi.spyOn(config, 'getApprovalMode').mockReturnValue(ApprovalMode.DEFAULT);
      expect(toolRegistry.getAllToolNames()).not.toContain(
        EXIT_PLAN_MODE_TOOL_NAME,
      );

      // In plan mode
      vi.spyOn(config, 'getApprovalMode').mockReturnValue(ApprovalMode.PLAN);
      expect(toolRegistry.getAllToolNames()).toContain(
        EXIT_PLAN_MODE_TOOL_NAME,
      );
    });
  });

  describe('DiscoveredToolInvocation', () => {
    it('should return clean function signature from getDescription and segregate explanation', () => {
      const tool = new DiscoveredTool(
        config,
        'test-tool',
        DISCOVERED_TOOL_PREFIX + 'test-tool',
        'A test tool',
        {},
        mockMessageBus,
      );
      const params = {
        param: 'testValue',
        description: 'Explanatory reasoning text',
      };
      const invocation = tool.build(params);
      expect(invocation.getDescription()).toBe('test-tool(param: testValue)');
      expect(invocation.getDisplayTitle?.()).toBe(
        'test-tool(param: testValue)',
      );
      expect(invocation.getExplanation?.()).toBe('Explanatory reasoning text');
    });
  });
});

/**
 * Used for tests that exclude by class name.
 */
class ExcludedMockTool extends MockTool {
  constructor(options: ConstructorParameters<typeof MockTool>[0]) {
    super(options);
  }
}
