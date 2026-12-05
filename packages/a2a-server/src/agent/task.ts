/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type AgentLoopContext,
  Scheduler,
  type GeminiClient,
  GeminiEventType,
  ToolConfirmationOutcome,
  ApprovalMode,
  CoreToolCallStatus,
  getAllMCPServerStatuses,
  MCPServerStatus,
  isNodeError,
  getErrorMessage,
  parseAndFormatApiError,
  safeLiteralReplace,
  DEFAULT_GUI_EDITOR,
  type AnyDeclarativeTool,
  type ToolCall,
  type ToolConfirmationPayload,
  type CompletedToolCall,
  type ToolCallRequestInfo,
  type ServerGeminiErrorEvent,
  type ServerGeminiStreamEvent,
  type ToolCallConfirmationDetails,
  type Config,
  type UserTierId,
  type ToolLiveOutput,
  type AnsiLine,
  type AnsiOutput,
  type AnsiToken,
  isSubagentProgress,
  EDIT_TOOL_NAMES,
  isParallelizable,
  processRestorableToolCalls,
  MessageBusType,
  type ToolCallsUpdateMessage,
} from '@google/gemini-cli-core';
import {
  type ExecutionEventBus,
  type RequestContext,
} from '@a2a-js/sdk/server';
import type {
  TaskStatusUpdateEvent,
  TaskArtifactUpdateEvent,
  TaskState,
  Message,
  Part,
  Artifact,
} from '@a2a-js/sdk';
import { v4 as uuidv4 } from 'uuid';
import { EventEmitter } from 'node:events';
import { logger } from '../utils/logger.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  CoderAgentEvent,
  type CoderAgentMessage,
  type StateChange,
  type ToolCallUpdate,
  type TextContent,
  type TaskMetadata,
  type Thought,
  type ThoughtSummary,
  type Citation,
} from '../types.js';
import type { PartUnion, Part as genAiPart } from '@google/genai';

type UnionKeys<T> = T extends T ? keyof T : never;

export class Task {
  id: string;
  contextId: string;
  scheduler: Scheduler;
  config: Config;
  geminiClient: GeminiClient;
  pendingToolConfirmationDetails: Map<string, ToolCallConfirmationDetails>;
  pendingCorrelationIds: Map<string, string> = new Map();
  taskState: TaskState;
  eventBus?: ExecutionEventBus;
  completedToolCalls: CompletedToolCall[];
  processedToolCallIds: Set<string> = new Set();
  skipFinalTrueAfterInlineEdit = false;
  modelInfo?: string;
  currentPromptId: string | undefined;
  currentAgentMessageId = uuidv4();
  promptCount = 0;
  autoExecute: boolean;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
    toolUsePromptTokenCount?: number;
  };
  private get isYoloMatch(): boolean {
    return (
      this.autoExecute || this.config.getApprovalMode() === ApprovalMode.YOLO
    );
  }

  // For tool waiting logic
  private pendingToolCalls: Map<string, string> = new Map(); //toolCallId --> status
  private pendingOutcomes: Map<string, ToolConfirmationOutcome | undefined> =
    new Map(); // toolCallId --> outcome
  private toolsAlreadyConfirmed: Set<string> = new Set();
  private queuedToolCalls: Set<string> = new Set();
  private toolUpdateEmitter = new EventEmitter();
  private cancellationError?: Error;

  private constructor(
    id: string,
    contextId: string,
    config: Config,
    eventBus?: ExecutionEventBus,
    autoExecute = false,
  ) {
    this.id = id;
    this.contextId = contextId;
    this.config = config;

    this.scheduler = this.setupEventDrivenScheduler();

    const loopContext: AgentLoopContext = this.config;
    this.geminiClient = loopContext.geminiClient;
    this.pendingToolConfirmationDetails = new Map();
    this.taskState = 'submitted';
    this.eventBus = eventBus;
    this.completedToolCalls = [];
    this.autoExecute = autoExecute;
    this.config.setFallbackModelHandler(
      // For a2a-server, we want to automatically switch to the fallback model
      // for future requests without retrying the current one.
      async (failedModel, fallbackModel) => {
        this.config.activateFallbackMode(fallbackModel, failedModel);
        return 'stop';
      },
    );
  }

  get hasPendingTools(): boolean {
    return this.pendingToolCalls.size > 0;
  }

  get pendingToolsCount(): number {
    return this.pendingToolCalls.size;
  }

  static async create(
    id: string,
    contextId: string,
    config: Config,
    eventBus?: ExecutionEventBus,
    autoExecute?: boolean,
  ): Promise<Task> {
    return new Task(id, contextId, config, eventBus, autoExecute);
  }

  // Note: `getAllMCPServerStatuses` retrieves the status of all MCP servers for the entire
  // process. This is not scoped to the individual task but reflects the global connection
  // state managed within the @gemini-cli/core module.
  async getMetadata(): Promise<TaskMetadata> {
    const loopContext: AgentLoopContext = this.config;
    const toolRegistry = loopContext.toolRegistry;
    const mcpServers = this.config.getMcpClientManager()?.getMcpServers() || {};
    const serverStatuses = getAllMCPServerStatuses();
    const servers = Object.keys(mcpServers).map((serverName) => ({
      name: serverName,
      status: serverStatuses.get(serverName) || MCPServerStatus.DISCONNECTED,
      tools: toolRegistry.getToolsByServer(serverName).map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameterSchema: tool.schema.parameters,
      })),
    }));

    const availableTools = toolRegistry.getAllTools().map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameterSchema: tool.schema.parameters,
    }));

    const metadata: TaskMetadata = {
      id: this.id,
      contextId: this.contextId,
      taskState: this.taskState,
      model: this.modelInfo || this.config.getModel(),
      mcpServers: servers,
      availableTools,
    };
    return metadata;
  }

  private _registerToolCall(toolCallId: string, status: string): void {
    this.pendingToolCalls.set(toolCallId, status);
    this.toolUpdateEmitter.emit('update');
    logger.info(
      `[Task] Registered tool call: ${toolCallId}. Pending: ${this.pendingToolCalls.size}`,
    );
  }

  private _resolveToolCall(toolCallId: string): void {
    this.queuedToolCalls.delete(toolCallId);
    if (this.pendingToolCalls.has(toolCallId)) {
      this.pendingToolCalls.delete(toolCallId);
      this.toolUpdateEmitter.emit('update');
      logger.info(
        `[Task] Resolved tool call: ${toolCallId}. Pending: ${this.pendingToolCalls.size}`,
      );
    }
  }

  private isAwaitingApprovalOnly(): boolean {
    if (this.pendingToolCalls.size === 0) {
      return false;
    }
    let hasAwaitingApproval = false;
    for (const [callId, status] of this.pendingToolCalls.entries()) {
      if (this.toolsAlreadyConfirmed.has(callId)) {
        return false;
      }
      if (status === CoreToolCallStatus.AwaitingApproval) {
        hasAwaitingApproval = true;
      } else if (
        status === CoreToolCallStatus.Executing ||
        ((status === CoreToolCallStatus.Scheduled ||
          status === CoreToolCallStatus.Validating) &&
          !this.queuedToolCalls.has(callId))
      ) {
        return false;
      }
    }
    return hasAwaitingApproval;
  }

  async waitForPendingTools(): Promise<void> {
    while (this.pendingToolCalls.size > 0 && !this.isAwaitingApprovalOnly()) {
      if (this.cancellationError) {
        const error = this.cancellationError;
        this.cancellationError = undefined;
        throw error;
      }
      logger.info(
        `[Task] Waiting for ${this.pendingToolCalls.size} pending tool(s)...`,
      );
      await new Promise((resolve) =>
        this.toolUpdateEmitter.once('update', resolve),
      );
    }
    if (this.cancellationError) {
      const error = this.cancellationError;
      this.cancellationError = undefined;
      throw error;
    }
  }

  cancelPendingTools(reason: string): void {
    if (this.pendingToolCalls.size > 0) {
      logger.info(
        `[Task] Cancelling all ${this.pendingToolCalls.size} pending tool calls. Reason: ${reason}`,
      );
    }
    this.cancellationError = new Error(reason);
    this.pendingToolCalls.clear();
    this.pendingCorrelationIds.clear();
    this.toolsAlreadyConfirmed.clear();
    this.queuedToolCalls.clear();

    this.scheduler.cancelAll();
    this.toolUpdateEmitter.emit('update');
  }

  private _createTextMessage(
    text: string,
    role: 'agent' | 'user' = 'agent',
  ): Message {
    return {
      kind: 'message',
      role,
      parts: [{ kind: 'text', text }],
      messageId: role === 'agent' ? this.currentAgentMessageId : uuidv4(),
      taskId: this.id,
      contextId: this.contextId,
    };
  }

  private _createStatusUpdateEvent(
    stateToReport: TaskState,
    coderAgentMessage: CoderAgentMessage,
    message?: Message,
    final = false,
    timestamp?: string,
    metadataError?: string,
    traceId?: string,
  ): TaskStatusUpdateEvent {
    const metadata: {
      coderAgent: CoderAgentMessage;
      model: string;
      userTier?: UserTierId;
      error?: string;
      traceId?: string;
      usageMetadata?: Task['usageMetadata'];
    } = {
      coderAgent: coderAgentMessage,
      model: this.modelInfo || this.config.getModel(),
      userTier: this.config.getUserTier(),
    };

    if (metadataError) {
      metadata.error = metadataError;
    }

    if (traceId) {
      metadata.traceId = traceId;
    }

    if (final && this.usageMetadata) {
      metadata.usageMetadata = this.usageMetadata;
      this.usageMetadata = undefined;
    }

    return {
      kind: 'status-update',
      taskId: this.id,
      contextId: this.contextId,
      status: {
        state: stateToReport,
        message, // Shorthand property
        timestamp: timestamp || new Date().toISOString(),
      },
      final,
      metadata,
    };
  }

  setTaskStateAndPublishUpdate(
    newState: TaskState,
    coderAgentMessage: CoderAgentMessage,
    messageText?: string,
    messageParts?: Part[], // For more complex messages
    final = false,
    metadataError?: string,
    traceId?: string,
  ): void {
    this.taskState = newState;
    let message: Message | undefined;

    if (messageText) {
      message = this._createTextMessage(messageText);
    } else if (messageParts) {
      message = {
        kind: 'message',
        role: 'agent',
        parts: messageParts,
        messageId: uuidv4(),
        taskId: this.id,
        contextId: this.contextId,
      };
    }

    const event = this._createStatusUpdateEvent(
      this.taskState,
      coderAgentMessage,
      message,
      final,
      undefined,
      metadataError,
      traceId,
    );
    this.eventBus?.publish(event);
  }

  private _schedulerOutputUpdate(
    toolCallId: string,
    outputChunk: ToolLiveOutput,
  ): void {
    let outputAsText: string;
    if (typeof outputChunk === 'string') {
      outputAsText = outputChunk;
    } else if (isSubagentProgress(outputChunk)) {
      outputAsText = JSON.stringify(outputChunk);
    } else if (Array.isArray(outputChunk)) {
      const ansiOutput: AnsiOutput = outputChunk;
      outputAsText = ansiOutput
        .map((line: AnsiLine) =>
          line.map((token: AnsiToken) => token.text).join(''),
        )
        .join('\n');
    } else {
      outputAsText = String(outputChunk);
    }

    logger.info(
      '[Task] Scheduler output update for tool call ' +
        toolCallId +
        ': ' +
        outputAsText,
    );
    const artifact: Artifact = {
      artifactId: `tool-${toolCallId}-output`,
      parts: [
        {
          kind: 'text',
          text: outputAsText,
        } as Part,
      ],
    };
    const artifactEvent: TaskArtifactUpdateEvent = {
      kind: 'artifact-update',
      taskId: this.id,
      contextId: this.contextId,
      artifact,
      append: true,
      lastChunk: false,
    };
    this.eventBus?.publish(artifactEvent);
  }

  private messageBusListener?: (message: ToolCallsUpdateMessage) => void;

  private setupEventDrivenScheduler(): Scheduler {
    const loopContext: AgentLoopContext = this.config;
    const messageBus = loopContext.messageBus;
    const scheduler = new Scheduler({
      schedulerId: this.id,
      context: this.config,
      messageBus,
      getPreferredEditor: () => DEFAULT_GUI_EDITOR,
      cancelAllQueuedOnCancel: false,
    });

    this.messageBusListener = this.handleEventDrivenToolCallsUpdate.bind(this);
    messageBus.subscribe<ToolCallsUpdateMessage>(
      MessageBusType.TOOL_CALLS_UPDATE,
      this.messageBusListener,
    );

    return scheduler;
  }

  dispose(): void {
    if (this.messageBusListener) {
      const loopContext: AgentLoopContext = this.config;
      loopContext.messageBus.unsubscribe(
        MessageBusType.TOOL_CALLS_UPDATE,
        this.messageBusListener,
      );
      this.messageBusListener = undefined;
    }

    this.scheduler.dispose();
  }

  private handleEventDrivenToolCallsUpdate(
    event: ToolCallsUpdateMessage,
  ): void {
    if (
      event.type !== MessageBusType.TOOL_CALLS_UPDATE ||
      event.schedulerId !== this.id
    ) {
      return;
    }

    const toolCalls = event.toolCalls;

    const nonTerminalCalls = toolCalls.filter(
      (tc) =>
        tc.status !== CoreToolCallStatus.Success &&
        tc.status !== CoreToolCallStatus.Error &&
        tc.status !== CoreToolCallStatus.Cancelled,
    );
    let activeWaveOpen = true;
    nonTerminalCalls.forEach((tc, index) => {
      const callId = tc.request.callId;
      if (index === 0) {
        this.queuedToolCalls.delete(callId);
        activeWaveOpen = isParallelizable(tc.request);
      } else if (activeWaveOpen && isParallelizable(tc.request)) {
        this.queuedToolCalls.delete(callId);
      } else {
        activeWaveOpen = false;
        this.queuedToolCalls.add(callId);
      }
    });

    toolCalls.forEach((tc) => {
      this.handleEventDrivenToolCall(tc);
    });

    this.checkInputRequiredState();
  }

  private handleEventDrivenToolCall(tc: ToolCall): boolean {
    const callId = tc.request.callId;

    // Do not process events for tools that have already been finalized.
    // This prevents duplicate completions if the state manager emits a snapshot containing
    // already resolved tools whose IDs were removed from pendingToolCalls.
    if (
      this.processedToolCallIds.has(callId) ||
      this.completedToolCalls.some((c) => c.request.callId === callId)
    ) {
      return false;
    }

    const previousStatus = this.pendingToolCalls.get(callId);
    const previousOutcome = this.pendingOutcomes.get(callId);
    const hasChanged =
      previousStatus !== tc.status || previousOutcome !== tc.outcome;

    // Update outcome tracking
    this.pendingOutcomes.set(callId, tc.outcome);

    // 1. Handle Output
    if (tc.status === 'executing' && tc.liveOutput) {
      this._schedulerOutputUpdate(callId, tc.liveOutput);
    }

    // 2. Handle terminal states
    if (
      tc.status === 'success' ||
      tc.status === 'error' ||
      tc.status === 'cancelled'
    ) {
      this.toolsAlreadyConfirmed.delete(callId);
      this.pendingOutcomes.delete(callId);
      if (hasChanged) {
        logger.info(
          `[Task] Tool call ${callId} completed with status: ${tc.status}`,
        );
        this.completedToolCalls.push(tc);
        this._resolveToolCall(callId);
      }
    } else {
      // Keep track of pending tools
      this._registerToolCall(callId, tc.status);
    }

    // 3. Handle Confirmation Stash
    if (tc.status === 'awaiting_approval' && tc.confirmationDetails) {
      const details = tc.confirmationDetails;

      if (tc.correlationId) {
        this.pendingCorrelationIds.set(callId, tc.correlationId);
      }

      this.pendingToolConfirmationDetails.set(callId, {
        ...details,
        onConfirm: async () => {},
      } as ToolCallConfirmationDetails);
    }

    // 4. Publish Status Updates to A2A event bus
    if (hasChanged) {
      const coderAgentMessage: CoderAgentMessage =
        tc.status === 'awaiting_approval'
          ? { kind: CoderAgentEvent.ToolCallConfirmationEvent }
          : { kind: CoderAgentEvent.ToolCallUpdateEvent };

      const message = this.toolStatusMessage(tc, this.id, this.contextId);
      const statusUpdate = this._createStatusUpdateEvent(
        this.taskState,
        coderAgentMessage,
        message,
        false,
      );
      this.eventBus?.publish(statusUpdate);
    }

    return hasChanged;
  }

  private checkInputRequiredState(): void {
    if (this.isYoloMatch) {
      return;
    }

    // 6. Handle Input Required State
    let isAwaitingApproval = false;
    let isExecuting = false;

    for (const [callId, status] of this.pendingToolCalls.entries()) {
      if (
        status === CoreToolCallStatus.Executing ||
        this.toolsAlreadyConfirmed.has(callId) ||
        ((status === CoreToolCallStatus.Scheduled ||
          status === CoreToolCallStatus.Validating) &&
          !this.queuedToolCalls.has(callId))
      ) {
        isExecuting = true;
      } else if (status === CoreToolCallStatus.AwaitingApproval) {
        isAwaitingApproval = true;
      }
    }

    if (
      isAwaitingApproval &&
      !isExecuting &&
      !this.skipFinalTrueAfterInlineEdit
    ) {
      this.skipFinalTrueAfterInlineEdit = false;
      const wasAlreadyInputRequired = this.taskState === 'input-required';

      this.setTaskStateAndPublishUpdate(
        'input-required',
        { kind: CoderAgentEvent.StateChangeEvent },
        undefined,
        undefined,
        /*final*/ true,
      );

      // Unblock waitForPendingTools to correctly end the executor loop and release the HTTP response stream.
      // The IDE client will open a new stream with the confirmation reply.
      if (!wasAlreadyInputRequired) {
        this.toolUpdateEmitter.emit('update');
      }
    }
  }

  private _pickFields<
    T extends ToolCall | AnyDeclarativeTool,
    K extends UnionKeys<T>,
  >(from: T, ...fields: K[]): Partial<T> {
    const ret: Partial<T> = {};
    for (const field of fields) {
      if (field in from && from[field] !== undefined) {
        ret[field] = from[field];
      }
    }
    return ret;
  }

  private toolStatusMessage(
    tc: ToolCall,
    taskId: string,
    contextId: string,
  ): Message {
    const messageParts: Part[] = [];

    // Create a serializable version of the ToolCall (pick necessary
    // properties/avoid methods causing circular reference errors).
    // Type allows tool to be Partial<AnyDeclarativeTool> for serialization.
    const serializableToolCall: Partial<Omit<ToolCall, 'tool'>> & {
      tool?: Partial<AnyDeclarativeTool>;
    } = this._pickFields(
      tc,
      'request',
      'status',
      'confirmationDetails',
      'liveOutput',
      'response',
      'outcome',
    );

    // Map internal 'validating' status to 'scheduled' for the client
    if (serializableToolCall.status === CoreToolCallStatus.Validating) {
      serializableToolCall.status = CoreToolCallStatus.Scheduled;
    }

    if (tc.tool) {
      const toolFields = this._pickFields(
        tc.tool,
        'name',
        'displayName',
        'description',
        'kind',
        'isOutputMarkdown',
        'canUpdateOutput',
        'schema',
        'parameterSchema',
      );
      serializableToolCall.tool = toolFields;
    }

    messageParts.push({
      kind: 'data',
      data: serializableToolCall,
    } as Part);

    return {
      kind: 'message',
      role: 'agent',
      parts: messageParts,
      messageId: uuidv4(),
      taskId,
      contextId,
    };
  }

  private async getProposedContent(
    file_path: string,
    old_string: string,
    new_string: string,
  ): Promise<string> {
    // Validate path to prevent path traversal vulnerabilities
    const resolvedPath = path.resolve(this.config.getTargetDir(), file_path);
    const pathError = this.config.validatePathAccess(resolvedPath, 'read');
    if (pathError) {
      throw new Error(`Path validation failed: ${pathError}`);
    }

    try {
      const rawContent = await fs.readFile(resolvedPath, 'utf8');
      const hasCrlf = rawContent.includes('\r\n');
      const currentContent = rawContent.replace(/\r\n/g, '\n');
      const normalizedOldString = old_string.replace(/\r\n/g, '\n');
      const normalizedNewString = new_string.replace(/\r\n/g, '\n');
      const proposedContent = this._applyReplacement(
        currentContent,
        normalizedOldString,
        normalizedNewString,
        normalizedOldString === '' && currentContent === '',
      );
      return hasCrlf ? proposedContent.replace(/\n/g, '\r\n') : proposedContent;
    } catch (err) {
      if (!isNodeError(err) || err.code !== 'ENOENT') throw err;
      return '';
    }
  }

  private _applyReplacement(
    currentContent: string | null,
    oldString: string,
    newString: string,
    isNewFile: boolean,
  ): string {
    if (isNewFile) {
      return newString;
    }
    if (currentContent === null) {
      // Should not happen if not a new file, but defensively return empty or newString if oldString is also empty
      return oldString === '' ? newString : '';
    }
    // If oldString is empty and it's not a new file, do not modify the content.
    if (oldString === '' && !isNewFile) {
      return currentContent;
    }

    // Use intelligent replacement that handles $ sequences safely
    return safeLiteralReplace(currentContent, oldString, newString);
  }

  async scheduleToolCalls(
    requests: ToolCallRequestInfo[],
    abortSignal: AbortSignal,
  ): Promise<void> {
    if (requests.length === 0) {
      return;
    }

    // Set checkpoint file before any file modification tool executes
    const restorableToolCalls = requests.filter((request) =>
      EDIT_TOOL_NAMES.has(request.name),
    );

    if (
      restorableToolCalls.length > 0 &&
      this.config.getCheckpointingEnabled()
    ) {
      const gitService = await this.config.getGitService();
      if (gitService) {
        const { checkpointsToWrite, toolCallToCheckpointMap, errors } =
          await processRestorableToolCalls(
            restorableToolCalls,
            gitService,
            this.geminiClient,
          );

        if (errors.length > 0) {
          errors.forEach((error) => logger.error(error));
        }

        if (checkpointsToWrite.size > 0) {
          const checkpointDir =
            this.config.storage.getProjectTempCheckpointsDir();
          await fs.mkdir(checkpointDir, { recursive: true });
          for (const [fileName, content] of checkpointsToWrite) {
            const filePath = path.join(checkpointDir, fileName);
            await fs.writeFile(filePath, content);
          }
        }

        for (const request of requests) {
          const checkpoint = toolCallToCheckpointMap.get(request.callId);
          if (checkpoint) {
            request.checkpoint = checkpoint;
          }
        }
      }
    }

    const updatedRequests = await Promise.all(
      requests.map(async (request) => {
        if (
          request.name === 'replace' &&
          request.args &&
          !request.args['newContent'] &&
          request.args['file_path'] &&
          request.args['old_string'] &&
          request.args['new_string']
        ) {
          const filePath = request.args['file_path'];
          const oldString = request.args['old_string'];
          const newString = request.args['new_string'];
          if (
            typeof filePath === 'string' &&
            typeof oldString === 'string' &&
            typeof newString === 'string'
          ) {
            // Resolve and validate path to prevent path traversal (user-controlled file_path).
            const resolvedPath = path.resolve(
              this.config.getTargetDir(),
              filePath,
            );
            const pathError = this.config.validatePathAccess(
              resolvedPath,
              'read',
            );
            if (!pathError) {
              const newContent = await this.getProposedContent(
                resolvedPath,
                oldString,
                newString,
              );
              return { ...request, args: { ...request.args, newContent } };
            }
          }
        }
        return request;
      }),
    );

    logger.info(
      `[Task] Scheduling batch of ${updatedRequests.length} tool calls.`,
    );
    const stateChange: StateChange = {
      kind: CoderAgentEvent.StateChangeEvent,
    };
    this.setTaskStateAndPublishUpdate('working', stateChange);

    // Pre-register tools to ensure waitForPendingTools sees them as pending
    // before the async scheduler enqueues them and fires the event bus update.
    for (const req of updatedRequests) {
      if (!this.pendingToolCalls.has(req.callId)) {
        this._registerToolCall(req.callId, 'scheduled');
      }
    }

    // Fire and forget so we don't block the executor loop before waitForPendingTools can be called.
    // schedule() legitimately rejects (e.g. when the signal aborts while the
    // batch is queued), and an unhandled rejection would terminate the whole
    // server, so the rejection must be handled here.
    this.scheduler.schedule(updatedRequests, abortSignal).catch((error) => {
      if (abortSignal.aborted) {
        // Expected: the task was cancelled, and its own cancellation flow
        // handles cleanup.
        logger.info(
          `[Task] Tool scheduling cancelled: ${getErrorMessage(error)}`,
        );
        return;
      }
      logger.error('[Task] Failed to schedule tool calls:', error);
      // Don't leave the pre-registered calls pending, or waitForPendingTools
      // would wait forever for tools that will never run.
      this.cancelPendingTools(
        `Failed to schedule tool calls: ${getErrorMessage(error)}`,
      );
    });
  }

  async acceptAgentMessage(event: ServerGeminiStreamEvent): Promise<void> {
    const stateChange: StateChange = {
      kind: CoderAgentEvent.StateChangeEvent,
    };
    const traceId =
      'traceId' in event && event.traceId ? event.traceId : undefined;

    switch (event.type) {
      case GeminiEventType.Content:
        logger.info('[Task] Sending agent message content...');
        this._sendTextContent(event.value, traceId);
        break;
      case GeminiEventType.ToolCallRequest:
        // This is now handled by the agent loop, which collects all requests
        // and calls scheduleToolCalls once.
        logger.warn(
          '[Task] A single tool call request was passed to acceptAgentMessage. This should be handled in a batch by the agent. Ignoring.',
        );
        break;
      case GeminiEventType.ToolCallResponse:
        // This event type from ServerGeminiStreamEvent might be for when LLM *generates* a tool response part.
        // The actual execution result comes via user message.
        logger.info(
          '[Task] Received tool call response from LLM (part of generation):',
          event.value,
        );
        break;
      case GeminiEventType.ToolCallConfirmation:
        // This is when LLM requests confirmation, not when user provides it.
        logger.info(
          '[Task] Received tool call confirmation request from LLM:',
          event.value.request.callId,
        );
        this.pendingToolConfirmationDetails.set(
          event.value.request.callId,
          event.value.details,
        );
        // This will be handled by the scheduler and _schedulerToolCallsUpdate will set InputRequired if needed.
        // No direct state change here, scheduler drives it.
        break;
      case GeminiEventType.UserCancelled:
        logger.info('[Task] Received user cancelled event from LLM stream.');
        this.cancelPendingTools('User cancelled via LLM stream event');
        this.setTaskStateAndPublishUpdate(
          'input-required',
          stateChange,
          'Task cancelled by user',
          undefined,
          true,
          undefined,
          traceId,
        );
        break;
      case GeminiEventType.Thought:
        logger.info('[Task] Sending agent thought...');
        this._sendThought(event.value, traceId);
        break;
      case GeminiEventType.Citation:
        logger.info('[Task] Received citation from LLM stream.');
        this._sendCitation(event.value);
        break;
      case GeminiEventType.ChatCompressed:
        break;
      case GeminiEventType.Finished:
        logger.info(`[Task ${this.id}] Agent finished its turn.`);
        // Capture the usage metadata when the stream finishes
        if (
          event.value &&
          typeof event.value === 'object' &&
          'usageMetadata' in event.value &&
          event.value.usageMetadata
        ) {
          const incoming = event.value.usageMetadata as NonNullable<
            typeof this.usageMetadata
          >;
          const prev = this.usageMetadata;
          const sumOptional = (a?: number, b?: number): number | undefined =>
            a !== undefined || b !== undefined
              ? (a ?? 0) + (b ?? 0)
              : undefined;

          const promptTokenCount =
            incoming.promptTokenCount ?? prev?.promptTokenCount;
          const candidatesTokenCount = sumOptional(
            prev?.candidatesTokenCount,
            incoming.candidatesTokenCount,
          );
          const thoughtsTokenCount = sumOptional(
            prev?.thoughtsTokenCount,
            incoming.thoughtsTokenCount,
          );
          const toolUsePromptTokenCount = sumOptional(
            prev?.toolUsePromptTokenCount,
            incoming.toolUsePromptTokenCount,
          );
          const cachedContentTokenCount =
            incoming.cachedContentTokenCount ?? prev?.cachedContentTokenCount;

          const hasComponentCounts =
            promptTokenCount !== undefined ||
            candidatesTokenCount !== undefined ||
            thoughtsTokenCount !== undefined ||
            toolUsePromptTokenCount !== undefined;
          const computedTotal = hasComponentCounts
            ? (promptTokenCount ?? 0) +
              (candidatesTokenCount ?? 0) +
              (toolUsePromptTokenCount ?? 0) +
              (thoughtsTokenCount ?? 0)
            : undefined;
          const totalTokenCount =
            computedTotal !== undefined
              ? Math.max(computedTotal, incoming.totalTokenCount ?? 0)
              : (incoming.totalTokenCount ?? prev?.totalTokenCount);

          this.usageMetadata = {
            ...(promptTokenCount !== undefined && { promptTokenCount }),
            ...(candidatesTokenCount !== undefined && { candidatesTokenCount }),
            ...(totalTokenCount !== undefined && { totalTokenCount }),
            ...(cachedContentTokenCount !== undefined && {
              cachedContentTokenCount,
            }),
            ...(thoughtsTokenCount !== undefined && { thoughtsTokenCount }),
            ...(toolUsePromptTokenCount !== undefined && {
              toolUsePromptTokenCount,
            }),
          };
        }
        break;
      case GeminiEventType.ModelInfo:
        this.modelInfo = event.value;
        break;
      case GeminiEventType.Retry:
      case GeminiEventType.InvalidStream:
        // An invalid stream should trigger a retry, which requires no action from the user.
        break;
      case GeminiEventType.Error:
      default: {
        // Use type guard instead of unsafe type assertion
        let errorEvent: ServerGeminiErrorEvent | undefined;
        if (
          event.type === GeminiEventType.Error &&
          event.value &&
          typeof event.value === 'object' &&
          'error' in event.value
        ) {
          errorEvent = event;
        }
        const errorMessage = errorEvent?.value?.error
          ? getErrorMessage(errorEvent.value.error)
          : 'Unknown error from LLM stream';
        logger.error(
          '[Task] Received error event from LLM stream:',
          errorMessage,
        );

        let errMessage = `Unknown error from LLM stream: ${JSON.stringify(event)}`;
        if (errorEvent?.value?.error) {
          errMessage = parseAndFormatApiError(errorEvent.value.error);
        }
        this.cancelPendingTools(`LLM stream error: ${errorMessage}`);
        this.setTaskStateAndPublishUpdate(
          this.taskState,
          stateChange,
          `Agent Error, unknown agent message: ${errorMessage}`,
          undefined,
          false,
          errMessage,
          traceId,
        );
        break;
      }
    }
  }

  private async _handleToolConfirmationPart(part: Part): Promise<boolean> {
    if (
      part.kind !== 'data' ||
      !part.data ||
      // eslint-disable-next-line no-restricted-syntax
      typeof part.data['callId'] !== 'string' ||
      // eslint-disable-next-line no-restricted-syntax
      typeof part.data['outcome'] !== 'string'
    ) {
      return false;
    }
    if (!part.data['outcome']) {
      return false;
    }

    const callId = part.data['callId'];
    const outcomeString = part.data['outcome'];

    this.toolsAlreadyConfirmed.add(callId);
    this.toolUpdateEmitter.emit('update');

    let confirmationOutcome: ToolConfirmationOutcome | undefined;

    if (outcomeString === 'proceed_once') {
      confirmationOutcome = ToolConfirmationOutcome.ProceedOnce;
    } else if (outcomeString === 'cancel') {
      confirmationOutcome = ToolConfirmationOutcome.Cancel;
    } else if (outcomeString === 'proceed_always') {
      confirmationOutcome = ToolConfirmationOutcome.ProceedAlways;
    } else if (outcomeString === 'proceed_always_server') {
      confirmationOutcome = ToolConfirmationOutcome.ProceedAlwaysServer;
    } else if (outcomeString === 'proceed_always_tool') {
      confirmationOutcome = ToolConfirmationOutcome.ProceedAlwaysTool;
    } else if (outcomeString === 'proceed_always_and_save') {
      confirmationOutcome = ToolConfirmationOutcome.ProceedAlwaysAndSave;
    } else if (outcomeString === 'modify_with_editor') {
      confirmationOutcome = ToolConfirmationOutcome.ModifyWithEditor;
    } else {
      logger.warn(
        `[Task] Unknown tool confirmation outcome: "${outcomeString}" for callId: ${callId}`,
      );
      return false;
    }

    const confirmationDetails = this.pendingToolConfirmationDetails.get(callId);
    const correlationId = this.pendingCorrelationIds.get(callId);

    if (!confirmationDetails && !correlationId) {
      logger.warn(
        `[Task] Received tool confirmation for unknown or already processed callId: ${callId}`,
      );
      return false;
    }

    logger.info(
      `[Task] Handling tool confirmation for callId: ${callId} with outcome: ${outcomeString}`,
    );
    if (this.taskState === 'input-required') {
      this.setTaskStateAndPublishUpdate('working', {
        kind: CoderAgentEvent.StateChangeEvent,
      });
    }
    try {
      // Temporarily unset GCP environment variables so they do not leak into
      // tool calls.
      const gcpProject = process.env['GOOGLE_CLOUD_PROJECT'];
      const gcpProjectId = process.env['GOOGLE_CLOUD_PROJECT_ID'];
      const gcpCreds = process.env['GOOGLE_APPLICATION_CREDENTIALS'];
      try {
        delete process.env['GOOGLE_CLOUD_PROJECT'];
        delete process.env['GOOGLE_CLOUD_PROJECT_ID'];
        delete process.env['GOOGLE_APPLICATION_CREDENTIALS'];

        // This will trigger the scheduler to continue or cancel the specific tool.
        // The scheduler's onToolCallsUpdate will then reflect the new state (e.g., executing or cancelled).

        // If `edit` tool call, pass updated payload if present
        const newContent = part.data['newContent'];
        const payload =
          confirmationDetails?.type === 'edit' && typeof newContent === 'string'
            ? ({ newContent } as ToolConfirmationPayload)
            : undefined;
        this.skipFinalTrueAfterInlineEdit = !!payload;

        try {
          if (correlationId) {
            const loopContext: AgentLoopContext = this.config;
            await loopContext.messageBus.publish({
              type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
              correlationId,
              confirmed:
                confirmationOutcome !== ToolConfirmationOutcome.Cancel &&
                confirmationOutcome !==
                  ToolConfirmationOutcome.ModifyWithEditor,
              outcome: confirmationOutcome,
              payload,
            });
          } else if (confirmationDetails?.onConfirm) {
            // Fallback for legacy callback-based confirmation
            await confirmationDetails.onConfirm(confirmationOutcome, payload);
          }
        } finally {
          // Once confirmation payload is sent or callback finishes,
          // reset skipFinalTrueAfterInlineEdit so that external callers receive
          // their call has been completed.
          this.skipFinalTrueAfterInlineEdit = false;
        }
      } finally {
        if (gcpProject) {
          process.env['GOOGLE_CLOUD_PROJECT'] = gcpProject;
        }
        if (gcpProjectId) {
          process.env['GOOGLE_CLOUD_PROJECT_ID'] = gcpProjectId;
        }
        if (gcpCreds) {
          process.env['GOOGLE_APPLICATION_CREDENTIALS'] = gcpCreds;
        }
      }

      // Do not delete if modifying, a subsequent tool confirmation for the same
      // callId will be passed with ProceedOnce/Cancel/etc
      // Note !== ToolConfirmationOutcome.ModifyWithEditor does not work!
      if (confirmationOutcome !== 'modify_with_editor') {
        this.pendingToolConfirmationDetails.delete(callId);
        this.pendingCorrelationIds.delete(callId);
      }

      // If outcome is Cancel, scheduler should update status to 'cancelled', which then resolves the tool.
      // If ProceedOnce, scheduler updates to 'executing', then eventually 'success'/'error', which resolves.
      return true;
    } catch (error) {
      logger.error(
        `[Task] Error during tool confirmation for callId ${callId}:`,
        error,
      );
      // If confirming fails, we should probably mark this tool as failed
      this._resolveToolCall(callId); // Resolve it as it won't proceed.
      const errorMessageText =
        error instanceof Error
          ? error.message
          : `Error processing tool confirmation for ${callId}`;
      const message = this._createTextMessage(errorMessageText);
      const toolCallUpdate: ToolCallUpdate = {
        kind: CoderAgentEvent.ToolCallUpdateEvent,
      };
      const event = this._createStatusUpdateEvent(
        this.taskState,
        toolCallUpdate,
        message,
        false,
      );
      this.eventBus?.publish(event);
      return false;
    }
  }

  getAndClearCompletedTools(): CompletedToolCall[] {
    const tools = [...this.completedToolCalls];
    for (const tool of tools) {
      this.processedToolCallIds.add(tool.request.callId);
    }
    this.completedToolCalls = [];
    return tools;
  }

  addToolResponsesToHistory(completedTools: CompletedToolCall[]): void {
    logger.info(
      `[Task] Adding ${completedTools.length} tool responses to history without generating a new response.`,
    );
    const parts: genAiPart[] = [];
    for (const toolCall of completedTools) {
      const response = toolCall.response?.responseParts;
      if (!response) {
        continue;
      }
      if (Array.isArray(response)) {
        parts.push(...response);
      } else if (typeof response === 'string') {
        parts.push({ text: response });
      } else {
        parts.push(response);
      }
    }
    if (parts.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-floating-promises
      this.geminiClient.addHistory({
        role: 'user',
        parts,
      });
    }
  }

  async *sendCompletedToolsToLlm(
    completedToolCalls: CompletedToolCall[],
    aborted: AbortSignal,
  ): AsyncGenerator<ServerGeminiStreamEvent> {
    if (completedToolCalls.length === 0) {
      yield* (async function* () {})(); // Yield nothing
      return;
    }

    const llmParts: PartUnion[] = [];
    logger.info(
      `[Task] Feeding ${completedToolCalls.length} tool responses to LLM.`,
    );
    for (const completedToolCall of completedToolCalls) {
      logger.info(
        `[Task] Adding tool response for "${completedToolCall.request.name}" (callId: ${completedToolCall.request.callId}) to LLM input.`,
      );
      const responseParts = completedToolCall.response.responseParts;
      if (Array.isArray(responseParts)) {
        llmParts.push(...responseParts);
      } else {
        llmParts.push(responseParts);
      }
    }

    logger.info('[Task] Sending new parts to agent.');
    const stateChange: StateChange = {
      kind: CoderAgentEvent.StateChangeEvent,
    };
    // Set task state to working as we are about to call LLM
    this.setTaskStateAndPublishUpdate('working', stateChange);
    this.currentAgentMessageId = uuidv4();
    yield* this.geminiClient.sendMessageStream(
      llmParts,
      aborted,
      completedToolCalls[0]?.request.prompt_id ?? '',
    );
  }

  async *acceptUserMessage(
    requestContext: RequestContext,
    aborted: AbortSignal,
  ): AsyncGenerator<ServerGeminiStreamEvent> {
    // Clear any stale cancellation error from a previous aborted execution loop
    this.cancellationError = undefined;

    const userMessage = requestContext.userMessage;
    const llmParts: PartUnion[] = [];
    let anyConfirmationHandled = false;
    let hasContentForLlm = false;

    for (const part of userMessage.parts) {
      const confirmationHandled = await this._handleToolConfirmationPart(part);
      if (confirmationHandled) {
        anyConfirmationHandled = true;
        // If a confirmation was handled, the scheduler will now run the tool (or cancel it).
        // We don't send anything to the LLM for this part.
        // The subsequent tool execution will eventually lead to resolveToolCall.
        continue;
      }

      if (part.kind === 'text') {
        llmParts.push({ text: part.text });
        hasContentForLlm = true;
      }
    }

    if (hasContentForLlm) {
      this.currentPromptId =
        this.config.getSessionId() + '########' + this.promptCount++;
      this.currentAgentMessageId = uuidv4();
      logger.info('[Task] Sending new parts to LLM.');
      const stateChange: StateChange = {
        kind: CoderAgentEvent.StateChangeEvent,
      };
      // Set task state to working as we are about to call LLM
      this.setTaskStateAndPublishUpdate('working', stateChange);
      yield* this.geminiClient.sendMessageStream(
        llmParts,
        aborted,
        this.currentPromptId,
      );
    } else if (anyConfirmationHandled) {
      logger.info(
        '[Task] User message only contained tool confirmations. Scheduler is active. No new input for LLM this turn.',
      );
      // Ensure task state reflects that scheduler might be working due to confirmation.
      // If scheduler is active, it will emit its own status updates.
      // If all pending tools were just confirmed, waitForPendingTools will handle the wait.
      // If some tools are still pending approval, scheduler would have set InputRequired.
      // If not, and no new text, we are just waiting.
      if (
        this.pendingToolCalls.size > 0 &&
        this.taskState !== 'input-required' &&
        this.taskState !== 'working'
      ) {
        const stateChange: StateChange = {
          kind: CoderAgentEvent.StateChangeEvent,
        };
        this.setTaskStateAndPublishUpdate('working', stateChange); // Reflect potential background activity
      }
      yield* (async function* () {})(); // Yield nothing
    } else {
      logger.info(
        '[Task] No relevant parts in user message for LLM interaction or tool confirmation.',
      );
      // If there's no new text and no confirmations, and no pending tools,
      // it implies we might need to signal input required if nothing else is happening.
      // However, the agent.ts will make this determination after waitForPendingTools.
      yield* (async function* () {})(); // Yield nothing
    }
  }

  _sendTextContent(content: string, traceId?: string): void {
    if (content === '') {
      return;
    }
    const message = this._createTextMessage(content);
    const textContent: TextContent = {
      kind: CoderAgentEvent.TextContentEvent,
    };
    this.eventBus?.publish(
      this._createStatusUpdateEvent(
        this.taskState,
        textContent,
        message,
        false,
        undefined,
        undefined,
        traceId,
      ),
    );
  }

  _sendThought(content: ThoughtSummary, traceId?: string): void {
    if (!content.subject && !content.description) {
      return;
    }
    logger.info('[Task] Sending thought to event bus.');
    const message: Message = {
      kind: 'message',
      role: 'agent',
      parts: [
        {
          kind: 'data',
          data: content,
        } as Part,
      ],
      messageId: this.currentAgentMessageId,
      taskId: this.id,
      contextId: this.contextId,
    };
    const thought: Thought = {
      kind: CoderAgentEvent.ThoughtEvent,
    };
    this.eventBus?.publish(
      this._createStatusUpdateEvent(
        this.taskState,
        thought,
        message,
        false,
        undefined,
        undefined,
        traceId,
      ),
    );
  }

  _sendCitation(citation: string) {
    if (!citation || citation.trim() === '') {
      return;
    }
    logger.info('[Task] Sending citation to event bus.');
    const message = this._createTextMessage(citation);
    const citationEvent: Citation = {
      kind: CoderAgentEvent.CitationEvent,
    };
    this.eventBus?.publish(
      this._createStatusUpdateEvent(this.taskState, citationEvent, message),
    );
  }
}
