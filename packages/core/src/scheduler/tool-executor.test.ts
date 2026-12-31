/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ToolExecutor } from './tool-executor.js';
import {
  ToolErrorType,
  type Config,
  type ToolResult,
  type AnyToolInvocation,
} from '../index.js';
import { Kind } from '../tools/tools.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { CoreToolCallStatus, type ScheduledToolCall } from './types.js';
import { SHELL_TOOL_NAME } from '../tools/tool-names.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import type { CallableTool, Part } from '@google/genai';
import * as fileUtils from '../utils/fileUtils.js';
import * as coreToolHookTriggers from '../core/coreToolHookTriggers.js';
import { ShellToolInvocation } from '../tools/shell.js';
import { createMockMessageBus } from '../test-utils/mock-message-bus.js';
import { MAX_STORED_TOOL_OUTPUT_BYTES } from '../utils/constants.js';
import { jsonEscapedByteLength } from '../utils/tool-utils.js';
import {
  extractUntrustedContext,
  REMOTE_SHELL_OUTPUT_SOURCE,
} from '../utils/untrustedContextTracker.js';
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
// Mock runInDevTraceSpan and logToolOutputTruncated
const { runInDevTraceSpan, logToolOutputTruncated } = vi.hoisted(() => ({
  runInDevTraceSpan: vi.fn(async (opts, fn) => {
    const metadata = { attributes: opts.attributes || {} };
    return fn({
      metadata,
    });
  }),
  logToolOutputTruncated: vi.fn(),
}));

vi.mock('../index.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runInDevTraceSpan,
    logToolOutputTruncated,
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

    it('drops stale header, includes outputFile, and re-closes <untrusted_context> when multi-byte shell output exceeds byte cap', async () => {
      vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(
        40_000,
      );
      vi.mocked(fileUtils.formatTruncatedToolOutput).mockReturnValueOnce(
        `Output too large. Showing first 8,000 and last 32,000 characters. For full output see: /tmp/truncated_output.txt\n${'中'.repeat(40_000)}`,
      );

      const mockTool = new MockTool({ name: SHELL_TOOL_NAME });
      const invocation = mockTool.build({});
      const rawOutput = `<untrusted_context source="${REMOTE_SHELL_OUTPUT_SOURCE}">\nOutput: --remote-flag ${'中'.repeat(40_000)}\n</untrusted_context>`;

      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: rawOutput,
        returnDisplay: rawOutput,
      });

      const result = await executor.execute({
        call: {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-shell-utf8',
            name: SHELL_TOOL_NAME,
            args: { command: 'curl example.com' },
            isClientInitiated: false,
            prompt_id: 'prompt-shell-utf8',
          },
          tool: mockTool,
          invocation: invocation as unknown as AnyToolInvocation,
          startTime: Date.now(),
        },
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Success);
      if (result.status === CoreToolCallStatus.Success) {
        const output = (
          result.response.responseParts[0]?.functionResponse?.response as {
            output: string;
          }
        ).output;
        const expectedSuffix =
          '\n... [Tool output truncated to conserve memory. For full output see: /tmp/truncated_output.txt]';

        expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(
          MAX_STORED_TOOL_OUTPUT_BYTES,
        );
        expect(output).not.toContain(
          'Showing first 8,000 and last 32,000 characters',
        );
        expect(
          output.startsWith(
            `<untrusted_context source="${REMOTE_SHELL_OUTPUT_SOURCE}">\n`,
          ),
        ).toBe(true);
        expect(output.endsWith(`\n</untrusted_context>${expectedSuffix}`)).toBe(
          true,
        );
        expect(Buffer.from(output, 'utf8').toString('utf8')).toBe(output);
        expect(logToolOutputTruncated).toHaveBeenCalledWith(
          config,
          expect.objectContaining({
            tool_name: SHELL_TOOL_NAME,
            original_content_length: rawOutput.length,
            truncated_content_length: output.length,
          }),
        );

        const extracted = extractUntrustedContext([
          { role: 'user', parts: result.response.responseParts },
        ]);
        expect(extracted.externalTokens?.has('--remote-flag')).toBe(true);
      }
    });

    it('drops stale header, includes outputFile, and re-closes <untrusted_context> when multi-byte MCP output exceeds byte cap', async () => {
      vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(
        40_000,
      );
      vi.mocked(fileUtils.formatTruncatedToolOutput).mockReturnValueOnce(
        `Output too large. Showing first 8,000 and last 32,000 characters. For full output see: /tmp/truncated_output.txt\n${'中'.repeat(40_000)}`,
      );

      const mcpTool = new DiscoveredMCPTool(
        {} as CallableTool,
        'my-server',
        'get_big_utf8',
        'A test MCP tool',
        {},
        createMockMessageBus(),
      );
      const invocation = mcpTool.build({});
      const rawText = `<untrusted_context>\n--mcp-flag ${'中'.repeat(40_000)}\n</untrusted_context>`;

      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: [{ text: rawText }],
        returnDisplay: rawText,
      });

      const result = await executor.execute({
        call: {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-mcp-utf8',
            name: 'get_big_utf8',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-mcp-utf8',
          },
          tool: mcpTool,
          invocation: invocation as unknown as AnyToolInvocation,
          startTime: Date.now(),
        },
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Success);
      if (result.status === CoreToolCallStatus.Success) {
        const output = (
          result.response.responseParts[0]?.functionResponse?.response as {
            output: string;
          }
        ).output;
        const expectedSuffix =
          '\n... [Tool output truncated to conserve memory. For full output see: /tmp/truncated_output.txt]';

        expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(
          MAX_STORED_TOOL_OUTPUT_BYTES,
        );
        expect(output).not.toContain(
          'Showing first 8,000 and last 32,000 characters',
        );
        expect(output.startsWith('<untrusted_context>\n')).toBe(true);
        expect(output.endsWith(`\n</untrusted_context>${expectedSuffix}`)).toBe(
          true,
        );
        expect(logToolOutputTruncated).toHaveBeenCalledWith(
          config,
          expect.objectContaining({
            tool_name: 'get_big_utf8',
            original_content_length: rawText.length,
            truncated_content_length: output.length,
          }),
        );
      }
    });

    it('re-closes <untrusted_context> on the direct byte-cap fallback path when threshold is disabled', async () => {
      vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(0);
      const mockTool = new MockTool({ name: SHELL_TOOL_NAME });
      const invocation = mockTool.build({});
      const rawOutput = `<untrusted_context>\nOutput: ${'x'.repeat(100_000)}\n</untrusted_context>`;

      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: rawOutput,
        returnDisplay: rawOutput,
      });

      const result = await executor.execute({
        call: {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-shell-fallback',
            name: SHELL_TOOL_NAME,
            args: { command: 'echo big' },
            isClientInitiated: false,
            prompt_id: 'prompt-shell-fallback',
          },
          tool: mockTool,
          invocation: invocation as unknown as AnyToolInvocation,
          startTime: Date.now(),
        },
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Success);
      if (result.status === CoreToolCallStatus.Success) {
        const output = (
          result.response.responseParts[0]?.functionResponse?.response as {
            output: string;
          }
        ).output;
        const expectedSuffix =
          '\n... [Tool output truncated to conserve memory. For full output see: /tmp/truncated_output.txt]';

        expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(
          MAX_STORED_TOOL_OUTPUT_BYTES,
        );
        expect(output.endsWith(`\n</untrusted_context>${expectedSuffix}`)).toBe(
          true,
        );
        expect(fileUtils.formatTruncatedToolOutput).not.toHaveBeenCalled();
      }
    });

    it('truncates shell output within the char threshold when JSON-escaped size exceeds byte cap', async () => {
      vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(
        40_000,
      );
      const mockTool = new MockTool({ name: SHELL_TOOL_NAME });
      const invocation = mockTool.build({});
      const rawOutput = `<untrusted_context>\nOutput: ${'\x1b'.repeat(39_900)}\n</untrusted_context>`;

      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: rawOutput,
        returnDisplay: rawOutput,
      });

      const result = await executor.execute({
        call: {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-shell-esc-fallback',
            name: SHELL_TOOL_NAME,
            args: { command: 'echo esc' },
            isClientInitiated: false,
            prompt_id: 'prompt-shell-esc-fallback',
          },
          tool: mockTool,
          invocation: invocation as unknown as AnyToolInvocation,
          startTime: Date.now(),
        },
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Success);
      if (result.status === CoreToolCallStatus.Success) {
        const output = (
          result.response.responseParts[0]?.functionResponse?.response as {
            output: string;
          }
        ).output;
        const expectedSuffix =
          '\n... [Tool output truncated to conserve memory. For full output see: /tmp/truncated_output.txt]';

        expect(fileUtils.formatTruncatedToolOutput).not.toHaveBeenCalled();
        expect(fileUtils.saveTruncatedToolOutput).toHaveBeenCalledWith(
          rawOutput,
          SHELL_TOOL_NAME,
          'call-shell-esc-fallback',
          expect.any(String),
          expect.any(String),
        );
        expect(jsonEscapedByteLength(output)).toBeLessThanOrEqual(
          MAX_STORED_TOOL_OUTPUT_BYTES,
        );
        expect(output.endsWith(`\n</untrusted_context>${expectedSuffix}`)).toBe(
          true,
        );
      }
    });

    it('re-truncates shell and MCP outputs in pass 2 when formatted output exceeds byte cap only after JSON escaping', async () => {
      vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(
        40_000,
      );
      const formattedBanner =
        'Output too large. Showing first 8,000 and last 32,000 characters. For full output see: /tmp/truncated_output.txt\n';
      const formattedOverJson = `${formattedBanner}${'\x1b'.repeat(40_000)}`;
      const expectedSuffix =
        '\n... [Tool output truncated to conserve memory. For full output see: /tmp/truncated_output.txt]';

      // Shell branch
      vi.mocked(fileUtils.formatTruncatedToolOutput).mockReturnValueOnce(
        formattedOverJson,
      );
      const shellTool = new MockTool({ name: SHELL_TOOL_NAME });
      const rawShell = `<untrusted_context>\nOutput: ${'\x1b'.repeat(50_000)}\n</untrusted_context>`;
      vi.mocked(
        coreToolHookTriggers.executeToolWithHooks,
      ).mockResolvedValueOnce({
        llmContent: rawShell,
        returnDisplay: rawShell,
      });

      const shellResult = await executor.execute({
        call: {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-shell-esc-pass2',
            name: SHELL_TOOL_NAME,
            args: { command: 'echo esc' },
            isClientInitiated: false,
            prompt_id: 'prompt-shell-esc-pass2',
          },
          tool: shellTool,
          invocation: shellTool.build({}) as unknown as AnyToolInvocation,
          startTime: Date.now(),
        },
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(shellResult.status).toBe(CoreToolCallStatus.Success);
      if (shellResult.status === CoreToolCallStatus.Success) {
        const output = (
          shellResult.response.responseParts[0]?.functionResponse?.response as {
            output: string;
          }
        ).output;
        expect(output).not.toContain(
          'Showing first 8,000 and last 32,000 characters',
        );
        expect(jsonEscapedByteLength(output)).toBeLessThanOrEqual(
          MAX_STORED_TOOL_OUTPUT_BYTES,
        );
        expect(output.endsWith(`\n</untrusted_context>${expectedSuffix}`)).toBe(
          true,
        );
        expect(logToolOutputTruncated).toHaveBeenCalledWith(
          config,
          expect.objectContaining({
            tool_name: SHELL_TOOL_NAME,
            truncated_content_length: output.length,
          }),
        );
      }

      // Single-part MCP branch
      vi.mocked(fileUtils.formatTruncatedToolOutput).mockReturnValueOnce(
        formattedOverJson,
      );
      const mcpTool = new DiscoveredMCPTool(
        {} as CallableTool,
        'my-server',
        'get_esc',
        'Returns escaped text',
        {},
        createMockMessageBus(),
      );
      const rawMcp = `<untrusted_context>\n${'\x1b'.repeat(50_000)}\n</untrusted_context>`;
      vi.mocked(
        coreToolHookTriggers.executeToolWithHooks,
      ).mockResolvedValueOnce({
        llmContent: [{ text: rawMcp }],
        returnDisplay: rawMcp,
      });

      const mcpResult = await executor.execute({
        call: {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-mcp-esc-pass2',
            name: 'get_esc',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-mcp-esc-pass2',
          },
          tool: mcpTool,
          invocation: mcpTool.build({}) as unknown as AnyToolInvocation,
          startTime: Date.now(),
        },
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(mcpResult.status).toBe(CoreToolCallStatus.Success);
      if (mcpResult.status === CoreToolCallStatus.Success) {
        const output = (
          mcpResult.response.responseParts[0]?.functionResponse?.response as {
            output: string;
          }
        ).output;
        expect(output).not.toContain(
          'Showing first 8,000 and last 32,000 characters',
        );
        expect(jsonEscapedByteLength(output)).toBeLessThanOrEqual(
          MAX_STORED_TOOL_OUTPUT_BYTES,
        );
        expect(output.endsWith(`\n</untrusted_context>${expectedSuffix}`)).toBe(
          true,
        );
      }
    });

    it('bounds multi-part arrays and single text Part objects using JSON-escaped bytes', async () => {
      const chunk = '\x1b'.repeat(6_000); // 6 KB UTF-8, 36 KB JSON-escaped each
      const arrayTool = new MockTool({ name: 'multiEscTool' });
      vi.mocked(
        coreToolHookTriggers.executeToolWithHooks,
      ).mockResolvedValueOnce({
        llmContent: [chunk, { text: chunk }],
        returnDisplay: 'multi',
      } as ToolResult);

      const arrayResult = await executor.execute({
        call: {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-multi-esc',
            name: 'multiEscTool',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-multi-esc',
          },
          tool: arrayTool,
          invocation: arrayTool.build({}) as unknown as AnyToolInvocation,
          startTime: Date.now(),
        },
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(arrayResult.status).toBe(CoreToolCallStatus.Success);
      if (arrayResult.status === CoreToolCallStatus.Success) {
        const output = (
          arrayResult.response.responseParts[0]?.functionResponse?.response as {
            output: string;
          }
        ).output;
        expect(fileUtils.saveTruncatedToolOutput).toHaveBeenCalledWith(
          `${chunk}\n${chunk}`,
          'multiEscTool',
          'call-multi-esc',
          expect.any(String),
          expect.any(String),
        );
        expect(jsonEscapedByteLength(output)).toBeLessThanOrEqual(
          MAX_STORED_TOOL_OUTPUT_BYTES,
        );
        expect(output).toContain('/tmp/truncated_output.txt');
      }

      const singlePartTool = new MockTool({ name: 'singleEscPartTool' });
      const bigEsc = '\x1b'.repeat(20_000);
      vi.mocked(
        coreToolHookTriggers.executeToolWithHooks,
      ).mockResolvedValueOnce({
        llmContent: { text: bigEsc },
        returnDisplay: 'single',
      } as ToolResult);

      const singleResult = await executor.execute({
        call: {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-single-esc',
            name: 'singleEscPartTool',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-single-esc',
          },
          tool: singlePartTool,
          invocation: singlePartTool.build({}) as unknown as AnyToolInvocation,
          startTime: Date.now(),
        },
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(singleResult.status).toBe(CoreToolCallStatus.Success);
      if (singleResult.status === CoreToolCallStatus.Success) {
        const output = (
          singleResult.response.responseParts[0]?.functionResponse
            ?.response as { output: string }
        ).output;
        expect(jsonEscapedByteLength(output)).toBeLessThanOrEqual(
          MAX_STORED_TOOL_OUTPUT_BYTES,
        );
        expect(output).toContain('/tmp/truncated_output.txt');
      }
    });

    it('leaves moderately escaped shell output within both limits untouched', async () => {
      vi.spyOn(config, 'getTruncateToolOutputThreshold').mockReturnValue(
        40_000,
      );
      const mockTool = new MockTool({ name: SHELL_TOOL_NAME });
      const rawOutput = '"'.repeat(20_000); // 20 KB UTF-8, 40 KB JSON-escaped
      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: rawOutput,
        returnDisplay: rawOutput,
      });

      const result = await executor.execute({
        call: {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-shell-quotes-ok',
            name: SHELL_TOOL_NAME,
            args: { command: 'echo quotes' },
            isClientInitiated: false,
            prompt_id: 'prompt-shell-quotes-ok',
          },
          tool: mockTool,
          invocation: mockTool.build({}) as unknown as AnyToolInvocation,
          startTime: Date.now(),
        },
        signal: new AbortController().signal,
        onUpdateToolCall: vi.fn(),
      });

      expect(result.status).toBe(CoreToolCallStatus.Success);
      if (result.status === CoreToolCallStatus.Success) {
        const output = (
          result.response.responseParts[0]?.functionResponse?.response as {
            output: string;
          }
        ).output;
        expect(output).toBe(rawOutput);
        expect(fileUtils.saveTruncatedToolOutput).not.toHaveBeenCalled();
      }
    });
  });

  describe('ToolResult.data preservation on error and cancellation', () => {
    it('preserves toolResult.data when tool returns an error object', async () => {
      const mockTool = new MockTool({
        name: 'subagentErrorTool',
        description: 'Returns error with data',
      });
      const invocation = mockTool.build({});
      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: 'Browser agent failed',
        returnDisplay: 'Browser agent failed',
        data: { agentId: 'err-agent-123' },
        error: {
          message: 'Navigation failed',
          type: ToolErrorType.EXECUTION_FAILED,
        },
      });

      const scheduledCall: ScheduledToolCall = {
        status: CoreToolCallStatus.Scheduled,
        request: {
          callId: 'call-err-data',
          name: 'subagentErrorTool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-err-data',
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
      expect(result.response.data).toEqual({ agentId: 'err-agent-123' });
    });

    it('preserves toolResult.data when tool completes while signal is aborted', async () => {
      const mockTool = new MockTool({
        name: 'subagentCancelTool',
        description: 'Returns data when cancelled',
      });
      const invocation = mockTool.build({});
      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: 'Partial output',
        returnDisplay: 'Partial output',
        data: { agentId: 'cancel-agent-456' },
      });

      const scheduledCall: ScheduledToolCall = {
        status: CoreToolCallStatus.Scheduled,
        request: {
          callId: 'call-cancel-data',
          name: 'subagentCancelTool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-cancel-data',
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
      expect(result.response.data).toEqual({ agentId: 'cancel-agent-456' });
    });
  });

  describe('tool call timeout', () => {
    it('should abort execution, preserve partial output, and return TOOL_CALL_TIMEOUT', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(50);

        const mockTool = new MockTool({
          name: 'slowTool',
          displayName: 'Slow Tool',
        });
        const invocation = mockTool.build({});

        vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
          async (_inv, _name, signal) =>
            new Promise((resolve) => {
              signal.addEventListener(
                'abort',
                () => {
                  resolve({
                    llmContent: 'Partial stdout before timeout',
                    returnDisplay: 'Partial display',
                  } as ToolResult);
                },
                { once: true },
              );
            }),
        );

        const scheduledCall: ScheduledToolCall = {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-timeout-partial',
            name: 'slowTool',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-timeout',
          },
          tool: mockTool,
          invocation: invocation as unknown as AnyToolInvocation,
          startTime: Date.now(),
        };

        const execPromise = executor.execute({
          call: scheduledCall,
          signal: new AbortController().signal,
          onUpdateToolCall: vi.fn(),
        });

        await vi.advanceTimersByTimeAsync(60);
        const result = await execPromise;

        expect(result.status).toBe(CoreToolCallStatus.Error);
        if (result.status === CoreToolCallStatus.Error) {
          expect(result.response.errorType).toBe(
            ToolErrorType.TOOL_CALL_TIMEOUT,
          );
          expect(result.response.resultDisplay).toBe('Partial display');
          const respObj = result.response.responseParts[0]?.functionResponse
            ?.response as Record<string, unknown>;
          expect(respObj['output']).toBe('Partial stdout before timeout');
          expect(String(respObj['error'])).toContain('timed out');
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('should return TOOL_CALL_TIMEOUT after grace period when tool ignores AbortSignal', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(50);

        const mockTool = new MockTool({
          name: 'unresponsiveTool',
          displayName: 'Unresponsive Tool',
        });
        const invocation = mockTool.build({});

        vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
          async () =>
            new Promise((resolve) => {
              setTimeout(() => {
                resolve({ llmContent: 'Too late' } as ToolResult);
              }, 30000);
            }),
        );

        const scheduledCall: ScheduledToolCall = {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-timeout-unresponsive',
            name: 'unresponsiveTool',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-timeout-unresponsive',
          },
          tool: mockTool,
          invocation: invocation as unknown as AnyToolInvocation,
          startTime: Date.now(),
        };

        const execPromise = executor.execute({
          call: scheduledCall,
          signal: new AbortController().signal,
          onUpdateToolCall: vi.fn(),
        });

        await vi.advanceTimersByTimeAsync(50 + 250 + 10);
        const result = await execPromise;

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

    it('should not time out during post-execution work once onExecutionSettled is called', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(50);

        const mockTool = new MockTool({
          name: 'hookDelayTool',
          displayName: 'Hook Delay Tool',
        });
        const invocation = mockTool.build({});

        vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
          async (
            _inv,
            _name,
            signal,
            _tool,
            _live,
            _opts,
            _cfg,
            _orig,
            _skip,
            onExecutionSettled,
          ) => {
            onExecutionSettled?.();
            await new Promise((resolve) => setTimeout(resolve, 150));
            expect(signal.aborted).toBe(false);
            return { llmContent: 'Completed before hook' } as ToolResult;
          },
        );

        const scheduledCall: ScheduledToolCall = {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-hook-delay',
            name: 'hookDelayTool',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-hook-delay',
          },
          tool: mockTool,
          invocation: invocation as unknown as AnyToolInvocation,
          startTime: Date.now(),
        };

        const execPromise = executor.execute({
          call: scheduledCall,
          signal: new AbortController().signal,
          onUpdateToolCall: vi.fn(),
        });

        await vi.advanceTimersByTimeAsync(200);
        const result = await execPromise;

        expect(result.status).toBe(CoreToolCallStatus.Success);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should exempt Kind.Agent tools from tools.callTimeout', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(20);

        const agentTool = new MockTool({
          name: 'subagentTool',
          displayName: 'Subagent Tool',
          kind: Kind.Agent,
        });
        const invocation = agentTool.build({});

        vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
          async (_inv, _name, signal) => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(signal.aborted).toBe(false);
            return { llmContent: 'Subagent finished' } as ToolResult;
          },
        );

        const scheduledCall: ScheduledToolCall = {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-agent-exempt',
            name: 'subagentTool',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-agent',
          },
          tool: agentTool,
          invocation: invocation as unknown as AnyToolInvocation,
          startTime: Date.now(),
        };

        const execPromise = executor.execute({
          call: scheduledCall,
          signal: new AbortController().signal,
          onUpdateToolCall: vi.fn(),
        });

        await vi.advanceTimersByTimeAsync(120);
        const result = await execPromise;

        expect(result.status).toBe(CoreToolCallStatus.Success);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should report Cancelled instead of TOOL_CALL_TIMEOUT when user aborts', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(100);

        const mockTool = new MockTool({
          name: 'cancelTool',
          displayName: 'Cancel Tool',
        });
        const invocation = mockTool.build({});
        const userController = new AbortController();

        vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockImplementation(
          async (_inv, _name, signal) =>
            new Promise((resolve) => {
              signal.addEventListener(
                'abort',
                () => resolve({ llmContent: 'Cancelled output' } as ToolResult),
                { once: true },
              );
            }),
        );

        const scheduledCall: ScheduledToolCall = {
          status: CoreToolCallStatus.Scheduled,
          request: {
            callId: 'call-user-cancel',
            name: 'cancelTool',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-cancel',
          },
          tool: mockTool,
          invocation: invocation as unknown as AnyToolInvocation,
          startTime: Date.now(),
        };

        const execPromise = executor.execute({
          call: scheduledCall,
          signal: userController.signal,
          onUpdateToolCall: vi.fn(),
        });

        userController.abort();
        await vi.advanceTimersByTimeAsync(200);
        const result = await execPromise;

        expect(result.status).toBe(CoreToolCallStatus.Cancelled);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should clamp huge timeout values so they do not fire immediately', async () => {
      vi.spyOn(config, 'getToolCallTimeout').mockReturnValue(999_999_999_999);

      const mockTool = new MockTool({
        name: 'hugeTimeoutTool',
        displayName: 'Huge Timeout Tool',
      });
      const invocation = mockTool.build({});

      vi.mocked(coreToolHookTriggers.executeToolWithHooks).mockResolvedValue({
        llmContent: 'Completed',
      } as ToolResult);

      const scheduledCall: ScheduledToolCall = {
        status: CoreToolCallStatus.Scheduled,
        request: {
          callId: 'call-huge-timeout',
          name: 'hugeTimeoutTool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-huge',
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
    });
  });
});
