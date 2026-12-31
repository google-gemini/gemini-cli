/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ToolErrorType,
  ToolOutputTruncatedEvent,
  logToolOutputTruncated,
  runInDevTraceSpan,
  type ToolCallRequestInfo,
  type ToolCallResponseInfo,
  type ToolResult,
  type ToolDisplay,
  type Config,
  type AgentLoopContext,
  type ToolLiveOutput,
} from '../index.js';
import { isAbortError } from '../utils/errors.js';
import { SHELL_TOOL_NAME } from '../tools/tool-names.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { Kind } from '../tools/tools.js';
import { ToolOutputDistillationService } from '../context/toolDistillationService.js';
import { executeToolWithHooks } from '../core/coreToolHookTriggers.js';
import {
  saveTruncatedToolOutput,
  formatTruncatedToolOutput,
} from '../utils/fileUtils.js';
import { convertToFunctionResponse } from '../utils/generateContentResponseUtilities.js';
import {
  exceedsJsonByteLimit,
  jsonEscapedByteLength,
  truncateFunctionResponsePart,
  truncateToolOutputForJson,
} from '../utils/tool-utils.js';
import { MAX_STORED_TOOL_OUTPUT_BYTES } from '../utils/constants.js';
import {
  CoreToolCallStatus,
  type CompletedToolCall,
  type ToolCall,
  type ExecutingToolCall,
  type ErroredToolCall,
  type SuccessfulToolCall,
  type CancelledToolCall,
} from './types.js';
import type { PartListUnion, Part, PartUnion } from '@google/genai';
import {
  GeminiCliOperation,
  GEN_AI_TOOL_CALL_ID,
  GEN_AI_TOOL_DESCRIPTION,
  GEN_AI_TOOL_NAME,
} from '../telemetry/constants.js';

const MAX_TIMEOUT_DELAY_MS = 2_147_483_647; // 2^31 - 1 ms (Node.js setTimeout max)
const ABORT_SETTLE_GRACE_MS = 250;
const TIMED_OUT_UNSETTLED = Symbol('TIMED_OUT_UNSETTLED');

export interface ToolExecutionContext {
  call: ToolCall;
  signal: AbortSignal;
  outputUpdateHandler?: (callId: string, output: ToolLiveOutput) => void;
  onUpdateToolCall: (updatedCall: ToolCall) => void;
}

export class ToolExecutor {
  constructor(private readonly context: AgentLoopContext) {}

  private get config(): Config {
    return this.context.config;
  }

  async execute(context: ToolExecutionContext): Promise<CompletedToolCall> {
    const { call, signal, outputUpdateHandler, onUpdateToolCall } = context;
    const { request } = call;
    const toolName = request.name;
    const callId = request.callId;

    if (!('tool' in call) || !call.tool || !('invocation' in call)) {
      throw new Error(
        `Cannot execute tool call ${callId}: Tool or Invocation missing.`,
      );
    }
    const { tool, invocation } = call;

    // Setup live output handling
    const liveOutputCallback =
      tool.canUpdateOutput && outputUpdateHandler
        ? (outputChunk: ToolLiveOutput) => {
            outputUpdateHandler(callId, outputChunk);
          }
        : undefined;

    const shellExecutionConfig = this.config.getShellExecutionConfig();

    return runInDevTraceSpan(
      {
        operation: GeminiCliOperation.ToolCall,
        logPrompts: this.config.getTelemetryLogPromptsEnabled(),
        tracesEnabled: this.config.getTelemetryTracesEnabled(),
        sessionId: this.config.getSessionId(),
        attributes: {
          [GEN_AI_TOOL_NAME]: toolName,
          [GEN_AI_TOOL_CALL_ID]: callId,
          [GEN_AI_TOOL_DESCRIPTION]: tool.description,
        },
      },
      async ({ metadata: spanMetadata }) => {
        spanMetadata.input = request;

        let completedToolCall: CompletedToolCall;

        const configuredTimeoutMs = this.config.getToolCallTimeout?.() ?? 0;
        const effectiveTimeoutMs =
          configuredTimeoutMs > 0 && tool.kind !== Kind.Agent
            ? Math.min(configuredTimeoutMs, MAX_TIMEOUT_DELAY_MS)
            : 0;

        let didTimeout = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        let timeoutController: AbortController | undefined;
        let onParentAbort: (() => void) | undefined;

        const clearDeadline = () => {
          if (timeoutTimer !== undefined) {
            clearTimeout(timeoutTimer);
            timeoutTimer = undefined;
          }
        };

        try {
          const setExecutionIdCallback = (executionId: number) => {
            const executingCall: ExecutingToolCall = {
              ...call,
              status: CoreToolCallStatus.Executing,
              tool,
              invocation,
              pid: executionId,
              startTime: 'startTime' in call ? call.startTime : undefined,
            };
            onUpdateToolCall(executingCall);
          };

          let executionSignal = signal;
          let deadlineRacePromise: Promise<typeof TIMED_OUT_UNSETTLED> | null =
            null;

          if (effectiveTimeoutMs > 0 && !signal.aborted) {
            const controller = new AbortController();
            timeoutController = controller;
            executionSignal = controller.signal;

            onParentAbort = () => {
              clearDeadline();
              controller.abort(signal.reason);
            };
            signal.addEventListener('abort', onParentAbort, { once: true });

            deadlineRacePromise = new Promise<typeof TIMED_OUT_UNSETTLED>(
              (resolve) => {
                timeoutTimer = setTimeout(() => {
                  timeoutTimer = undefined;
                  if (!signal.aborted) {
                    didTimeout = true;
                    controller.abort();
                    graceTimer = setTimeout(() => {
                      graceTimer = undefined;
                      resolve(TIMED_OUT_UNSETTLED);
                    }, ABORT_SETTLE_GRACE_MS);
                  }
                }, effectiveTimeoutMs);
              },
            );
          }

          const promise = executeToolWithHooks(
            invocation,
            toolName,
            executionSignal,
            tool,
            liveOutputCallback,
            {
              shellExecutionConfig,
              setExecutionIdCallback,
              isClientInitiated: request.isClientInitiated,
              isUserConfirmed: request.isUserConfirmed ?? false,
            },
            this.config,
            request.originalRequestName,
            true, // skipBeforeHook
            clearDeadline,
          );

          const raceResult: ToolResult | typeof TIMED_OUT_UNSETTLED =
            deadlineRacePromise
              ? await Promise.race([promise, deadlineRacePromise])
              : await promise;

          if (raceResult === TIMED_OUT_UNSETTLED) {
            completedToolCall = await this.createTimeoutResult(
              call,
              configuredTimeoutMs,
            );
          } else {
            const toolResult = raceResult;

            if (call.request.inputModifiedByHook) {
              const modificationMsg = `\n\n[System] Tool input parameters were modified by a hook before execution.`;
              if (typeof toolResult.llmContent === 'string') {
                toolResult.llmContent += modificationMsg;
              } else if (Array.isArray(toolResult.llmContent)) {
                toolResult.llmContent.push({ text: modificationMsg });
              } else if (toolResult.llmContent) {
                toolResult.llmContent = [
                  toolResult.llmContent,
                  { text: modificationMsg },
                ];
              }
            }

            if (signal.aborted) {
              completedToolCall = await this.createCancelledResult(
                call,
                'User cancelled tool execution.',
                toolResult,
              );
            } else if (didTimeout) {
              completedToolCall = await this.createTimeoutResult(
                call,
                configuredTimeoutMs,
                toolResult,
              );
            } else if (toolResult.error === undefined) {
              completedToolCall = await this.createSuccessResult(
                call,
                toolResult,
              );
            } else {
              const displayText =
                typeof toolResult.returnDisplay === 'string'
                  ? toolResult.returnDisplay
                  : undefined;
              completedToolCall = this.createErrorResult(
                call,
                new Error(toolResult.error.message),
                toolResult.error.type,
                displayText,
                toolResult.tailToolCallRequest,
                toolResult.display,
                toolResult.data,
              );
            }
          }
        } catch (executionError: unknown) {
          spanMetadata.error = executionError;
          const abortedByError =
            isAbortError(executionError) ||
            (executionError instanceof Error &&
              executionError.message.includes('Operation cancelled by user'));

          if (signal.aborted) {
            completedToolCall = await this.createCancelledResult(
              call,
              isAbortError(executionError)
                ? 'Operation cancelled.'
                : 'User cancelled tool execution.',
            );
          } else if (didTimeout) {
            completedToolCall = await this.createTimeoutResult(
              call,
              configuredTimeoutMs,
            );
          } else if (abortedByError) {
            completedToolCall = await this.createCancelledResult(
              call,
              isAbortError(executionError)
                ? 'Operation cancelled.'
                : 'User cancelled tool execution.',
            );
          } else {
            const error =
              executionError instanceof Error
                ? executionError
                : new Error(String(executionError));
            completedToolCall = this.createErrorResult(
              call,
              error,
              ToolErrorType.UNHANDLED_EXCEPTION,
            );
          }
        } finally {
          clearDeadline();
          if (graceTimer !== undefined) {
            clearTimeout(graceTimer);
          }
          if (onParentAbort) {
            signal.removeEventListener('abort', onParentAbort);
          }
          void timeoutController;
        }

        spanMetadata.output = completedToolCall;
        return completedToolCall;
      },
    );
  }

  private async truncateOutputIfNeeded(
    call: ToolCall,
    content: PartListUnion,
  ): Promise<{ truncatedContent: PartListUnion; outputFile?: string }> {
    if (this.config.isContextManagementEnabled()) {
      const distiller = new ToolOutputDistillationService(
        this.config,
        this.context.geminiClient,
        this.context.promptId,
      );
      return distiller.distill(call.request.name, call.request.callId, content);
    }

    const toolName = call.request.name;
    const callId = call.request.callId;
    let outputFile: string | undefined;

    if (typeof content === 'string' && toolName === SHELL_TOOL_NAME) {
      const threshold = this.config.getTruncateToolOutputThreshold();

      if (threshold > 0 && content.length > threshold) {
        const originalContentLength = content.length;
        const { outputFile: savedPath } = await saveTruncatedToolOutput(
          content,
          toolName,
          callId,
          this.config.storage.getProjectTempDir(),
          this.context.promptId,
        );
        outputFile = savedPath;
        let truncatedContent = formatTruncatedToolOutput(
          content,
          outputFile,
          threshold,
        );

        if (
          typeof truncatedContent === 'string' &&
          exceedsJsonByteLimit(truncatedContent, MAX_STORED_TOOL_OUTPUT_BYTES)
        ) {
          truncatedContent = truncateToolOutputForJson(
            content,
            MAX_STORED_TOOL_OUTPUT_BYTES,
            outputFile,
          );
        }

        logToolOutputTruncated(
          this.config,
          new ToolOutputTruncatedEvent(call.request.prompt_id, {
            toolName,
            originalContentLength,
            truncatedContentLength: truncatedContent.length,
            threshold,
          }),
        );

        return { truncatedContent, outputFile };
      }
    } else if (
      Array.isArray(content) &&
      content.length === 1 &&
      'tool' in call &&
      call.tool instanceof DiscoveredMCPTool
    ) {
      const firstPart = content[0];
      if (typeof firstPart === 'object' && typeof firstPart.text === 'string') {
        const textContent = firstPart.text;
        const threshold = this.config.getTruncateToolOutputThreshold();

        if (threshold > 0 && textContent.length > threshold) {
          const originalContentLength = textContent.length;
          const { outputFile: savedPath } = await saveTruncatedToolOutput(
            textContent,
            toolName,
            callId,
            this.config.storage.getProjectTempDir(),
            this.context.promptId,
          );
          outputFile = savedPath;
          let truncatedText = formatTruncatedToolOutput(
            textContent,
            outputFile,
            threshold,
          );

          if (
            typeof truncatedText === 'string' &&
            exceedsJsonByteLimit(truncatedText, MAX_STORED_TOOL_OUTPUT_BYTES)
          ) {
            truncatedText = truncateToolOutputForJson(
              textContent,
              MAX_STORED_TOOL_OUTPUT_BYTES,
              outputFile,
            );
          }

          // We need to return a NEW array to avoid mutating the original toolResult if it matters,
          // though here we are creating the response so it's probably fine to mutate or return new.
          const truncatedContent: Part[] = [
            { ...firstPart, text: truncatedText },
          ];

          logToolOutputTruncated(
            this.config,
            new ToolOutputTruncatedEvent(call.request.prompt_id, {
              toolName,
              originalContentLength,
              truncatedContentLength: truncatedText.length,
              threshold,
            }),
          );

          return { truncatedContent, outputFile };
        }
      }
    }

    const ensureOutputFile = async (
      rawText: string,
    ): Promise<string | undefined> => {
      if (!outputFile) {
        try {
          const { outputFile: savedPath } = await saveTruncatedToolOutput(
            rawText,
            toolName,
            callId,
            this.config.storage.getProjectTempDir(),
            this.context.promptId,
          );
          outputFile = savedPath;
        } catch {
          // Ignore error during disk save
        }
      }
      return outputFile;
    };

    let finalContent: PartListUnion = content;
    if (typeof finalContent === 'string') {
      if (exceedsJsonByteLimit(finalContent, MAX_STORED_TOOL_OUTPUT_BYTES)) {
        const savedPath = await ensureOutputFile(finalContent);
        finalContent = truncateToolOutputForJson(
          finalContent,
          MAX_STORED_TOOL_OUTPUT_BYTES,
          savedPath,
        );
      }
    } else if (Array.isArray(finalContent)) {
      const textParts: string[] = [];
      let totalBytes = 0;
      let totalExceeded = false;
      for (const part of finalContent) {
        const text =
          typeof part === 'string'
            ? part
            : typeof part === 'object' &&
                part !== null &&
                'text' in part &&
                typeof part.text === 'string'
              ? part.text
              : undefined;
        if (text !== undefined) {
          // convertToFunctionResponse joins text parts with '\n' (2 JSON-escaped bytes).
          const separatorBytes = textParts.length > 0 ? 2 : 0;
          textParts.push(text);
          if (!totalExceeded) {
            const budgetLeft =
              MAX_STORED_TOOL_OUTPUT_BYTES - totalBytes - separatorBytes;
            if (exceedsJsonByteLimit(text, budgetLeft)) {
              totalExceeded = true;
            } else {
              totalBytes += separatorBytes + jsonEscapedByteLength(text);
            }
          }
        }
      }
      if (totalExceeded) {
        await ensureOutputFile(textParts.join('\n'));
      }

      let remainingBytes = MAX_STORED_TOOL_OUTPUT_BYTES;
      let budgetExhausted = false;
      const processedParts: PartUnion[] = [];

      for (const part of finalContent) {
        if (typeof part === 'string') {
          if (budgetExhausted) {
            continue;
          }
          if (exceedsJsonByteLimit(part, remainingBytes)) {
            const savedPath = await ensureOutputFile(part);
            processedParts.push(
              truncateToolOutputForJson(part, remainingBytes, savedPath),
            );
            budgetExhausted = true;
            remainingBytes = 0;
          } else {
            processedParts.push(part);
            remainingBytes = Math.max(
              0,
              remainingBytes - jsonEscapedByteLength(part) - 2,
            );
          }
        } else if (
          typeof part === 'object' &&
          part !== null &&
          'text' in part &&
          typeof part.text === 'string'
        ) {
          if (budgetExhausted) {
            continue;
          }
          if (exceedsJsonByteLimit(part.text, remainingBytes)) {
            const savedPath = await ensureOutputFile(part.text);
            processedParts.push({
              ...part,
              text: truncateToolOutputForJson(
                part.text,
                remainingBytes,
                savedPath,
              ),
            });
            budgetExhausted = true;
            remainingBytes = 0;
          } else {
            processedParts.push(part);
            remainingBytes = Math.max(
              0,
              remainingBytes - jsonEscapedByteLength(part.text) - 2,
            );
          }
        } else {
          processedParts.push(part);
        }
      }
      finalContent = processedParts;
    } else if (
      typeof finalContent === 'object' &&
      finalContent !== null &&
      'text' in finalContent &&
      typeof finalContent.text === 'string' &&
      exceedsJsonByteLimit(finalContent.text, MAX_STORED_TOOL_OUTPUT_BYTES)
    ) {
      const savedPath = await ensureOutputFile(finalContent.text);
      finalContent = {
        ...finalContent,
        text: truncateToolOutputForJson(
          finalContent.text,
          MAX_STORED_TOOL_OUTPUT_BYTES,
          savedPath,
        ),
      };
    }

    return { truncatedContent: finalContent, outputFile };
  }

  private async createCancelledResult(
    call: ToolCall,
    reason: string,
    toolResult?: ToolResult,
  ): Promise<CancelledToolCall> {
    const errorMessage = `[Operation Cancelled] ${reason}`;
    const startTime = 'startTime' in call ? call.startTime : undefined;

    if (!('tool' in call) || !('invocation' in call)) {
      // This should effectively never happen in execution phase, but we handle
      // it safely
      throw new Error('Cancelled tool call missing tool/invocation references');
    }

    let responseParts: Part[] = [];
    let outputFile: string | undefined;

    if (toolResult?.llmContent) {
      // Attempt to truncate and save output if we have content, even in cancellation case
      // This is to handle cases where the tool may have produced output before cancellation
      const { truncatedContent: output, outputFile: truncatedOutputFile } =
        await this.truncateOutputIfNeeded(call, toolResult?.llmContent);

      outputFile = truncatedOutputFile;
      responseParts = convertToFunctionResponse(
        call.request.originalRequestName ?? call.request.name,
        call.request.callId,
        output,
        this.config.getActiveModel(),
        this.config,
      );
      if (!this.config.isContextManagementEnabled()) {
        responseParts = responseParts.map((part) =>
          truncateFunctionResponsePart(
            part,
            MAX_STORED_TOOL_OUTPUT_BYTES,
            outputFile,
          ),
        );
      }

      // Inject the cancellation error into the response object
      const mainPart = responseParts[0];
      if (mainPart?.functionResponse?.response) {
        const respObj = mainPart.functionResponse.response;
        respObj['error'] = errorMessage;
      }
    } else {
      responseParts = [
        {
          functionResponse: {
            id: call.request.callId,
            name: call.request.originalRequestName ?? call.request.name,
            response: { error: errorMessage },
          },
        },
      ];
    }

    return {
      status: CoreToolCallStatus.Cancelled,
      request: call.request,
      response: {
        callId: call.request.callId,
        responseParts,
        display: toolResult?.display,
        resultDisplay: toolResult?.returnDisplay,
        error: undefined,
        errorType: undefined,
        outputFile,
        contentLength: JSON.stringify(responseParts).length,
        ...(toolResult?.data ? { data: toolResult.data } : {}),
      },
      tool: call.tool,
      invocation: call.invocation,
      durationMs: startTime ? Date.now() - startTime : undefined,
      startTime,
      endTime: Date.now(),
      outcome: call.outcome,
    };
  }

  private async createSuccessResult(
    call: ToolCall,
    toolResult: ToolResult,
  ): Promise<SuccessfulToolCall> {
    const { truncatedContent: content, outputFile } =
      await this.truncateOutputIfNeeded(call, toolResult.llmContent);

    const toolName = call.request.originalRequestName || call.request.name;
    const callId = call.request.callId;

    const rawResponse = convertToFunctionResponse(
      toolName,
      callId,
      content,
      this.config.getActiveModel(),
      this.config,
    );
    const response = this.config.isContextManagementEnabled()
      ? rawResponse
      : rawResponse.map((part) =>
          truncateFunctionResponsePart(
            part,
            MAX_STORED_TOOL_OUTPUT_BYTES,
            outputFile,
          ),
        );

    const successResponse: ToolCallResponseInfo = {
      callId,
      responseParts: response,
      display: toolResult.display,
      resultDisplay: toolResult.returnDisplay,
      error: undefined,
      errorType: undefined,
      outputFile,
      contentLength: typeof content === 'string' ? content.length : undefined,
      data: toolResult.data,
    };

    const startTime = 'startTime' in call ? call.startTime : undefined;
    // Ensure we have tool and invocation
    if (!('tool' in call) || !('invocation' in call)) {
      throw new Error('Successful tool call missing tool or invocation');
    }

    return {
      status: CoreToolCallStatus.Success,
      request: call.request,
      tool: call.tool,
      response: successResponse,
      invocation: call.invocation,
      durationMs: startTime ? Date.now() - startTime : undefined,
      startTime,
      endTime: Date.now(),
      outcome: call.outcome,
      tailToolCallRequest: toolResult.tailToolCallRequest,
    };
  }

  private async createTimeoutResult(
    call: ToolCall,
    timeoutMs: number,
    toolResult?: ToolResult,
  ): Promise<ErroredToolCall> {
    const seconds = timeoutMs / 1000;
    const isRemoteMcp =
      'tool' in call && call.tool instanceof DiscoveredMCPTool;
    const message = isRemoteMcp
      ? `Tool execution timed out after ${seconds} second${seconds === 1 ? '' : 's'} while waiting for remote MCP tool "${call.request.name}" (configured via "tools.callTimeout"). Local waiting stopped, though the remote operation may still have completed.`
      : `Tool execution timed out after ${seconds} second${seconds === 1 ? '' : 's'} and was aborted (configured via "tools.callTimeout"). Consider breaking the work into smaller steps or increasing the timeout.`;

    let responseParts: Part[];
    let outputFile: string | undefined;

    if (toolResult?.llmContent) {
      const { truncatedContent: output, outputFile: truncatedOutputFile } =
        await this.truncateOutputIfNeeded(call, toolResult.llmContent);

      outputFile = truncatedOutputFile;
      responseParts = convertToFunctionResponse(
        call.request.originalRequestName ?? call.request.name,
        call.request.callId,
        output,
        this.config.getActiveModel(),
        this.config,
      );
      if (!this.config.isContextManagementEnabled()) {
        responseParts = responseParts.map((part) =>
          truncateFunctionResponsePart(
            part,
            MAX_STORED_TOOL_OUTPUT_BYTES,
            outputFile,
          ),
        );
      }

      const mainPart = responseParts[0];
      if (mainPart?.functionResponse?.response) {
        mainPart.functionResponse.response['error'] = message;
      }
    } else {
      responseParts = [
        {
          functionResponse: {
            id: call.request.callId,
            name: call.request.originalRequestName || call.request.name,
            response: { error: message },
          },
        },
      ];
    }

    const displayText =
      typeof toolResult?.returnDisplay === 'string'
        ? toolResult.returnDisplay
        : message;
    const startTime = 'startTime' in call ? call.startTime : undefined;

    return {
      status: CoreToolCallStatus.Error,
      request: call.request,
      response: {
        callId: call.request.callId,
        error: new Error(message),
        display: toolResult?.display,
        responseParts,
        resultDisplay: displayText,
        errorType: ToolErrorType.TOOL_CALL_TIMEOUT,
        outputFile,
        contentLength: displayText.length,
      },
      tool: 'tool' in call ? call.tool : undefined,
      durationMs: startTime ? Date.now() - startTime : undefined,
      startTime,
      endTime: Date.now(),
      outcome: call.outcome,
    };
  }

  private createErrorResult(
    call: ToolCall,
    error: Error,
    errorType?: ToolErrorType,
    returnDisplay?: string,
    tailToolCallRequest?: { name: string; args: Record<string, unknown> },
    display?: ToolDisplay,
    data?: Record<string, unknown>,
  ): ErroredToolCall {
    const response = this.createErrorResponse(
      call.request,
      error,
      errorType,
      returnDisplay,
      display,
      data,
    );
    const startTime = 'startTime' in call ? call.startTime : undefined;

    return {
      status: CoreToolCallStatus.Error,
      request: call.request,
      response,
      tool: 'tool' in call ? call.tool : undefined,
      durationMs: startTime ? Date.now() - startTime : undefined,
      startTime,
      endTime: Date.now(),
      outcome: call.outcome,
      tailToolCallRequest,
    };
  }

  private createErrorResponse(
    request: ToolCallRequestInfo,
    error: Error,
    errorType: ToolErrorType | undefined,
    returnDisplay?: string,
    display?: ToolDisplay,
    data?: Record<string, unknown>,
  ): ToolCallResponseInfo {
    const displayText = returnDisplay ?? error.message;
    return {
      callId: request.callId,
      error,
      display,
      responseParts: [
        {
          functionResponse: {
            id: request.callId,
            name: request.originalRequestName || request.name,
            response: { error: error.message },
          },
        },
      ],
      resultDisplay: displayText,
      errorType,
      contentLength: displayText.length,
      ...(data ? { data } : {}),
    };
  }
}
