/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type AgentLoopContext } from '../config/agent-loop-context.js';
import { reportError } from '../utils/errorReporting.js';
import { randomUUID } from 'node:crypto';
import { ApprovalMode } from '../policy/types.js';
import {
  GeminiChat,
  InvalidStreamError,
  StreamEventType,
} from '../core/geminiChat.js';
import {
  type Content,
  type Part,
  type FunctionCall,
  type FunctionDeclaration,
} from '@google/genai';
import { ToolRegistry } from '../tools/tool-registry.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import {
  type AnyDeclarativeTool,
  ToolConfirmationOutcome,
  Kind,
} from '../tools/tools.js';
import {
  DiscoveredMCPTool,
  isMcpToolName,
  parseMcpToolName,
  MCP_TOOL_PREFIX,
} from '../tools/mcp-tool.js';
import { CompressionStatus } from '../core/turn.js';
import {
  CoreToolCallStatus,
  type CompletedToolCall,
  type ToolCallRequestInfo,
} from '../scheduler/types.js';
import {
  ChatCompressionService,
  calculateHistoryByteSize,
  COLLAPSE_HISTORY_BYTE_THRESHOLD,
  COLLAPSE_MIN_RECLAIMABLE_BYTES,
  collapseOlderFunctionResponses,
  DEFAULT_COMPRESSION_TOKEN_THRESHOLD,
} from '../context/chatCompressionService.js';
import { MAX_STORED_TOOL_OUTPUT_BYTES } from '../utils/constants.js';
import {
  truncateFunctionResponsePart,
  truncateToolOutput,
} from '../utils/tool-utils.js';
import { getDirectoryContextString } from '../utils/environmentContext.js';
import { renderUserMemory, renderAgentSkills } from '../prompts/snippets.js';
import { promptIdContext } from '../utils/promptIdContext.js';
import {
  logAgentStart,
  logAgentFinish,
  logRecoveryAttempt,
} from '../telemetry/loggers.js';
import {
  AgentStartEvent,
  AgentFinishEvent,
  LlmRole,
  RecoveryAttemptEvent,
} from '../telemetry/types.js';
import {
  AgentTerminateMode,
  DEFAULT_QUERY_STRING,
  DEFAULT_MAX_TURNS,
  DEFAULT_MAX_TIME_MINUTES,
  MAX_AGENT_DEPTH,
  SubagentActivityErrorType,
  SUBAGENT_REJECTED_ERROR_PREFIX,
  SUBAGENT_CANCELLED_ERROR_MESSAGE,
  type AgentDefinition,
  type LocalAgentDefinition,
  type AgentInputs,
  type OutputObject,
  type SubagentActivityEvent,
} from './types.js';
import { getErrorMessage, isAbortError } from '../utils/errors.js';
import { formatSubagentErrorSummary, templateString } from './utils.js';
import { DEFAULT_GEMINI_MODEL, isAutoModel } from '../config/models.js';
import { tokenLimit } from '../core/tokenLimits.js';
import { estimateTokenCountSync } from '../utils/tokenCalculation.js';
import type { RoutingContext } from '../routing/routingStrategy.js';
import { LRUCache } from 'mnemonist';
import { parseThought } from '../utils/thoughtUtils.js';
import { type z } from 'zod';
import { debugLogger } from '../utils/debugLogger.js';
import { getModelConfigAlias } from './registry.js';
import { getVersion } from '../utils/version.js';
import { getToolCallContext } from '../utils/toolCallContext.js';
import { scheduleAgentTools } from './agent-scheduler.js';
import { DeadlineTimer } from '../utils/deadlineTimer.js';
import {
  formatUserHintsForModel,
  formatBackgroundCompletionForModel,
} from '../utils/fastAckHelper.js';
import type { InjectionSource } from '../config/injectionService.js';
import {
  createScopedWorkspaceContext,
  getWaitingForConfirmationCallback,
  getWorkspaceContextOverride,
  hasScopedAutoMemoryExtractionWriteAccess,
  hasScopedMemoryInboxAccess,
  runWithScopedAutoMemoryExtractionWriteAccess,
  runWithScopedMemoryInboxAccess,
  runWithScopedWorkspaceContext,
  runWithWaitingForConfirmationCallback,
} from '../config/scoped-config.js';
import { CompleteTaskTool } from '../tools/complete-task.js';
import {
  COMPLETE_TASK_TOOL_NAME,
  ACTIVATE_SKILL_TOOL_NAME,
  UPDATE_TOPIC_TOOL_NAME,
} from '../tools/definitions/base-declarations.js';
import { AGENT_TOOL_NAME } from '../tools/tool-names.js';

/** A callback function to report on agent activity. */
export type ActivityCallback = (activity: SubagentActivityEvent) => void;

const GRACE_PERIOD_MS = 60 * 1000; // 1 min

const RECOVERABLE_STREAM_ERRORS = new Set<InvalidStreamError['type']>([
  'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL',
  'THINKING_ONLY_RESPONSE',
  'NO_RESPONSE_TEXT',
  'NO_FINISH_REASON',
  'MAX_TOKENS_EXCEEDED',
]);

/** The possible outcomes of a single agent turn. */
type AgentTurnResult =
  | {
      status: 'continue';
      nextMessage: Content;
    }
  | {
      status: 'stop';
      terminateReason: AgentTerminateMode;
      finalResult: string | null;
    };

export function createUnauthorizedToolError(toolName: string): string {
  return `Unauthorized tool call: '${toolName}' is not available to this agent.`;
}

/**
 * Executes an agent loop based on an {@link AgentDefinition}.
 *
 * This executor runs the agent in a loop, calling tools until it calls the
 * mandatory `complete_task` tool to signal completion.
 */
export class LocalAgentExecutor<TOutput extends z.ZodTypeAny> {
  readonly definition: LocalAgentDefinition<TOutput>;

  readonly agentId: string;
  private readonly toolRegistry: ToolRegistry;
  private readonly promptRegistry: PromptRegistry;
  private readonly resourceRegistry: ResourceRegistry;
  private readonly context: AgentLoopContext;
  private readonly onActivity?: ActivityCallback;
  private readonly compressionService: ChatCompressionService;
  private readonly parentCallId?: string;
  private hasFailedCompressionAttempt = false;
  private lastResolvedModel?: string;
  private cache: LRUCache<string, string>;

  private get subagentScope(): string {
    return this.context.subagentScope
      ? `${this.context.subagentScope}/${this.definition.name}`
      : this.definition.name;
  }

  private get executionContext(): AgentLoopContext {
    return {
      config: this.context.config,
      promptId: this.agentId,
      parentSessionId: this.context.parentSessionId || this.context.promptId, // Always preserve the main agent session ID
      geminiClient: this.context.geminiClient,
      sandboxManager: this.context.sandboxManager,
      toolRegistry: this.toolRegistry,
      promptRegistry: this.promptRegistry,
      resourceRegistry: this.resourceRegistry,
      messageBus: this.toolRegistry.getMessageBus(),
      agentDepth: (this.context.agentDepth ?? 0) + 1,
      subagentScope: this.subagentScope,
    };
  }

  /**
   * Creates and validates a new `AgentExecutor` instance.
   *
   * This method ensures that all tools specified in the agent's definition are
   * safe for non-interactive use before creating the executor.
   *
   * @param definition The definition object for the agent.
   * @param context The execution context.
   * @param onActivity An optional callback to receive activity events.
   * @returns A promise that resolves to a new `LocalAgentExecutor` instance.
   */
  static async create<TOutput extends z.ZodTypeAny>(
    definition: LocalAgentDefinition<TOutput>,
    context: AgentLoopContext,
    onActivity?: ActivityCallback,
  ): Promise<LocalAgentExecutor<TOutput>> {
    const parentMessageBus = context.messageBus;

    // Create an override object to inject the subagent name into tool confirmation requests
    const subagentMessageBus = parentMessageBus.derive(definition.name);

    // Create isolated registries for this agent instance.
    const agentToolRegistry = new ToolRegistry(
      context.config,
      subagentMessageBus,
    );
    const agentPromptRegistry = new PromptRegistry();
    const agentResourceRegistry = new ResourceRegistry();

    if (definition.mcpServers) {
      const globalMcpManager = context.config.getMcpClientManager();
      if (globalMcpManager) {
        for (const [name, config] of Object.entries(definition.mcpServers)) {
          await globalMcpManager.maybeDiscoverMcpServer(name, config, {
            toolRegistry: agentToolRegistry,
            promptRegistry: agentPromptRegistry,
            resourceRegistry: agentResourceRegistry,
          });
        }
      }
    }

    const agentId = randomUUID();
    const parentToolRegistry = context.toolRegistry;

    const registerToolInstance = (tool: AnyDeclarativeTool) => {
      // Never clone raw Kind.Agent tools directly from the parent registry;
      // subagent access is granted explicitly via a depth-bounded scoped AgentTool.
      if (tool.kind === Kind.Agent) {
        return;
      }

      if (tool.name === UPDATE_TOPIC_TOOL_NAME) {
        return;
      }

      // Clone the tool, so it gets its own state and subagent messageBus
      const clonedTool = tool.clone(subagentMessageBus);
      agentToolRegistry.registerTool(clonedTool);
    };

    const registerNonAgentToolByName = (toolName: string): boolean => {
      // Handle global wildcard (non-agent tools only)
      if (toolName === '*') {
        for (const tool of parentToolRegistry.getAllTools()) {
          registerToolInstance(tool);
        }
        return true;
      }

      // Handle MCP wildcards
      if (isMcpToolName(toolName)) {
        if (toolName === `${MCP_TOOL_PREFIX}*`) {
          for (const tool of parentToolRegistry.getAllTools()) {
            if (tool instanceof DiscoveredMCPTool) {
              registerToolInstance(tool);
            }
          }
          return true;
        }

        const parsed = parseMcpToolName(toolName);
        if (parsed.serverName && parsed.toolName === '*') {
          for (const tool of parentToolRegistry.getToolsByServer(
            parsed.serverName,
          )) {
            registerToolInstance(tool);
          }
          return true;
        }
      }

      // If the tool is referenced by name, retrieve it from the parent
      // registry and register it with the agent's isolated registry.
      const tool = parentToolRegistry.getTool(toolName);
      if (tool && tool.kind !== Kind.Agent) {
        registerToolInstance(tool);
        return true;
      }

      // Tools discovered from inline definition.mcpServers already live in
      // agentToolRegistry; treat them as resolved to avoid false warnings.
      if (agentToolRegistry.getTool(toolName)) {
        return true;
      }

      return false;
    };

    const allowedAgentsMap = new Map<string, AgentDefinition>();
    let allowAllAgents = false;
    const agentRegistry = context.config.getAgentRegistry?.();

    if (definition.toolConfig) {
      for (const toolRef of definition.toolConfig.tools) {
        if (typeof toolRef === 'string') {
          if (toolRef === AGENT_TOOL_NAME) {
            allowAllAgents = true;
            continue;
          }

          if (registerNonAgentToolByName(toolRef)) {
            continue;
          }

          const targetAgent = agentRegistry?.getDefinition?.(toolRef);
          if (targetAgent) {
            allowedAgentsMap.set(targetAgent.name, targetAgent);
          } else {
            debugLogger.warn(
              `[LocalAgentExecutor] Tool or subagent "${toolRef}" referenced by "${definition.name}" was not found and will be skipped.`,
            );
          }
        } else if (
          typeof toolRef === 'object' &&
          'name' in toolRef &&
          'build' in toolRef
        ) {
          registerToolInstance(toolRef);
        }
        // Note: Raw `FunctionDeclaration` objects in the config don't need to be
        // registered; their schemas are passed directly to the model later.
      }
    } else {
      // If no tools are explicitly configured, default to all non-agent tools.
      // Omitting `tools` must never implicitly grant subagent invocation.
      for (const toolName of parentToolRegistry.getAllToolNames()) {
        registerNonAgentToolByName(toolName);
      }
    }

    const resolvedAllowedAgents = allowAllAgents
      ? (agentRegistry?.getAllDefinitions?.() ?? [])
      : Array.from(allowedAgentsMap.values());
    const currentAgentDepth = (context.agentDepth ?? 0) + 1;
    const subagentScope = context.subagentScope
      ? `${context.subagentScope}/${definition.name}`
      : definition.name;
    const coreTools = context.config.getCoreTools?.();
    const isAgentToolEnabledByCoreTools =
      !coreTools ||
      coreTools.some(
        (toolName) =>
          toolName === AGENT_TOOL_NAME ||
          toolName === 'AgentTool' ||
          toolName.startsWith(`${AGENT_TOOL_NAME}(`) ||
          toolName.startsWith('AgentTool('),
      );
    const excludedTools = context.config.getExcludeTools?.();
    const isAgentToolExcluded =
      excludedTools?.has(AGENT_TOOL_NAME) ||
      excludedTools?.has('AgentTool') ||
      false;
    const filteredAllowedAgents = excludedTools
      ? resolvedAllowedAgents.filter((agent) => !excludedTools.has(agent.name))
      : resolvedAllowedAgents;

    if (
      isAgentToolEnabledByCoreTools &&
      !isAgentToolExcluded &&
      filteredAllowedAgents.length > 0 &&
      currentAgentDepth < MAX_AGENT_DEPTH
    ) {
      // Dynamic import avoids a static module cycle:
      // local-executor -> agent-tool -> local-invocation -> local-executor.
      const { AgentTool } = await import('./agent-tool.js');
      // Nested subagents resolve their own declared tools from the session-level
      // toolRegistry (not this caller's restricted registry) so a coordinator
      // does not need to hold every tool of its specialists. The caller's
      // private inline mcpServers stay isolated in agentToolRegistry, while the
      // derived untrusted messageBus preserves subagent identity and policy checks.
      const nestedContext: AgentLoopContext = {
        config: context.config,
        promptId: agentId,
        parentSessionId: context.parentSessionId || context.promptId,
        toolRegistry: parentToolRegistry,
        promptRegistry: context.promptRegistry,
        resourceRegistry: context.resourceRegistry,
        messageBus: subagentMessageBus,
        geminiClient: context.geminiClient,
        sandboxManager: context.sandboxManager,
        agentDepth: currentAgentDepth,
        subagentScope,
      };
      agentToolRegistry.registerTool(
        new AgentTool(
          nestedContext,
          subagentMessageBus,
          undefined,
          filteredAllowedAgents,
        ),
      );
    }

    agentToolRegistry.sortTools();

    // Register the mandatory completion tool for this agent.
    agentToolRegistry.registerTool(
      new CompleteTaskTool(
        subagentMessageBus,
        definition.outputConfig,
        definition.processOutput,
      ),
    );

    // Get the parent tool call ID from context
    const toolContext = getToolCallContext();
    const parentCallId = toolContext?.callId;

    return new LocalAgentExecutor(
      definition,
      context,
      agentToolRegistry,
      agentPromptRegistry,
      agentResourceRegistry,
      onActivity,
      parentCallId,
      agentId,
    );
  }

  /**
   * Constructs a new AgentExecutor instance.
   *
   * @private This constructor is private. Use the static `create` method to
   * instantiate the class.
   */
  private constructor(
    definition: LocalAgentDefinition<TOutput>,
    context: AgentLoopContext,
    toolRegistry: ToolRegistry,
    promptRegistry: PromptRegistry,
    resourceRegistry: ResourceRegistry,
    onActivity?: ActivityCallback,
    parentCallId?: string,
    agentId: string = randomUUID(),
  ) {
    this.definition = definition;
    this.context = context;
    this.toolRegistry = toolRegistry;
    this.promptRegistry = promptRegistry;
    this.resourceRegistry = resourceRegistry;
    this.onActivity = onActivity;
    this.compressionService = new ChatCompressionService();
    this.parentCallId = parentCallId;
    this.cache = new LRUCache<string, string>(10);

    this.agentId = agentId;
  }

  /**
   * Executes a single turn of the agent's logic, from calling the model
   * to processing its response.
   *
   * @returns An {@link AgentTurnResult} object indicating whether to continue
   * or stop the agent loop.
   */
  private async executeTurn(
    chat: GeminiChat,
    currentMessage: Content,
    turnCounter: number,
    combinedSignal: AbortSignal,
    timeoutSignal: AbortSignal, // Pass the timeout controller's signal
    onWaitingForConfirmation?: (waiting: boolean) => void,
  ): Promise<AgentTurnResult> {
    const promptId = `${this.agentId}#${turnCounter}`;

    try {
      await this.tryCompressChat(chat, promptId, combinedSignal);
    } catch (error) {
      if (combinedSignal.aborted || isAbortError(error)) {
        throw error;
      }
      this.hasFailedCompressionAttempt = true;
      debugLogger.warn(
        `[LocalAgentExecutor] Chat compression failed for agent '${this.definition.name}', continuing without compression:`,
        error,
      );
    }

    // Allow the agent definition to modify history before the model call
    // (e.g., superseding stale tool outputs to reclaim context tokens).
    await this.definition.onBeforeTurn?.(chat, combinedSignal);

    const { functionCalls, modelToUse } = await promptIdContext.run(
      promptId,
      async () =>
        this.callModel(chat, currentMessage, combinedSignal, promptId),
    );

    if (combinedSignal.aborted) {
      const terminateReason = timeoutSignal.aborted
        ? AgentTerminateMode.TIMEOUT
        : AgentTerminateMode.ABORTED;
      return {
        status: 'stop',
        terminateReason,
        finalResult: null, // 'run' method will set the final timeout string
      };
    }

    // If the model stops calling tools without calling complete_task, it's an error.
    if (functionCalls.length === 0) {
      this.emitActivity('ERROR', {
        error: `Agent stopped calling tools but did not call '${COMPLETE_TASK_TOOL_NAME}' to finalize the session.`,
        context: 'protocol_violation',
        errorType: SubagentActivityErrorType.GENERIC,
      });
      return {
        status: 'stop',
        terminateReason: AgentTerminateMode.ERROR_NO_COMPLETE_TASK_CALL,
        finalResult: null,
      };
    }

    const { nextMessage, submittedOutput, taskCompleted, aborted } =
      await this.processFunctionCalls(
        chat,
        modelToUse,
        functionCalls,
        combinedSignal,
        promptId,
        onWaitingForConfirmation,
      );

    if (aborted) {
      return {
        status: 'stop',
        terminateReason: AgentTerminateMode.ABORTED,
        finalResult: null,
      };
    }

    if (taskCompleted) {
      const finalResult = submittedOutput ?? 'Task completed successfully.';
      return {
        status: 'stop',
        terminateReason: AgentTerminateMode.GOAL,
        finalResult,
      };
    }

    // Task is not complete, continue to the next turn.
    return {
      status: 'continue',
      nextMessage,
    };
  }

  /**
   * Generates a specific warning message for the agent's final turn.
   */
  private getFinalWarningMessage(
    reason:
      | AgentTerminateMode.TIMEOUT
      | AgentTerminateMode.MAX_TURNS
      | AgentTerminateMode.ERROR_NO_COMPLETE_TASK_CALL
      | AgentTerminateMode.ERROR,
    errorDetail?: string,
  ): string {
    let explanation = '';
    switch (reason) {
      case AgentTerminateMode.TIMEOUT:
        explanation = 'You have exceeded the time limit.';
        break;
      case AgentTerminateMode.MAX_TURNS:
        explanation = 'You have exceeded the maximum number of turns.';
        break;
      case AgentTerminateMode.ERROR_NO_COMPLETE_TASK_CALL:
        explanation = 'You have stopped calling tools without finishing.';
        break;
      case AgentTerminateMode.ERROR:
        explanation = errorDetail
          ? `Your previous turn failed due to a model stream error (${errorDetail}).`
          : 'Your previous turn encountered a recoverable error.';
        break;
      default:
        throw new Error(`Unknown terminate reason: ${reason}`);
    }
    return `${explanation} You have one final chance to complete the task with a short grace period. You MUST call \`${COMPLETE_TASK_TOOL_NAME}\` immediately with your best answer and explain that your investigation was interrupted. Do not call any other tools.`;
  }

  /**
   * Attempts a single, final recovery turn if the agent stops for a recoverable reason.
   * Gives the agent a grace period to call `complete_task`.
   *
   * @returns The final result string if recovery was successful, or `null` if it failed.
   */
  private async executeFinalWarningTurn(
    chat: GeminiChat,
    turnCounter: number,
    reason:
      | AgentTerminateMode.TIMEOUT
      | AgentTerminateMode.MAX_TURNS
      | AgentTerminateMode.ERROR_NO_COMPLETE_TASK_CALL
      | AgentTerminateMode.ERROR,
    externalSignal: AbortSignal, // The original signal passed to run()
    onWaitingForConfirmation?: (waiting: boolean) => void,
    errorDetail?: string,
  ): Promise<string | null> {
    this.emitActivity('THOUGHT_CHUNK', {
      text:
        reason === AgentTerminateMode.ERROR
          ? 'Recoverable stream error encountered. Attempting one final recovery turn with a grace period.'
          : `Execution limit reached (${reason}). Attempting one final recovery turn with a grace period.`,
    });

    const recoveryStartTime = Date.now();
    let success = false;

    const gracePeriodMs = GRACE_PERIOD_MS;
    const graceTimeoutController = new AbortController();
    const graceTimeoutId = setTimeout(
      () => graceTimeoutController.abort(new Error('Grace period timed out.')),
      gracePeriodMs,
    );

    try {
      const recoveryMessage: Content = {
        role: 'user',
        parts: [{ text: this.getFinalWarningMessage(reason, errorDetail) }],
      };

      // We monitor both the external signal and our new grace period timeout
      /* eslint-disable @typescript-eslint/no-unsafe-type-assertion */
      const combinedSignal = (
        AbortSignal as unknown as {
          any: (signals: AbortSignal[]) => AbortSignal;
        }
      ).any([externalSignal, graceTimeoutController.signal]);
      /* eslint-enable @typescript-eslint/no-unsafe-type-assertion */

      const turnResult = await this.executeTurn(
        chat,
        recoveryMessage,
        turnCounter, // This will be the "last" turn number
        combinedSignal,
        graceTimeoutController.signal, // Pass grace signal to identify a *grace* timeout
        onWaitingForConfirmation,
      );

      if (
        turnResult.status === 'stop' &&
        turnResult.terminateReason === AgentTerminateMode.GOAL
      ) {
        // Success!
        this.emitActivity('THOUGHT_CHUNK', {
          text: 'Graceful recovery succeeded.',
        });
        success = true;
        return turnResult.finalResult ?? 'Task completed during grace period.';
      }

      // Any other outcome (continue, error, non-GOAL stop) is a failure.
      this.emitActivity('ERROR', {
        error: `Graceful recovery attempt failed. Reason: ${turnResult.status}`,
        context: 'recovery_turn',
        errorType: SubagentActivityErrorType.GENERIC,
      });
      return null;
    } catch (error) {
      // This catch block will likely catch the 'Grace period timed out' error.
      this.emitActivity('ERROR', {
        error: `Graceful recovery attempt failed: ${formatSubagentErrorSummary(error)}`,
        context: 'recovery_turn',
        errorType: SubagentActivityErrorType.GENERIC,
      });
      return null;
    } finally {
      clearTimeout(graceTimeoutId);
      logRecoveryAttempt(
        this.context.config,
        new RecoveryAttemptEvent(
          this.agentId,
          this.definition.name,
          reason,
          Date.now() - recoveryStartTime,
          success,
          turnCounter,
        ),
      );
    }
  }

  /**
   * Runs the agent.
   *
   * @param inputs The validated input parameters for this invocation.
   * @param signal An `AbortSignal` for cancellation.
   * @returns A promise that resolves to the agent's final output.
   */
  async run(inputs: AgentInputs, signal: AbortSignal): Promise<OutputObject> {
    const runWithWorkspaceScope = () => {
      // If the agent definition declares additional workspace directories,
      // wrap execution in a scoped workspace context built from the un-scoped
      // base workspace (clearing any parent subagent's override first).
      const dirs = this.definition.workspaceDirectories;
      const hasParentWorkspaceOverride =
        getWorkspaceContextOverride() !== undefined;
      if (dirs && dirs.length > 0) {
        const baseCtx = hasParentWorkspaceOverride
          ? runWithScopedWorkspaceContext(undefined, () =>
              this.context.config.getWorkspaceContext(),
            )
          : this.context.config.getWorkspaceContext();
        const scopedCtx = createScopedWorkspaceContext(baseCtx, dirs);
        return runWithScopedWorkspaceContext(scopedCtx, () =>
          this.runInternal(inputs, signal),
        );
      }
      if (hasParentWorkspaceOverride) {
        return runWithScopedWorkspaceContext(undefined, () =>
          this.runInternal(inputs, signal),
        );
      }
      return this.runInternal(inputs, signal);
    };

    const runWithInboxScope = () => {
      if (this.definition.memoryInboxAccess) {
        return runWithScopedMemoryInboxAccess(runWithWorkspaceScope, true);
      }
      if (hasScopedMemoryInboxAccess()) {
        return runWithScopedMemoryInboxAccess(runWithWorkspaceScope, false);
      }
      return runWithWorkspaceScope();
    };

    if (this.definition.autoMemoryExtractionWriteAccess) {
      return runWithScopedAutoMemoryExtractionWriteAccess(
        runWithInboxScope,
        true,
      );
    }
    if (hasScopedAutoMemoryExtractionWriteAccess()) {
      return runWithScopedAutoMemoryExtractionWriteAccess(
        runWithInboxScope,
        false,
      );
    }

    return runWithInboxScope();
  }

  private async runInternal(
    inputs: AgentInputs,
    signal: AbortSignal,
  ): Promise<OutputObject> {
    const startTime = Date.now();
    let turnCounter = 0;
    let terminateReason: AgentTerminateMode = AgentTerminateMode.ERROR;
    let finalResult: string | null = null;
    let lastError: string | undefined;

    const maxTimeMinutes =
      this.definition.runConfig.maxTimeMinutes ?? DEFAULT_MAX_TIME_MINUTES;
    const maxTurns = this.definition.runConfig.maxTurns ?? DEFAULT_MAX_TURNS;

    const deadlineTimer = new DeadlineTimer(
      maxTimeMinutes * 60 * 1000,
      'Agent timed out.',
    );

    const parentOnWaitingForConfirmation = getWaitingForConfirmationCallback();
    // Ref-counted pause so parallel child waits never resume early, and nested
    // subagents propagate confirmation pauses up to ancestor deadline timers.
    let confirmationWaitCount = 0;
    const onWaitingForConfirmation = (waiting: boolean) => {
      if (waiting) {
        confirmationWaitCount += 1;
        if (confirmationWaitCount === 1) {
          deadlineTimer.pause();
          parentOnWaitingForConfirmation?.(true);
        }
      } else if (confirmationWaitCount > 0) {
        confirmationWaitCount -= 1;
        if (confirmationWaitCount === 0) {
          deadlineTimer.resume();
          parentOnWaitingForConfirmation?.(false);
        }
      }
    };

    // Combine the external signal with the internal timeout signal.
    /* eslint-disable @typescript-eslint/no-unsafe-type-assertion */
    const combinedSignal = (
      AbortSignal as unknown as { any: (signals: AbortSignal[]) => AbortSignal }
    ).any([signal, deadlineTimer.signal]);
    /* eslint-enable @typescript-eslint/no-unsafe-type-assertion */

    logAgentStart(
      this.context.config,
      new AgentStartEvent(this.agentId, this.definition.name),
    );

    let chat: GeminiChat | undefined;
    let tools: FunctionDeclaration[] | undefined;
    try {
      // Inject standard runtime context into inputs
      const augmentedInputs = {
        ...inputs,
        cliVersion: await getVersion(),
        activeModel: this.context.config.getActiveModel(),
        today: new Date().toLocaleDateString(),
      };

      tools = this.prepareToolsList();
      chat = await this.createChatObject(augmentedInputs, tools);
      const query = this.definition.promptConfig.query
        ? templateString(this.definition.promptConfig.query, augmentedInputs)
        : DEFAULT_QUERY_STRING;

      try {
        chat?.getChatRecordingService?.()?.saveSubagentMetadata?.({
          agentName: this.definition.name,
          parentSessionId: this.executionContext.parentSessionId,
          parentCallId: this.parentCallId,
          model: this.definition.modelConfig.model,
          objective: query,
        });
      } catch (error) {
        debugLogger.warn('Failed to save initial subagent metadata.', error);
      }

      const pendingHintsQueue: string[] = [];
      const pendingBgCompletionsQueue: string[] = [];
      const injectionListener = (text: string, source: InjectionSource) => {
        if (source === 'user_steering') {
          pendingHintsQueue.push(text);
        } else if (source === 'background_completion') {
          pendingBgCompletionsQueue.push(text);
        }
      };
      // Capture the index of the last hint before starting to avoid re-injecting old hints.
      // NOTE: Hints added AFTER this point will be broadcast to all currently running
      // local agents via the listener below.
      const startIndex =
        this.context.config.injectionService.getLatestInjectionIndex();
      this.context.config.injectionService.onInjection(injectionListener);

      try {
        const initialHints =
          this.context.config.injectionService.getInjectionsAfter(
            startIndex,
            'user_steering',
          );
        const formattedInitialHints = formatUserHintsForModel(initialHints);

        // Inject loaded memory files. Some background agents opt out of
        // extension memory while still retaining project session context.
        const environmentMemory =
          this.definition.includeExtensionContext === false
            ? this.context.config.getSessionMemory({
                includeExtensionContext: false,
              })
            : this.context.config.getSessionMemory();

        const initialParts: Part[] = [];
        if (environmentMemory) {
          initialParts.push({ text: environmentMemory });
        }
        if (formattedInitialHints) {
          initialParts.push({ text: formattedInitialHints });
        }
        initialParts.push({ text: query });

        let currentMessage: Content = {
          role: 'user',
          parts: initialParts,
        };

        while (true) {
          // Check for termination conditions like max turns.
          const reason = this.checkTermination(turnCounter, maxTurns);
          if (reason) {
            terminateReason = reason;
            break;
          }

          // Check for timeout or external abort.
          if (combinedSignal.aborted) {
            // Determine which signal caused the abort.
            terminateReason = deadlineTimer.signal.aborted
              ? AgentTerminateMode.TIMEOUT
              : AgentTerminateMode.ABORTED;
            break;
          }

          const turnResult = await this.executeTurn(
            chat,
            currentMessage,
            turnCounter++,
            combinedSignal,
            deadlineTimer.signal,
            onWaitingForConfirmation,
          );

          if (turnResult.status === 'stop') {
            terminateReason = turnResult.terminateReason;
            // Only set finalResult if the turn provided one (e.g., error or goal).
            if (turnResult.finalResult) {
              finalResult = turnResult.finalResult;
            }
            break; // Exit the loop for *any* stop reason.
          }

          // If status is 'continue', update message for the next loop
          currentMessage = turnResult.nextMessage;

          // Prepend inter-turn injections. User hints are unshifted first so
          // that bg completions (unshifted second) appear before them in the
          // final message — the model sees context before the user's reaction.
          if (pendingHintsQueue.length > 0) {
            const hintsToProcess = [...pendingHintsQueue];
            pendingHintsQueue.length = 0;
            const formattedHints = formatUserHintsForModel(hintsToProcess);
            if (formattedHints) {
              currentMessage.parts ??= [];
              currentMessage.parts.unshift({ text: formattedHints });
            }
          }

          if (pendingBgCompletionsQueue.length > 0) {
            const bgText = pendingBgCompletionsQueue.join('\n');
            pendingBgCompletionsQueue.length = 0;
            currentMessage.parts ??= [];
            currentMessage.parts.unshift({
              text: formatBackgroundCompletionForModel(bgText),
            });
          }
        }
      } finally {
        this.context.config.injectionService.offInjection(injectionListener);

        const globalMcpManager = this.context.config.getMcpClientManager();
        if (globalMcpManager) {
          globalMcpManager.removeRegistries({
            toolRegistry: this.toolRegistry,
            promptRegistry: this.promptRegistry,
            resourceRegistry: this.resourceRegistry,
          });
        }
      }

      // === UNIFIED RECOVERY BLOCK ===
      // Only attempt recovery if it's a known recoverable reason.
      // We don't recover from GOAL (already done) or ABORTED (user cancelled).
      if (
        terminateReason !== AgentTerminateMode.ERROR &&
        terminateReason !== AgentTerminateMode.ABORTED &&
        terminateReason !== AgentTerminateMode.GOAL
      ) {
        const recoveryResult = await this.executeFinalWarningTurn(
          chat,
          turnCounter, // Use current turnCounter for the recovery attempt
          terminateReason,
          signal, // Pass the external signal
          onWaitingForConfirmation,
        );

        if (recoveryResult !== null) {
          // Recovery Succeeded
          terminateReason = AgentTerminateMode.GOAL;
          finalResult = recoveryResult;
        } else {
          // Recovery Failed. Set the final error message based on the *original* reason.
          if (terminateReason === AgentTerminateMode.TIMEOUT) {
            finalResult = `Agent timed out after ${maxTimeMinutes} minutes.`;
            this.emitActivity('ERROR', {
              error: finalResult,
              context: 'timeout',
              errorType: SubagentActivityErrorType.GENERIC,
            });
          } else if (terminateReason === AgentTerminateMode.MAX_TURNS) {
            finalResult = `Agent reached max turns limit (${maxTurns}).`;
            this.emitActivity('ERROR', {
              error: finalResult,
              context: 'max_turns',
              errorType: SubagentActivityErrorType.GENERIC,
            });
          } else if (
            terminateReason === AgentTerminateMode.ERROR_NO_COMPLETE_TASK_CALL
          ) {
            // The finalResult was already set by executeTurn, but we re-emit just in case.
            finalResult =
              finalResult ||
              `Agent stopped calling tools but did not call '${COMPLETE_TASK_TOOL_NAME}'.`;
            this.emitActivity('ERROR', {
              error: finalResult,
              context: 'protocol_violation',
              errorType: SubagentActivityErrorType.GENERIC,
            });
          }
        }
      }

      if (terminateReason === AgentTerminateMode.GOAL) {
        // Save the session summary upon completion
        if (finalResult && chat) {
          try {
            const summary = this.getTruncatedSummary(finalResult);
            chat.getChatRecordingService()?.saveSummary(summary);
          } catch (error) {
            debugLogger.warn('Failed to save subagent session summary.', error);
          }
        }

        return {
          result: finalResult || 'Task completed.',
          terminate_reason: terminateReason,
          turn_count: turnCounter,
          duration_ms: Date.now() - startTime,
        };
      }

      return {
        result:
          finalResult || 'Agent execution was terminated before completion.',
        terminate_reason: terminateReason,
        turn_count: turnCounter,
        duration_ms: Date.now() - startTime,
      };
    } catch (error) {
      // Check if the error is an AbortError caused by our internal timeout.
      if (
        error instanceof Error &&
        error.name === 'AbortError' &&
        deadlineTimer.signal.aborted &&
        !signal.aborted // Ensure the external signal was not the cause
      ) {
        terminateReason = AgentTerminateMode.TIMEOUT;

        // Also use the unified recovery logic here
        if (chat && tools) {
          const recoveryResult = await this.executeFinalWarningTurn(
            chat,
            turnCounter, // Use current turnCounter
            AgentTerminateMode.TIMEOUT,
            signal,
            onWaitingForConfirmation,
          );

          if (recoveryResult !== null) {
            // Recovery Succeeded
            terminateReason = AgentTerminateMode.GOAL;
            finalResult = recoveryResult;

            // Save the session summary upon successful recovery
            try {
              const summary = this.getTruncatedSummary(finalResult);
              chat.getChatRecordingService()?.saveSummary(summary);
            } catch (summaryError) {
              debugLogger.warn(
                'Failed to save subagent session summary during recovery.',
                summaryError,
              );
            }

            return {
              result: finalResult,
              terminate_reason: terminateReason,
              turn_count: turnCounter,
              duration_ms: Date.now() - startTime,
            };
          }
        }

        // Recovery failed or wasn't possible
        finalResult = `Agent timed out after ${maxTimeMinutes} minutes.`;
        this.emitActivity('ERROR', {
          error: finalResult,
          context: 'timeout',
          errorType: SubagentActivityErrorType.GENERIC,
        });
        return {
          result: finalResult,
          terminate_reason: terminateReason,
          turn_count: turnCounter,
          duration_ms: Date.now() - startTime,
        };
      }

      if (
        error instanceof InvalidStreamError &&
        RECOVERABLE_STREAM_ERRORS.has(error.type) &&
        turnCounter > 1 &&
        !combinedSignal.aborted &&
        chat &&
        tools
      ) {
        const recoveryResult = await this.executeFinalWarningTurn(
          chat,
          turnCounter,
          AgentTerminateMode.ERROR,
          signal,
          onWaitingForConfirmation,
          error.message,
        );

        if (recoveryResult !== null) {
          terminateReason = AgentTerminateMode.GOAL;
          finalResult = recoveryResult;

          try {
            const summary = this.getTruncatedSummary(finalResult);
            chat.getChatRecordingService()?.saveSummary(summary);
          } catch (summaryError) {
            debugLogger.warn(
              'Failed to save subagent session summary during recovery.',
              summaryError,
            );
          }

          return {
            result: finalResult,
            terminate_reason: terminateReason,
            turn_count: turnCounter,
            duration_ms: Date.now() - startTime,
          };
        }

        if (signal.aborted) {
          terminateReason = AgentTerminateMode.ABORTED;
          const abortError = new Error('Operation cancelled by user');
          abortError.name = 'AbortError';
          throw abortError;
        }
      }

      lastError = formatSubagentErrorSummary(error);
      this.emitActivity('ERROR', {
        error: lastError,
        errorType: SubagentActivityErrorType.GENERIC,
      });
      throw error; // Re-throw other errors or external aborts.
    } finally {
      if (confirmationWaitCount > 0) {
        confirmationWaitCount = 0;
        parentOnWaitingForConfirmation?.(false);
      }
      deadlineTimer.abort();
      const durationMs = Date.now() - startTime;
      const recordedTerminateReason =
        terminateReason === AgentTerminateMode.ERROR && signal.aborted
          ? AgentTerminateMode.ABORTED
          : terminateReason;
      const recordedError =
        lastError ??
        (recordedTerminateReason !== AgentTerminateMode.GOAL &&
        recordedTerminateReason !== AgentTerminateMode.ABORTED &&
        finalResult
          ? finalResult
          : undefined);
      if (chat) {
        try {
          chat.getChatRecordingService?.()?.saveSubagentMetadata?.({
            model: this.lastResolvedModel ?? this.definition.modelConfig.model,
            terminateReason: recordedTerminateReason,
            ...(recordedError ? { error: recordedError } : {}),
            turnCount: turnCounter,
            durationMs,
          });
        } catch (error) {
          debugLogger.warn('Failed to save final subagent metadata.', error);
        }
      }
      logAgentFinish(
        this.context.config,
        new AgentFinishEvent(
          this.agentId,
          this.definition.name,
          durationMs,
          turnCounter,
          terminateReason,
        ),
      );
    }
  }

  private async tryCompressChat(
    chat: GeminiChat,
    prompt_id: string,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const model = this.definition.modelConfig.model ?? DEFAULT_GEMINI_MODEL;
    const threshold =
      (await this.context.config.getCompressionThreshold()) ??
      DEFAULT_COMPRESSION_TOKEN_THRESHOLD;
    const modelLimit = tokenLimit(model);

    const lastPromptTokenCount = chat.getLastPromptTokenCount();
    const currentHistory = chat.getHistory(false);
    const originalTokenCount =
      lastPromptTokenCount > 0
        ? lastPromptTokenCount
        : estimateTokenCountSync(currentHistory.flatMap((c) => c.parts || []));

    const isOverTokenThreshold = originalTokenCount >= threshold * modelLimit;

    // Only collapse older function responses when under context or memory pressure
    if (
      isOverTokenThreshold ||
      calculateHistoryByteSize(currentHistory) >=
        COLLAPSE_HISTORY_BYTE_THRESHOLD
    ) {
      const collapsedHistory = collapseOlderFunctionResponses(currentHistory, {
        minReclaimableBytes: isOverTokenThreshold
          ? 0
          : COLLAPSE_MIN_RECLAIMABLE_BYTES,
      });
      if (collapsedHistory !== currentHistory) {
        const existingTurns = chat.getHistoryTurns?.(false) ?? [];
        const turns = collapsedHistory.map((c, idx) => ({
          id: existingTurns[idx]?.id ?? randomUUID(),
          content: c,
        }));
        chat.setHistory(turns);
      }
    }

    const { newHistory, info } = await this.compressionService.compress(
      chat,
      prompt_id,
      false,
      model,
      this.context.config,
      this.hasFailedCompressionAttempt,
      abortSignal,
    );

    if (
      info.compressionStatus ===
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT
    ) {
      this.hasFailedCompressionAttempt = true;
    } else if (info.compressionStatus === CompressionStatus.COMPRESSED) {
      if (newHistory) {
        const existingTurns = chat.getHistoryTurns?.(false) ?? [];
        const turns = newHistory.map((c, idx) => ({
          id: existingTurns[idx]?.id ?? randomUUID(),
          content: c,
        }));
        chat.setHistory(turns);
        this.hasFailedCompressionAttempt = false;
      }
    } else if (info.compressionStatus === CompressionStatus.CONTENT_TRUNCATED) {
      if (newHistory) {
        const existingTurns = chat.getHistoryTurns?.(false) ?? [];
        const turns = newHistory.map((c, idx) => ({
          id: existingTurns[idx]?.id ?? randomUUID(),
          content: c,
        }));
        chat.setHistory(turns);
        // Do NOT reset hasFailedCompressionAttempt.
        // We only truncated content because summarization previously failed.
        // We want to keep avoiding expensive summarization calls.
      }
    }
  }

  /**
   * Calls the generative model with the current context and tools.
   *
   * @returns The model's response, including any tool calls or text.
   */
  private async callModel(
    chat: GeminiChat,
    message: Content,
    signal: AbortSignal,
    promptId: string,
  ): Promise<{
    functionCalls: FunctionCall[];
    textResponse: string;
    modelToUse: string;
  }> {
    const modelConfigAlias = getModelConfigAlias(this.definition);

    // Resolve the model config early to get the concrete model string (which may be `auto`).
    const resolvedConfig =
      this.context.config.modelConfigService.getResolvedConfig({
        model: modelConfigAlias,
        overrideScope: this.definition.name,
      });
    const requestedModel = resolvedConfig.model;

    let modelToUse: string | undefined;
    if (isAutoModel(requestedModel)) {
      modelToUse = this.cache.get('modelToUse');

      // If not cached, fetch from the router and cache the result.
      if (!modelToUse) {
        try {
          const routingContext: RoutingContext = {
            history: chat.getHistory(/*curated=*/ true),
            request: message.parts || [],
            signal,
            requestedModel,
          };
          const router = this.context.config.getModelRouterService();
          const decision = await router.route(routingContext);
          modelToUse = decision.model;
        } catch (error) {
          debugLogger.warn(`Error during model routing: ${error}`);
          modelToUse = DEFAULT_GEMINI_MODEL;
        }
        // Cache the result regardless of whether it succeeded or fell back
        this.cache.set('modelToUse', modelToUse);
      }
    } else {
      modelToUse = requestedModel;
    }
    this.lastResolvedModel = modelToUse;

    const role = LlmRole.SUBAGENT;

    const responseStream = await chat.sendMessageStream(
      {
        model: modelToUse,
        overrideScope: this.definition.name,
      },
      message.parts || [],
      promptId,
      signal,
      role,
    );

    const shouldDeduplicateFunctionCalls =
      this.context.config.isContextManagementEnabled?.() ?? false;
    const functionCalls: FunctionCall[] = [];
    const functionCallIndexById = new Map<string, number>();
    let textResponse = '';

    for await (const resp of responseStream) {
      if (signal.aborted) break;

      if (resp.type === StreamEventType.RETRY) {
        // Discard partial output and tool calls from the failed stream attempt
        // before the retry begins so stale calls do not corrupt chat history.
        functionCalls.length = 0;
        functionCallIndexById.clear();
        textResponse = '';
        continue;
      }

      if (resp.type === StreamEventType.CHUNK) {
        const chunk = resp.value;
        const parts = chunk.candidates?.[0]?.content?.parts;

        // Extract and emit any subject "thought" content from the model.
        const { subject } = parseThought(
          parts?.find((p) => p.thought)?.text || '',
        );
        if (subject) {
          this.emitActivity('THOUGHT_CHUNK', { text: subject });
        }

        // Collect any function calls requested by the model. When context
        // management is enabled, GeminiChat deduplicates calls by ID via
        // finalFunctionCallsMap, so mirror that here; in legacy mode,
        // GeminiChat retains all streamed calls without deduplication.
        if (chunk.functionCalls) {
          for (const fc of chunk.functionCalls) {
            if (shouldDeduplicateFunctionCalls && fc.id) {
              const existingIndex = functionCallIndexById.get(fc.id);
              if (existingIndex !== undefined) {
                functionCalls[existingIndex] = fc;
                continue;
              }
              functionCallIndexById.set(fc.id, functionCalls.length);
            }
            functionCalls.push(fc);
          }
        }

        // Handle text response (non-thought text)
        const text =
          parts
            ?.filter((p) => !p.thought && p.text)
            .map((p) => p.text)
            .join('') || '';

        if (text) {
          textResponse += text;
        }
      }
    }

    return { functionCalls, textResponse, modelToUse };
  }

  /** Initializes a `GeminiChat` instance for the agent run. */
  private async createChatObject(
    inputs: AgentInputs,
    tools: FunctionDeclaration[],
  ): Promise<GeminiChat> {
    const { promptConfig } = this.definition;

    if (!promptConfig.systemPrompt && !promptConfig.initialMessages) {
      throw new Error(
        'PromptConfig must define either `systemPrompt` or `initialMessages`.',
      );
    }

    const startHistory = this.applyTemplateToInitialMessages(
      promptConfig.initialMessages ?? [],
      inputs,
    );

    // Build system instruction from the templated prompt string.
    const systemInstruction = promptConfig.systemPrompt
      ? await this.buildSystemPrompt(inputs)
      : undefined;

    try {
      const chat = new GeminiChat(
        this.executionContext,
        systemInstruction,
        [{ functionDeclarations: tools }],
        startHistory,
        undefined,
        undefined,
      );
      await chat.initialize(undefined, 'subagent');
      return chat;
    } catch (e: unknown) {
      await reportError(
        e,
        `Error initializing Gemini chat for agent ${this.definition.name}.`,
        startHistory,
        'startChat',
      );
      // Re-throw as a more specific error after reporting.
      throw new Error(`Failed to create chat object: ${getErrorMessage(e)}`);
    }
  }

  /**
   * Executes function calls requested by the model and returns the results.
   *
   * @returns A new `Content` object for history, any submitted output, and completion status.
   */
  private async processFunctionCalls(
    chat: GeminiChat,
    model: string,
    functionCalls: FunctionCall[],
    signal: AbortSignal,
    promptId: string,
    onWaitingForConfirmation?: (waiting: boolean) => void,
  ): Promise<{
    nextMessage: Content;
    submittedOutput: string | null;
    taskCompleted: boolean;
    aborted: boolean;
  }> {
    const allowedToolNames = new Set(this.toolRegistry.getAllToolNames());

    let submittedOutput: string | null = null;
    let taskCompleted = false;
    let aborted = false;

    const toolRequests: ToolCallRequestInfo[] = [];
    // Map to keep track of tool name by callId for activity emission
    const toolNameMap = new Map<string, string>();
    // Synchronous results (like unauthorized calls)
    const syncResults = new Map<string, Part[]>();
    // Synchronous errored tool calls (parse errors / unauthorized calls) to persist in recording
    const syncErrorCalls: CompletedToolCall[] = [];

    for (const [index, functionCall] of functionCalls.entries()) {
      const callId = functionCall.id ?? `${promptId}-${index}`;
      const { args, error: parseError } = this.parseToolArguments(functionCall);

      if (parseError) {
        debugLogger.warn(`[LocalAgentExecutor] ${parseError}`);
        const fallbackName = functionCall.name?.trim() || 'generic_tool';

        const parseErrorParts: Part[] = [
          {
            functionResponse: {
              name: fallbackName,
              id: callId,
              response: { error: parseError },
            },
          },
        ];
        syncResults.set(callId, parseErrorParts);
        syncErrorCalls.push({
          status: CoreToolCallStatus.Error,
          request: {
            callId,
            name: fallbackName,
            args: {},
            isClientInitiated: false,
            prompt_id: promptId,
          },
          response: {
            callId,
            responseParts: parseErrorParts,
            resultDisplay: parseError,
            error: new Error(parseError),
            errorType: undefined,
          },
        });

        this.emitActivity('ERROR', {
          context: 'tool_call',
          name: fallbackName,
          callId,
          error: parseError,
          errorType: SubagentActivityErrorType.GENERIC,
        });
        continue;
      }

      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      const toolName = functionCall.name as string;

      let displayName = toolName;
      let description: string | undefined = undefined;

      try {
        const tool = this.toolRegistry.getTool(toolName);
        if (tool) {
          displayName = tool.displayName ?? toolName;
          const invocation = tool.build(args);
          description = invocation.getDescription();
        }
      } catch {
        // Ignore errors during formatting for activity emission
      }

      this.emitActivity('TOOL_CALL_START', {
        name: toolName,
        displayName,
        description,
        args,
        callId,
      });

      // Handle unauthorized tools
      if (!allowedToolNames.has(toolName)) {
        const error = createUnauthorizedToolError(toolName);
        debugLogger.warn(`[LocalAgentExecutor] Blocked call: ${error}`);

        const unauthorizedParts: Part[] = [
          {
            functionResponse: {
              name: toolName,
              id: callId,
              response: { error },
            },
          },
        ];
        syncResults.set(callId, unauthorizedParts);
        syncErrorCalls.push({
          status: CoreToolCallStatus.Error,
          request: {
            callId,
            name: toolName,
            args,
            isClientInitiated: false,
            prompt_id: promptId,
          },
          response: {
            callId,
            responseParts: unauthorizedParts,
            resultDisplay: error,
            error: new Error(error),
            errorType: undefined,
          },
        });

        this.emitActivity('ERROR', {
          context: 'tool_call_unauthorized',
          name: toolName,
          callId,
          error,
          errorType: SubagentActivityErrorType.GENERIC,
        });

        continue;
      }

      toolRequests.push({
        callId,
        name: toolName,
        args,
        isClientInitiated: false, // These are coming from the subagent (the "model")
        prompt_id: promptId,
      });
      toolNameMap.set(callId, toolName);
    }

    // Execute standard tool calls using the new scheduler
    if (toolRequests.length > 0) {
      let completedCalls: CompletedToolCall[];
      try {
        completedCalls = await runWithWaitingForConfirmationCallback(
          onWaitingForConfirmation,
          () =>
            scheduleAgentTools(this.context.config, toolRequests, {
              schedulerId: promptId,
              subagent: this.subagentScope,
              parentCallId: this.parentCallId,
              toolRegistry: this.toolRegistry,
              promptRegistry: this.promptRegistry,
              resourceRegistry: this.resourceRegistry,
              signal,
              onWaitingForConfirmation,
            }),
        );
      } catch (error) {
        if (syncErrorCalls.length > 0) {
          chat?.recordCompletedToolCalls(model, syncErrorCalls);
        }
        throw error;
      }

      // Truncate response parts and display results before recording to prevent unbounded memory growth
      for (const call of completedCalls) {
        const outputFile = call.response?.outputFile;
        if (call.response?.responseParts) {
          call.response.responseParts = call.response.responseParts.map((p) =>
            truncateFunctionResponsePart(
              p,
              MAX_STORED_TOOL_OUTPUT_BYTES,
              outputFile,
            ),
          );
        }
        if (
          typeof call.response?.resultDisplay === 'string' &&
          Buffer.byteLength(call.response.resultDisplay, 'utf8') >
            MAX_STORED_TOOL_OUTPUT_BYTES
        ) {
          call.response.resultDisplay = truncateToolOutput(
            call.response.resultDisplay,
            MAX_STORED_TOOL_OUTPUT_BYTES,
            outputFile,
          );
        }
      }

      // Record completed tool calls for persistent chat history
      chat?.recordCompletedToolCalls(model, [
        ...syncErrorCalls,
        ...completedCalls,
      ]);

      for (const call of completedCalls) {
        const toolName =
          toolNameMap.get(call.request.callId) || call.request.name;
        if (call.status === 'success') {
          this.emitActivity('TOOL_CALL_END', {
            name: toolName,
            id: call.request.callId,
            output: call.response.resultDisplay,
            data: call.response.data,
          });

          // Check if this was a completion tool call
          const isCompletionTool =
            call.request.name === COMPLETE_TASK_TOOL_NAME;
          const data = call.response.data;
          if (
            isCompletionTool &&
            !taskCompleted &&
            data?.['taskCompleted'] === true
          ) {
            taskCompleted = true;
            const output = data['submittedOutput'];
            if (typeof output === 'string') {
              submittedOutput = output;
            }
          }
        } else if (call.status === 'error') {
          this.emitActivity('ERROR', {
            context: 'tool_call',
            name: toolName,
            callId: call.request.callId,
            error: call.response.error?.message || 'Unknown error',
            errorType: SubagentActivityErrorType.GENERIC,
          });
        } else if (call.status === 'cancelled') {
          const isSoftRejection =
            call.outcome === ToolConfirmationOutcome.Cancel;

          if (isSoftRejection) {
            const error = `${SUBAGENT_REJECTED_ERROR_PREFIX} Please acknowledge this, rethink your strategy, and try a different approach. If you cannot proceed without the rejected operation, summarize the issue and use \`${COMPLETE_TASK_TOOL_NAME}\` to report your findings and the blocker.`;
            this.emitActivity('ERROR', {
              context: 'tool_call',
              name: toolName,
              callId: call.request.callId,
              error,
              errorType: SubagentActivityErrorType.REJECTED,
            });
            // Soft rejection: we do NOT set aborted=true, allowing the agent to rethink.

            // Provide the direct instruction to the model as the tool error response.
            syncResults.set(call.request.callId, [
              {
                functionResponse: {
                  name: toolName,
                  id: call.request.callId,
                  response: { error },
                },
              },
            ]);
            continue; // Skip the generic syncResults.set below
          } else {
            // Hard abort (Ctrl+C)
            this.emitActivity('ERROR', {
              context: 'tool_call',
              name: toolName,
              callId: call.request.callId,
              error: SUBAGENT_CANCELLED_ERROR_MESSAGE,
              errorType: SubagentActivityErrorType.CANCELLED,
            });
            aborted = true;
          }
        }

        // Add result to syncResults for other statuses (success, error, hard abort)
        syncResults.set(call.request.callId, call.response.responseParts);
      }
    } else if (syncErrorCalls.length > 0) {
      chat?.recordCompletedToolCalls(model, syncErrorCalls);
    }

    // Ensure at least one response per function call to satisfy the Gemini API protocol.
    const toolResponseParts: Part[] = [];
    for (const [index, functionCall] of functionCalls.entries()) {
      const callId = functionCall.id ?? `${promptId}-${index}`;
      const parts = syncResults.get(callId);

      if (parts && parts.length > 0) {
        for (const part of parts) {
          toolResponseParts.push(
            truncateFunctionResponsePart(part, MAX_STORED_TOOL_OUTPUT_BYTES),
          );
        }
        continue;
      }

      const isAborted = signal.aborted;
      const isTaskComplete =
        functionCall.name === COMPLETE_TASK_TOOL_NAME && taskCompleted;

      // Safely skip missing responses if the run was interrupted or the turn won't be sent back.
      if (isAborted || isTaskComplete) {
        continue;
      }

      throw new Error(
        `[LocalAgentExecutor] Critical System Failure: Tool execution result was lost/dropped by the scheduler for callId ${callId} (${functionCall.name}). This indicates an internal race condition or scheduler bug.`,
      );
    }

    return {
      nextMessage: { role: 'user', parts: toolResponseParts },
      submittedOutput,
      taskCompleted,
      aborted,
    };
  }

  /**
   * Prepares the list of tool function declarations to be sent to the model.
   */
  private prepareToolsList(): FunctionDeclaration[] {
    const toolsList: FunctionDeclaration[] = [];
    const { toolConfig } = this.definition;

    if (toolConfig) {
      for (const toolRef of toolConfig.tools) {
        if (typeof toolRef === 'object' && !('schema' in toolRef)) {
          // Raw `FunctionDeclaration` object.
          toolsList.push(toolRef);
        }
      }
    }
    // Add schemas from tools that were explicitly registered by name, wildcard, or instance.
    toolsList.push(
      ...this.toolRegistry.getFunctionDeclarations(
        this.definition.modelConfig.model,
      ),
    );

    return toolsList;
  }

  /** Builds the system prompt from the agent definition and inputs. */
  private async buildSystemPrompt(inputs: AgentInputs): Promise<string> {
    const { promptConfig } = this.definition;
    if (!promptConfig.systemPrompt) {
      return '';
    }

    // Inject user inputs into the prompt template.
    let finalPrompt = templateString(promptConfig.systemPrompt, inputs);

    // Inject skill SI if ACTIVATE_SKILL_TOOL_NAME is available to this agent.
    if (this.toolRegistry.getTool(ACTIVATE_SKILL_TOOL_NAME) !== undefined) {
      const skills = this.context.config.getSkillManager().getSkills();
      if (skills.length > 0) {
        const skillsPrompt = renderAgentSkills(
          skills.map((s) => ({
            name: s.name,
            description: s.description,
            location: s.location,
          })),
        );
        finalPrompt += `\n\n${skillsPrompt}`;
      }
    }

    // Append memory context if available.
    const systemMemory = this.context.config.getSystemInstructionMemory();
    if (systemMemory) {
      finalPrompt += `\n\n${renderUserMemory(systemMemory)}`;
    }

    // Append environment context (CWD and folder structure).
    const dirContext = await getDirectoryContextString(this.context.config);
    finalPrompt += `\n\n# Environment Context\n${dirContext}`;

    const approvalMode = this.context.config.getApprovalMode();
    if (approvalMode === ApprovalMode.PLAN) {
      const plansDir = this.context.config.storage.getPlansDir();
      finalPrompt += `\n\n# Execution Constraints\nYou are currently operating in Plan Mode. Your write tools are globally restricted to only modifying plan (.md) files in the plans directory: ${plansDir}/. Do not attempt to modify source code directly.`;
    }

    // Append standard rules for non-interactive execution.
    finalPrompt += `
Important Rules:
* You are running in a non-interactive mode. You CANNOT ask the user for input or clarification.
* Work systematically using available tools to complete your task.
* Always use absolute paths for file operations. Construct them using the provided "Environment Context".
* If a tool call is rejected by the user, acknowledge the rejection, rethink your strategy, and try a different approach. Do not repeatedly attempt the same rejected operation.`;

    if (this.definition.outputConfig) {
      finalPrompt += `
* When you have completed your task, you MUST call the \`${COMPLETE_TASK_TOOL_NAME}\` tool with your structured output.
* Do not call any other tools in the same turn as \`${COMPLETE_TASK_TOOL_NAME}\`.
* This is the ONLY way to complete your mission. If you stop calling tools without calling this, you have failed.`;
    } else {
      finalPrompt += `
* When you have completed your task, you MUST call the \`${COMPLETE_TASK_TOOL_NAME}\` tool.
* You MUST include your final findings in the "result" parameter. This is how you return the necessary results for the task to be marked complete.
* Ensure your findings are comprehensive and follow any specific formatting requirements provided in your instructions.
* Do not call any other tools in the same turn as \`${COMPLETE_TASK_TOOL_NAME}\`.
* This is the ONLY way to complete your mission. If you stop calling tools without calling this, you have failed.`;
    }

    return finalPrompt;
  }

  /**
   * Applies template strings to initial messages.
   *
   * @param initialMessages The initial messages from the prompt config.
   * @param inputs The validated input parameters for this invocation.
   * @returns A new array of `Content` with templated strings.
   */
  private applyTemplateToInitialMessages(
    initialMessages: Content[],
    inputs: AgentInputs,
  ): Content[] {
    return initialMessages.map((content) => {
      const newParts = (content.parts ?? []).map((part) => {
        if ('text' in part && part.text !== undefined) {
          return { text: templateString(part.text, inputs) };
        }
        return part;
      });
      return { ...content, parts: newParts };
    });
  }

  /**
   * Checks if the agent should terminate due to exceeding configured limits.
   *
   * @returns The reason for termination, or `null` if execution can continue.
   */
  private checkTermination(
    turnCounter: number,
    maxTurns: number,
  ): AgentTerminateMode | null {
    if (turnCounter >= maxTurns) {
      return AgentTerminateMode.MAX_TURNS;
    }

    return null;
  }

  /** Emits an activity event to the configured callback. */
  private emitActivity(
    type: SubagentActivityEvent['type'],
    data: Record<string, unknown>,
  ): void {
    if (this.onActivity) {
      const event: SubagentActivityEvent = {
        isSubagentActivityEvent: true,
        agentName: this.definition.name,
        type,
        data,
      };
      this.onActivity(event);
    }
  }

  /**
   * Truncates a string to 200 characters in a Unicode-safe way for session summaries.
   */
  private getTruncatedSummary(text: string): string {
    const chars = Array.from(text);
    if (chars.length <= 200) {
      return text;
    }
    return chars.slice(0, 197).join('') + '...';
  }

  /**
   * Parses the arguments for a tool call, handling both JSON strings and objects.
   */
  private parseToolArguments(functionCall: FunctionCall): {
    args: Record<string, unknown>;
    error?: string;
  } {
    if (!functionCall.name || functionCall.name.trim().length === 0) {
      return {
        args: {},
        error: 'Function call is missing a tool name.',
      };
    }

    const args: Record<string, unknown> = {};
    if (typeof functionCall.args === 'string') {
      try {
        const parsed: unknown = JSON.parse(functionCall.args);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          Object.assign(args, parsed);
        }
        return { args };
      } catch {
        return {
          args: {},
          error: `Failed to parse JSON arguments for tool "${functionCall.name}": ${functionCall.args}. Ensure you provide a valid JSON object.`,
        };
      }
    } else if (functionCall.args) {
      return { args: functionCall.args };
    }
    return { args: {} };
  }
}
