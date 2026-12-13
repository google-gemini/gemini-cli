/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ToolExecutor } from './tool-executor.js';
import {
  type Config,
  type ToolResult,
  type AnyToolInvocation,
  ToolErrorType,
} from '../index.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { CoreToolCallStatus, type ScheduledToolCall } from './types.js';
import { SHELL_TOOL_NAME } from '../tools/tool-names.js';
import { Kind } from '../tools/tools.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import type { CallableTool, Part } from '@google/genai';
import * as fileUtils from '../utils/fileUtils.js';
import * as coreToolHookTriggers from '../core/coreToolHookTriggers.js';
import { ShellToolInvocation } from '../tools/shell.js';
import { createMockMessageBus } from '../test-utils/mock-message-bus.js';
import { MAX_STORED_TOOL_OUTPUT_BYTES } from '../utils/constants.js';
import type { HookSystem } from '../hooks/hookSystem.js';
import {
  GeminiCliOperation,
  GEN_AI_TOOL_CALL_ID,
  GEN_AI_TOOL_DESCRIPTION,
  GEN_AI_TOOL_NAME,
} from '../telemetry/constants.js';

// Mock file utils
vi.mock('../utils/fileUtils.js', () => ({
  saveTruncatedToolOutput: vi.fn(),
  formatTruncatedToolOutput: vi.fn(),
}));

// Mock executeToolWithHooks
vi.mock('../core/coreToolHookTriggers.js', () => ({
  executeToolWithHooks: vi.fn(),
}));
// Mock runInDevTraceSpan
const runInDevTraceSpan = vi.hoisted(() =>
  vi.fn(async (opts, fn) => {
    const metadata = { attributes: opts.attributes || {} };
    return fn({
      metadata,
    });
  }),
);

vi.mock('../index.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runInDevTraceSpan,
  };
});

describe('ToolExecutor', () => {
  let config: Config;
  let executor: ToolExecutor;

  beforeEach(() => {
    // Use the standard fake config factory
    config = makeFakeConfig();
    executor = new ToolExecutor(config);

    // Reset mocks
    vi.resetAllMocks();

    // Default mock implementation
    vi.mocked(fileUtils.saveTruncatedToolOutput).mockResolvedValue({
      outputFile: '/tmp/truncated_output.txt',
    });
    vi.mocked(fileUtils.formatTruncatedToolOutput).mockReturnValue(
      'TruncatedContent...',
    );
    vi.spyOn(config, 'isContextManagementEnabled').mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should execute a tool successfully', async () => {
    const mockTool = new MockTool({
      name: 'testTool',
      description: 'Mock description',
      execute: async () => ({
        llmContent: 'Tool output',
        returnDisplay: 'Tool output',
      }),
    });
    const invocation = mockTool.build({});

    // Mock executeToolWithHooks to return success
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
      llmContent: 'Tool output',
      returnDisplay: 'Tool output',
    } as ToolResult);

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-1',
        name: 'testTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-1',
      },
      tool: mockTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    const onUpdateToolCall = vi.fn();
    const result = await executor.execute({
      call: scheduledCall,
      signal: new AbortController().signal,
      onUpdateToolCall,
    });

    expect(result.status).toBe(CoreToolCallStatus.Success);
    if (result.status === CoreToolCallStatus.Success) {
      const response = result.response.responseParts[0]?.functionResponse
        ?.response as Record<string, unknown>;
      expect(response).toEqual({ output: 'Tool output' });
    }

    expect(runInDevTraceSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: GeminiCliOperation.ToolCall,
        attributes: expect.objectContaining({
          [GEN_AI_TOOL_NAME]: 'testTool',
          [GEN_AI_TOOL_CALL_ID]: 'call-1',
          [GEN_AI_TOOL_DESCRIPTION]: 'Mock description',
        }),
      }),
      expect.any(Function),
    );

    const spanArgs = vi.mocked(runInDevTraceSpan).mock.calls[0];
    const fn = spanArgs[1];
    const metadata = { attributes: {} };
    await fn({ metadata });
    expect(metadata).toMatchObject({
      input: scheduledCall.request,
      output: {
        ...result,
        durationMs: expect.any(Number),
        endTime: expect.any(Number),
      },
    });
  });

  it('should handle execution errors', async () => {
    const mockTool = new MockTool({
      name: 'failTool',
      description: 'Mock description',
    });
    const invocation = mockTool.build({});

    // Mock executeToolWithHooks to throw
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockRejectedValue(
      new Error('Tool Failed'),
    );

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-2',
        name: 'failTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-2',
      },
      tool: mockTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    const result = await executor.execute({
      call: scheduledCall,
      signal: new AbortController().signal,
      onUpdateToolCall: vi.fn(),
    });

    expect(result.status).toBe(CoreToolCallStatus.Error);
    if (result.status === CoreToolCallStatus.Error) {
      expect(result.response.error?.message).toBe('Tool Failed');
    }

    expect(runInDevTraceSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: GeminiCliOperation.ToolCall,
        attributes: expect.objectContaining({
          [GEN_AI_TOOL_NAME]: 'failTool',
          [GEN_AI_TOOL_CALL_ID]: 'call-2',
          [GEN_AI_TOOL_DESCRIPTION]: 'Mock description',
        }),
      }),
      expect.any(Function),
    );

    const spanArgs = vi.mocked(runInDevTraceSpan).mock.calls[0];
    const fn = spanArgs[1];
    const metadata = { attributes: {} };
    await fn({ metadata });
    expect(metadata).toMatchObject({
      error: new Error('Tool Failed'),
    });
  });

  it('should return cancelled result when executeToolWithHooks rejects with AbortError', async () => {
    const mockTool = new MockTool({
      name: 'webSearchTool',
      description: 'Mock web search',
    });
    const invocation = mockTool.build({});

    const abortErr = new Error('The user aborted a request.');
    abortErr.name = 'AbortError';
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockRejectedValue(
      abortErr,
    );

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-abort',
        name: 'webSearchTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-abort',
      },
      tool: mockTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    const result = await executor.execute({
      call: scheduledCall,
      signal: new AbortController().signal,
      onUpdateToolCall: vi.fn(),
    });

    expect(result.status).toBe(CoreToolCallStatus.Cancelled);
    if (result.status === CoreToolCallStatus.Cancelled) {
      const response = result.response.responseParts[0]?.functionResponse
        ?.response as Record<string, unknown>;
      expect(response['error']).toContain('Operation cancelled.');
    }
  });

  it('should return cancelled result when executeToolWithHooks rejects with "Operation cancelled by user" message', async () => {
    const mockTool = new MockTool({
      name: 'someTool',
      description: 'Mock',
    });
    const invocation = mockTool.build({});

    const cancelErr = new Error('Operation cancelled by user');
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockRejectedValue(
      cancelErr,
    );

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-cancel-msg',
        name: 'someTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-cancel-msg',
      },
      tool: mockTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    const result = await executor.execute({
      call: scheduledCall,
      signal: new AbortController().signal,
      onUpdateToolCall: vi.fn(),
    });

    expect(result.status).toBe(CoreToolCallStatus.Cancelled);
    if (result.status === CoreToolCallStatus.Cancelled) {
      const response = result.response.responseParts[0]?.functionResponse
        ?.response as Record<string, unknown>;
      expect(response['error']).toContain('User cancelled tool execution.');
    }
  });

  it('should return cancelled result when signal is aborted', async () => {
    const mockTool = new MockTool({
      name: 'slowTool',
    });
    const invocation = mockTool.build({});

    // Mock executeToolWithHooks to simulate slow execution or cancellation check
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
      async () => {
        await new Promise((r) => setTimeout(r, 100));
        return { llmContent: 'Done', returnDisplay: 'Done' };
      },
    );

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-3',
        name: 'slowTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-3',
      },
      tool: mockTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    const controller = new AbortController();
    const promise = executor.execute({
      call: scheduledCall,
      signal: controller.signal,
      onUpdateToolCall: vi.fn(),
    });

    controller.abort();
    const result = await promise;

    expect(result.status).toBe(CoreToolCallStatus.Cancelled);
  });

  it('should return cancelled result and use originalRequestName when signal is aborted', async () => {
    const mockTool = new MockTool({
      name: 'slowTool',
    });
    const invocation = mockTool.build({});

    // Mock executeToolWithHooks to simulate slow execution
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
      async () => {
        await new Promise((r) => setTimeout(r, 100));
        return { llmContent: 'Done', returnDisplay: 'Done' };
      },
    );

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-4',
        name: 'actualToolName',
        originalRequestName: 'originalToolName',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-4',
      },
      tool: mockTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    const controller = new AbortController();
    const promise = executor.execute({
      call: scheduledCall,
      signal: controller.signal,
      onUpdateToolCall: vi.fn(),
    });

    controller.abort();
    const result = await promise;

    expect(result.status).toBe(CoreToolCallStatus.Cancelled);
    if (result.status === CoreToolCallStatus.Cancelled) {
      expect(result.response.responseParts[0]?.functionResponse?.name).toBe(
        'originalToolName',
      );
    }
  });

  it('should truncate large shell output', async () => {
    // 1. Setup Config for Truncation
    vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(10);
    vi.spyOn(config.storage, 'getProjectTempDir').mockReturnValue('/tmp');

    const mockTool = new MockTool({ name: SHELL_TOOL_NAME });
    const invocation = mockTool.build({});
    const longOutput = 'This is a very long output that should be truncated.';

    // 2. Mock execution returning long content
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
      llmContent: longOutput,
      returnDisplay: longOutput,
    });

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-trunc',
        name: SHELL_TOOL_NAME,
        args: { command: 'echo long' },
        isClientInitiated: false,
        prompt_id: 'prompt-trunc',
      },
      tool: mockTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    // 3. Execute
    const result = await executor.execute({
      call: scheduledCall,
      signal: new AbortController().signal,
      onUpdateToolCall: vi.fn(),
    });

    // 4. Verify Truncation Logic
    expect(fileUtils.saveTruncatedToolOutput).toHaveBeenCalledWith(
      longOutput,
      SHELL_TOOL_NAME,
      'call-trunc',
      expect.any(String), // temp dir
      'test-session-id', // session id from makeFakeConfig
    );

    expect(fileUtils.formatTruncatedToolOutput).toHaveBeenCalledWith(
      longOutput,
      '/tmp/truncated_output.txt',
      10, // threshold (maxChars)
    );

    expect(result.status).toBe(CoreToolCallStatus.Success);
    if (result.status === CoreToolCallStatus.Success) {
      const response = result.response.responseParts[0]?.functionResponse
        ?.response as Record<string, unknown>;
      // The content should be the *truncated* version returned by the mock formatTruncatedToolOutput
      expect(response).toEqual({ output: 'TruncatedContent...' });
      expect(result.response.outputFile).toBe('/tmp/truncated_output.txt');
    }
  });

  it('should truncate large MCP tool output with single text Part', async () => {
    // 1. Setup Config for Truncation
    vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(10);
    vi.spyOn(config.storage, 'getProjectTempDir').mockReturnValue('/tmp');

    const mcpToolName = 'get_big_text';
    const messageBus = createMockMessageBus();
    const mcpTool = new DiscoveredMCPTool(
      {} as CallableTool,
      'my-server',
      'get_big_text',
      'A test MCP tool',
      {},
      messageBus,
    );
    const invocation = mcpTool.build({});
    const longText = 'This is a very long MCP output that should be truncated.';

    // 2. Mock execution returning Part[] with single text Part
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
      llmContent: [{ text: longText }],
      returnDisplay: longText,
    });

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-mcp-trunc',
        name: mcpToolName,
        args: { query: 'test' },
        isClientInitiated: false,
        prompt_id: 'prompt-mcp-trunc',
      },
      tool: mcpTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    // 3. Execute
    const result = await executor.execute({
      call: scheduledCall,
      signal: new AbortController().signal,
      onUpdateToolCall: vi.fn(),
    });

    // 4. Verify Truncation Logic
    expect(fileUtils.saveTruncatedToolOutput).toHaveBeenCalledWith(
      longText,
      mcpToolName,
      'call-mcp-trunc',
      expect.any(String),
      'test-session-id',
    );

    expect(fileUtils.formatTruncatedToolOutput).toHaveBeenCalledWith(
      longText,
      '/tmp/truncated_output.txt',
      10,
    );

    expect(result.status).toBe(CoreToolCallStatus.Success);
    if (result.status === CoreToolCallStatus.Success) {
      expect(result.response.outputFile).toBe('/tmp/truncated_output.txt');
    }
  });

  it('should not truncate MCP tool output with multiple Parts', async () => {
    vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(10);

    const messageBus = createMockMessageBus();
    const mcpTool = new DiscoveredMCPTool(
      {} as CallableTool,
      'my-server',
      'get_big_text',
      'A test MCP tool',
      {},
      messageBus,
    );
    const invocation = mcpTool.build({});
    const longText = 'This is long text that exceeds the threshold.';

    // Part[] with multiple parts — should NOT be truncated
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
      llmContent: [{ text: longText }, { text: 'second part' }],
      returnDisplay: longText,
    });

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-mcp-multi',
        name: 'get_big_text',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-mcp-multi',
      },
      tool: mcpTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    const result = await executor.execute({
      call: scheduledCall,
      signal: new AbortController().signal,
      onUpdateToolCall: vi.fn(),
    });

    // Should NOT have been truncated
    expect(fileUtils.saveTruncatedToolOutput).not.toHaveBeenCalled();
    expect(fileUtils.formatTruncatedToolOutput).not.toHaveBeenCalled();
    expect(result.status).toBe(CoreToolCallStatus.Success);
  });

  it('should not truncate MCP tool output when text is below threshold', async () => {
    vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(10000);

    const messageBus = createMockMessageBus();
    const mcpTool = new DiscoveredMCPTool(
      {} as CallableTool,
      'my-server',
      'get_big_text',
      'A test MCP tool',
      {},
      messageBus,
    );
    const invocation = mcpTool.build({});

    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
      llmContent: [{ text: 'short' }],
      returnDisplay: 'short',
    });

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-mcp-short',
        name: 'get_big_text',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-mcp-short',
      },
      tool: mcpTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    const result = await executor.execute({
      call: scheduledCall,
      signal: new AbortController().signal,
      onUpdateToolCall: vi.fn(),
    });

    expect(fileUtils.saveTruncatedToolOutput).not.toHaveBeenCalled();
    expect(result.status).toBe(CoreToolCallStatus.Success);
  });

  it('should report execution ID updates for backgroundable tools', async () => {
    // 1. Setup ShellToolInvocation
    const messageBus = createMockMessageBus();
    const shellInvocation = new ShellToolInvocation(
      config,
      { command: 'sleep 10' },
      messageBus,
    );
    // We need a dummy tool that matches the invocation just for structure
    const mockTool = new MockTool({ name: SHELL_TOOL_NAME });

    // 2. Mock executeToolWithHooks to trigger the execution ID callback
    const testPid = 12345;
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
      async (
        _inv,
        _name,
        _sig,
        _tool,
        _liveCb,
        options,
        _config,
        _originalRequestName,
      ) => {
        // Simulate the tool reporting an execution ID
        if (options?.setExecutionIdCallback) {
          options.setExecutionIdCallback(testPid);
        }
        return { llmContent: 'done', returnDisplay: 'done' };
      },
    );

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-pid',
        name: SHELL_TOOL_NAME,
        args: { command: 'sleep 10' },
        isClientInitiated: false,
        prompt_id: 'prompt-pid',
      },
      tool: mockTool,
      invocation: shellInvocation,
      startTime: Date.now(),
    };

    const onUpdateToolCall = vi.fn();

    // 3. Execute
    await executor.execute({
      call: scheduledCall,
      signal: new AbortController().signal,
      onUpdateToolCall,
    });

    // 4. Verify execution ID was reported
    expect(onUpdateToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CoreToolCallStatus.Executing,
        pid: testPid,
      }),
    );
  });

  it('should report execution ID updates for non-shell backgroundable tools', async () => {
    const mockTool = new MockTool({
      name: 'remote_agent_call',
      description: 'Remote agent call',
    });
    const invocation = mockTool.build({});

    const testExecutionId = 67890;
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
      async (_inv, _name, _sig, _tool, _liveCb, options) => {
        options?.setExecutionIdCallback?.(testExecutionId);
        return { llmContent: 'done', returnDisplay: 'done' };
      },
    );

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-remote-pid',
        name: 'remote_agent_call',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-remote-pid',
      },
      tool: mockTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    const onUpdateToolCall = vi.fn();

    await executor.execute({
      call: scheduledCall,
      signal: new AbortController().signal,
      onUpdateToolCall,
    });

    expect(onUpdateToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        status: CoreToolCallStatus.Executing,
        pid: testExecutionId,
      }),
    );
  });

  it('should return cancelled result with partial output when signal is aborted', async () => {
    const mockTool = new MockTool({
      name: 'slowTool',
    });
    const invocation = mockTool.build({});

    const partialOutput = 'Some partial output before cancellation';
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
      async () => ({
        llmContent: partialOutput,
        returnDisplay: `[Cancelled] ${partialOutput}`,
      }),
    );

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-cancel-partial',
        name: 'slowTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-cancel',
      },
      tool: mockTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    const controller = new AbortController();
    controller.abort();

    const result = await executor.execute({
      call: scheduledCall,
      signal: controller.signal,
      onUpdateToolCall: vi.fn(),
    });

    expect(result.status).toBe(CoreToolCallStatus.Cancelled);
    if (result.status === CoreToolCallStatus.Cancelled) {
      const response = result.response.responseParts[0]?.functionResponse
        ?.response as Record<string, unknown>;
      expect(response).toEqual({
        error: '[Operation Cancelled] User cancelled tool execution.',
        output: partialOutput,
      });
      expect(result.response.resultDisplay).toBe(
        `[Cancelled] ${partialOutput}`,
      );
    }
  });

  it('should truncate large shell output even on cancellation', async () => {
    // 1. Setup Config for Truncation
    vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(10);
    vi.spyOn(config.storage, 'getProjectTempDir').mockReturnValue('/tmp');

    const mockTool = new MockTool({ name: SHELL_TOOL_NAME });
    const invocation = mockTool.build({});
    const longOutput = 'This is a very long output that should be truncated.';

    // 2. Mock execution returning long content
    vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
      llmContent: longOutput,
      returnDisplay: longOutput,
    });

    const scheduledCall: ScheduledToolCall = {
      status: CoreToolCallStatus.Scheduled,
      request: {
        callId: 'call-trunc-cancel',
        name: SHELL_TOOL_NAME,
        args: { command: 'echo long' },
        isClientInitiated: false,
        prompt_id: 'prompt-trunc-cancel',
      },
      tool: mockTool,
      invocation: invocation as unknown as AnyToolInvocation,
      startTime: Date.now(),
    };

    // 3. Abort immediately
    const controller = new AbortController();
    controller.abort();

    // 4. Execute
    const result = await executor.execute({
      call: scheduledCall,
      signal: controller.signal,
      onUpdateToolCall: vi.fn(),
    });

    // 5. Verify Truncation Logic was applied in cancelled path
    expect(fileUtils.saveTruncatedToolOutput).toHaveBeenCalledWith(
      longOutput,
      SHELL_TOOL_NAME,
      'call-trunc-cancel',
      expect.any(String),
      'test-session-id',
    );

    expect(result.status).toBe(CoreToolCallStatus.Cancelled);
    if (result.status === CoreToolCallStatus.Cancelled) {
      const response = result.response.responseParts[0]?.functionResponse
        ?.response as Record<string, unknown>;
      expect(response['output']).toBe('TruncatedContent...');
      expect(result.response.outputFile).toBe('/tmp/truncated_output.txt');
    }
  });

  describe('Tool Output Bounding and Truncation', () => {
    it('should truncate a single Part object when text exceeds MAX_STORED_TOOL_OUTPUT_BYTES', async () => {
      const mockTool = new MockTool({
        name: 'partTool',
        description: 'Returns single Part',
      });
      const invocation = mockTool.build({});
      const largeText = 'A'.repeat(80 * 1024); // 80 KB
      const singlePart: Part = { text: largeText };

      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: singlePart,
        returnDisplay: 'Large part output',
      } as ToolResult);

      const scheduledCall: ScheduledToolCall = {
        status: CoreToolCallStatus.Scheduled,
        request: {
          callId: 'call-part-single',
          name: 'partTool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-part-single',
        },
        tool: mockTool,
        invocation: invocation as unknown as AnyToolInvocation,
        startTime: Date.now(),
      };

      const result = await executor.execute({
        call: scheduledCall,
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Success);
      if (result.status === CoreToolCallStatus.Success) {
        const response = result.response.responseParts[0]?.functionResponse
          ?.response as Record<string, unknown>;
        expect(response).toBeDefined();
        const output = response['output'] as string;
        expect(output).toContain('[Tool output truncated to conserve memory');
        expect(output).toContain('/tmp/truncated_output.txt');
        expect(fileUtils.saveTruncatedToolOutput).toHaveBeenCalledWith(
          largeText,
          'partTool',
          'call-part-single',
          expect.any(String),
          expect.any(String),
        );
        expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(
          MAX_STORED_TOOL_OUTPUT_BYTES,
        );
      }
    });

    it('should truncate an array of Part objects exceeding MAX_STORED_TOOL_OUTPUT_BYTES', async () => {
      const mockTool = new MockTool({
        name: 'multiPartTool',
        description: 'Returns array of Parts',
      });
      const invocation = mockTool.build({});
      const normalText = 'Normal part content';
      const largeText = 'B'.repeat(70 * 1024); // 70 KB
      const parts: Part[] = [
        { text: normalText },
        { text: largeText },
        { inlineData: { mimeType: 'image/png', data: 'fake_base64_data' } },
      ];

      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: parts,
        returnDisplay: 'Multi-part output',
      } as ToolResult);

      const scheduledCall: ScheduledToolCall = {
        status: CoreToolCallStatus.Scheduled,
        request: {
          callId: 'call-part-array',
          name: 'multiPartTool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-part-array',
        },
        tool: mockTool,
        invocation: invocation as unknown as AnyToolInvocation,
        startTime: Date.now(),
      };

      const result = await executor.execute({
        call: scheduledCall,
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Success);
      if (result.status === CoreToolCallStatus.Success) {
        const response = result.response.responseParts[0]?.functionResponse
          ?.response as Record<string, unknown>;
        expect(response).toBeDefined();
        const output = response['output'] as string;
        expect(output).toContain(normalText);
        expect(output).toContain('[Tool output truncated to conserve memory');
        expect(output).toContain('/tmp/truncated_output.txt');
        expect(fileUtils.saveTruncatedToolOutput).toHaveBeenCalledWith(
          `${normalText}\n${largeText}`,
          'multiPartTool',
          'call-part-array',
          expect.any(String),
          expect.any(String),
        );
        // Verify inlineData part was preserved in responseParts
        expect(
          result.response.responseParts.some((p) => p.inlineData !== undefined),
        ).toBe(true);
      }
    });

    it('should truncate strings containing multi-byte graphemes without splitting or corrupting characters', async () => {
      const mockTool = new MockTool({
        name: 'graphemeTool',
        description: 'Returns multi-byte graphemes',
      });
      const invocation = mockTool.build({});

      // 👩‍👩‍👦‍👦 (family emoji) consists of 7 Unicode code points with ZWJ sequences (25 UTF-8 bytes).
      // 'caffè' contains accented character è (2 UTF-8 bytes).
      const emoji = '👩‍👩‍👦‍👦';
      const accented = 'caffè';
      const repeatedGraphemes = `${emoji} ${accented} `.repeat(3000); // ~96 KB

      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: repeatedGraphemes,
        returnDisplay: 'Grapheme output',
      } as ToolResult);

      const scheduledCall: ScheduledToolCall = {
        status: CoreToolCallStatus.Scheduled,
        request: {
          callId: 'call-graphemes',
          name: 'graphemeTool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-graphemes',
        },
        tool: mockTool,
        invocation: invocation as unknown as AnyToolInvocation,
        startTime: Date.now(),
      };

      const result = await executor.execute({
        call: scheduledCall,
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Success);
      if (result.status === CoreToolCallStatus.Success) {
        const response = result.response.responseParts[0]?.functionResponse
          ?.response as Record<string, unknown>;
        expect(response).toBeDefined();
        const output = response['output'] as string;

        expect(output).toContain('[Tool output truncated to conserve memory');
        expect(output).toContain('/tmp/truncated_output.txt');
        expect(fileUtils.saveTruncatedToolOutput).toHaveBeenCalledWith(
          repeatedGraphemes,
          'graphemeTool',
          'call-graphemes',
          expect.any(String),
          expect.any(String),
        );
        expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(
          MAX_STORED_TOOL_OUTPUT_BYTES,
        );

        // Verify that UTF-8 integrity is preserved (no malformed characters or replacement characters)
        expect(output.includes('\uFFFD')).toBe(false);
        // Valid round-trip UTF-8 encoding
        expect(Buffer.from(output, 'utf8').toString('utf8')).toBe(output);
      }
    });
  });

  describe('Tool Call Timeout', () => {
    const makeScheduledCall = (
      callId: string,
      kind: Kind = Kind.Other,
    ): ScheduledToolCall => {
      const mockTool = new MockTool({
        name: 'slowTool',
        description: 'Mock description',
        kind,
      });
      const invocation = mockTool.build({});
      return {
        status: CoreToolCallStatus.Scheduled,
        request: {
          callId,
          name: 'slowTool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-timeout',
        },
        tool: mockTool,
        invocation: invocation as unknown as AnyToolInvocation,
        startTime: Date.now(),
      };
    };

    // A tool implementation that only settles once its AbortSignal fires.
    const mockAbortAwareExecution = () =>
      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
        (
          _invocation: unknown,
          _toolName: unknown,
          signal: AbortSignal,
        ): Promise<ToolResult> =>
          new Promise<ToolResult>((_resolve, reject) => {
            const onAbort = () =>
              reject(
                new DOMException('The operation was aborted.', 'AbortError'),
              );
            if (signal.aborted) {
              onAbort();
            } else {
              signal.addEventListener('abort', onAbort, { once: true });
            }
          }),
      );

    it('reports a timeout error when execution exceeds tools.callTimeout', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(1000);
        mockAbortAwareExecution();

        const resultPromise = executor.execute({
          call: makeScheduledCall('call-timeout-1'),
          signal: new AbortController().signal,
          onUpdateToolCall: vi.fn(),
        });

        await vi.advanceTimersByTimeAsync(1000);
        const result = await resultPromise;

        expect(result.status).toBe(CoreToolCallStatus.Error);
        if (result.status === CoreToolCallStatus.Error) {
          expect(result.response.errorType).toBe(
            ToolErrorType.TOOL_CALL_TIMEOUT,
          );
          expect(result.response.error?.message).toContain(
            'timed out after 1 second',
          );
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not apply a timeout when tools.callTimeout is disabled (0)', async () => {
      vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(0);
      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: 'done',
        returnDisplay: 'done',
      } as ToolResult);

      const passedSignal = new AbortController().signal;
      const result = await executor.execute({
        call: makeScheduledCall('call-timeout-2'),
        signal: passedSignal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Success);
      // The original signal is forwarded unwrapped when the timeout is disabled.
      const signalArg = vi.mocked(coreToolHookTriggers.executeToolWithHooks)
        .mock.calls[0][2];
      expect(signalArg).toBe(passedSignal);
    });

    it('reports user cancellation (not timeout) when the user aborts', async () => {
      vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(60000);
      mockAbortAwareExecution();

      const controller = new AbortController();
      controller.abort();

      const result = await executor.execute({
        call: makeScheduledCall('call-timeout-3'),
        signal: controller.signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Cancelled);
    });

    it('reports user cancellation when the user aborts mid-execution', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(1000);
        mockAbortAwareExecution();

        const controller = new AbortController();
        const resultPromise = executor.execute({
          call: makeScheduledCall('call-timeout-4'),
          signal: controller.signal,
          onUpdateToolCall: vi.fn(),
        });

        await vi.advanceTimersByTimeAsync(500);
        controller.abort();
        // Run past the deadline: the timer must not reclassify the result.
        await vi.advanceTimersByTimeAsync(1000);
        const result = await resultPromise;

        expect(result.status).toBe(CoreToolCallStatus.Cancelled);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports a timeout when the tool resolves with partial output after being aborted', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(1000);
        // Mirrors the shell tool, which resolves (rather than rejects) with
        // whatever output it captured once its signal fires.
        vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
          (
            _invocation: unknown,
            _toolName: unknown,
            signal: AbortSignal,
          ): Promise<ToolResult> =>
            new Promise<ToolResult>((resolve) => {
              signal.addEventListener(
                'abort',
                () =>
                  resolve({
                    llmContent: 'partial output',
                    returnDisplay: 'partial output',
                  }),
                { once: true },
              );
            }),
        );

        const resultPromise = executor.execute({
          call: makeScheduledCall('call-timeout-5'),
          signal: new AbortController().signal,
          onUpdateToolCall: vi.fn(),
        });

        await vi.advanceTimersByTimeAsync(1000);
        const result = await resultPromise;

        expect(result.status).toBe(CoreToolCallStatus.Error);
        if (result.status === CoreToolCallStatus.Error) {
          expect(result.response.errorType).toBe(
            ToolErrorType.TOOL_CALL_TIMEOUT,
          );
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not abort the tool signal or leave listeners behind after a normal completion', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(1000);
        vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
          llmContent: 'done',
          returnDisplay: 'done',
        } as ToolResult);

        const parent = new AbortController();
        const addSpy = vi.spyOn(parent.signal, 'addEventListener');
        const removeSpy = vi.spyOn(parent.signal, 'removeEventListener');

        const result = await executor.execute({
          call: makeScheduledCall('call-timeout-6'),
          signal: parent.signal,
          onUpdateToolCall: vi.fn(),
        });
        expect(result.status).toBe(CoreToolCallStatus.Success);

        const toolSignal = vi.mocked(coreToolHookTriggers.executeToolWithHooks)
          .mock.calls[0][2];
        expect(toolSignal).not.toBe(parent.signal);

        // Tools that keep observing their signal after returning (e.g.
        // background processes) must not see an abort once the call is done,
        // including after the original deadline has passed.
        expect(toolSignal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(2000);
        expect(toolSignal.aborted).toBe(false);

        // Every listener added to the caller's signal is removed again.
        const added = addSpy.mock.calls.filter(([type]) => type === 'abort');
        const removed = removeSpy.mock.calls.filter(
          ([type]) => type === 'abort',
        );
        expect(added.length).toBeGreaterThan(0);
        for (const [, listener] of added) {
          expect(removed.some(([, l]) => l === listener)).toBe(true);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not time out immediately when the timeout exceeds the maximum timer delay', async () => {
      // Real timers on purpose: Node fires setTimeout after 1ms for delays
      // above 2^31-1 ms, which fake timers do not reproduce.
      vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(1e10);
      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
        () =>
          new Promise<ToolResult>((resolve) =>
            setTimeout(
              () => resolve({ llmContent: 'done', returnDisplay: 'done' }),
              50,
            ),
          ),
      );

      const result = await executor.execute({
        call: makeScheduledCall('call-timeout-8'),
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Success);
    });

    it('does not count AfterTool hook time against tools.callTimeout', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(1000);
        const fireAfterToolEvent = vi.fn(
          () =>
            new Promise<undefined>((resolve) =>
              setTimeout(() => resolve(undefined), 1500),
            ),
        );
        vi.spyOn(config, 'getHookSystem').mockReturnValue({
          fireAfterToolEvent,
        } as unknown as HookSystem);

        // Run the real executeToolWithHooks so the AfterTool hook is awaited.
        const actual = await vi.importActual<typeof coreToolHookTriggers>(
          '../core/coreToolHookTriggers.js',
        );
        vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
          actual.executeToolWithHooks,
        );

        const mockTool = new MockTool({
          name: 'fastTool',
          execute: async () => ({
            llmContent: 'done',
            returnDisplay: 'done',
          }),
        });
        const call: ScheduledToolCall = {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-timeout-hook',
            name: 'fastTool',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-timeout',
          },
          tool: mockTool,
          invocation: mockTool.build({}) as unknown as AnyToolInvocation,
          startTime: Date.now(),
        };

        const resultPromise = executor.execute({
          call,
          signal: new AbortController().signal,
          onUpdateToolCall: vi.fn(),
        });

        await vi.advanceTimersByTimeAsync(1500);
        const result = await resultPromise;

        expect(fireAfterToolEvent).toHaveBeenCalled();
        expect(result.status).toBe(CoreToolCallStatus.Success);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not apply the timeout to subagent invocations', async () => {
      vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(1000);
      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: 'done',
        returnDisplay: 'done',
      } as ToolResult);

      const passedSignal = new AbortController().signal;
      const result = await executor.execute({
        call: makeScheduledCall('call-timeout-7', Kind.Agent),
        signal: passedSignal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Success);
      const signalArg = vi.mocked(coreToolHookTriggers.executeToolWithHooks)
        .mock.calls[0][2];
      expect(signalArg).toBe(passedSignal);
    });
  });
});
