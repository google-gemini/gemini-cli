/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type AgentLoopContext,
  Config,
  type ConfigParameters,
  AuthType,
  PREVIEW_GEMINI_MODEL_AUTO,
  GeminiEventType,
  type ToolCallRequestInfo,
  type ServerGeminiStreamEvent,
  type GeminiClient,
  type Content,
  scheduleAgentTools,
  getAuthTypeFromEnv,
  type ToolRegistry,
  loadSkillsFromDir,
  ActivateSkillTool,
  type ResumedSessionData,
  PolicyDecision,
} from '@google/gemini-cli-core';

import { type Tool, SdkTool } from './tool.js';
import { SdkAgentFilesystem } from './fs.js';
import { SdkAgentShell } from './shell.js';
import type {
  SessionContext,
  GeminiCliAgentOptions,
  SystemInstructions,
} from './types.js';
import type { SkillReference } from './skills.js';
import type { GeminiCliAgent } from './agent.js';

/**
 * Represents an interactive conversation session with a Gemini CLI agent.
 *
 * A session manages the conversation lifecycle: initialization, sending messages
 * via streaming, handling tool calls, and maintaining conversation history.
 *
 * Create a session via {@link GeminiCliAgent.session} or resume one with
 * {@link GeminiCliAgent.resumeSession}.
 *
 * A session owns process-wide core resources once it is initialized. Call
 * {@link close} when you are done with it.
 */
export class GeminiCliSession {
  private config: Config | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly tools: Array<Tool<any>>;
  private readonly skillRefs: SkillReference[];
  private readonly instructions: SystemInstructions | undefined;
  private client: GeminiClient | undefined;
  private initialized = false;
  private closed = false;
  private initializationPromise: Promise<void> | undefined;

  constructor(
    private readonly options: GeminiCliAgentOptions,
    private readonly sessionId: string,
    private readonly agent: GeminiCliAgent,
    private readonly resumedData?: ResumedSessionData,
  ) {
    this.instructions = options.instructions;
    this.tools = options.tools || [];
    this.skillRefs = options.skills || [];

    if (
      this.instructions &&
      typeof this.instructions !== 'string' &&
      typeof this.instructions !== 'function'
    ) {
      throw new Error('Instructions must be a string or a function.');
    }
  }

  /**
   * Build the core configuration owned by this session.
   *
   * Construction is deferred until {@link initialize} because the core Config
   * creates a GeminiClient, which registers process-wide event listeners.
   */
  private buildConfig(): Config {
    const cwd = this.options.cwd || process.cwd();
    const initialMemory =
      typeof this.instructions === 'string' ? this.instructions : '';

    const configParams: ConfigParameters = {
      sessionId: this.sessionId,
      targetDir: cwd,
      cwd,
      debugMode: this.options.debug ?? false,
      model: this.options.model || PREVIEW_GEMINI_MODEL_AUTO,
      userMemory: initialMemory,
      // Minimal config
      enableHooks: false,
      mcpEnabled: false,
      extensionsEnabled: false,
      recordResponses: this.options.recordResponses,
      fakeResponses: this.options.fakeResponses,
      skillsSupport: true,
      adminSkillsEnabled: true,
      policyEngineConfig: {
        // TODO: Revisit this default when we have a mechanism for wiring up approvals
        defaultDecision: PolicyDecision.ALLOW,
      },
    };

    return new Config(configParams);
  }

  /**
   * The unique identifier for this session.
   */
  get id(): string {
    return this.sessionId;
  }

  /**
   * Initialize the session by setting up authentication, loading skills,
   * and registering tools. Must be called before {@link sendStream}.
   *
   * This method is idempotent — calling it multiple times has no effect
   * after the first successful initialization, and concurrent calls share a
   * single initialization. It creates the core configuration owned by the
   * session, so unused sessions do not register process-wide event listeners.
   */
  async initialize(): Promise<void> {
    if (this.closed) {
      throw new Error('Cannot initialize a closed session.');
    }
    if (this.initialized) return;

    if (!this.initializationPromise) {
      this.initializationPromise = this.initializeOnce().finally(() => {
        this.initializationPromise = undefined;
      });
    }
    await this.initializationPromise;
  }

  private async initializeOnce(): Promise<void> {
    const config = this.buildConfig();
    this.config = config;

    try {
      const authType = getAuthTypeFromEnv() || AuthType.COMPUTE_ADC;

      await config.refreshAuth(authType);
      await config.initialize();

      // Load additional skills from options
      if (this.skillRefs.length > 0) {
        const skillManager = config.getSkillManager();

        const loadPromises = this.skillRefs.map(async (ref) => {
          try {
            if (ref.type === 'dir') {
              return await loadSkillsFromDir(ref.path);
            }
          } catch (e) {
            // TODO: refactor this to use a proper logger interface
            // eslint-disable-next-line no-console
            console.error(`Failed to load skills from ${ref.path}:`, e);
          }
          return [];
        });

        const loadedSkills = (await Promise.all(loadPromises)).flat();

        if (loadedSkills.length > 0) {
          skillManager.addSkills(loadedSkills);
        }
      }

      // Re-register ActivateSkillTool if we have skills
      const skillManager = config.getSkillManager();
      if (skillManager.getSkills().length > 0) {
        const loopContext: AgentLoopContext = config;
        const registry = loopContext.toolRegistry;
        const toolName = ActivateSkillTool.Name;
        if (registry.getTool(toolName)) {
          registry.unregisterTool(toolName);
        }
        registry.registerTool(
          new ActivateSkillTool(config, loopContext.messageBus),
        );
      }

      // Register tools
      const loopContext2: AgentLoopContext = config;
      const registry = loopContext2.toolRegistry;
      const messageBus = loopContext2.messageBus;

      for (const toolDef of this.tools) {
        const sdkTool = new SdkTool(toolDef, messageBus, this.agent, undefined);
        registry.registerTool(sdkTool);
      }

      this.client = loopContext2.geminiClient;

      if (this.resumedData) {
        const history: Content[] = this.resumedData.conversation.messages.map(
          (m) => {
            const role = m.type === 'gemini' ? 'model' : 'user';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            let parts: any[] = [];
            if (Array.isArray(m.content)) {
              parts = m.content;
            } else if (m.content) {
              parts = [{ text: String(m.content) }];
            }
            return { role, parts };
          },
        );
        await this.client.resumeChat(history, this.resumedData);
      }

      this.initialized = true;
    } catch (error) {
      // A partially initialized Config already owns process-wide listeners.
      // Release them before surfacing the failure so a failed initialize()
      // cannot leak resources even if the caller never calls close().
      this.config = undefined;
      this.client = undefined;
      this.initialized = false;
      try {
        await config.dispose();
      } catch {
        // Keep the original initialization error if cleanup also fails.
      }
      throw error;
    }
  }

  /**
   * Release the resources owned by this session.
   *
   * Disposes the core configuration created by {@link initialize}, which
   * removes its process-wide event listeners and stops any background
   * services it owns. This method is idempotent, is safe to call before
   * {@link initialize}, and leaves the session closed: later calls to
   * {@link initialize} or {@link sendStream} throw.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.initializationPromise) {
      try {
        await this.initializationPromise;
      } catch {
        // initialize() already released its partial configuration.
      }
    }

    const config = this.config;
    this.config = undefined;
    this.client = undefined;
    this.initialized = false;

    if (config) {
      await config.dispose();
    }
  }

  /**
   * Send a prompt to the model and yield streaming events as they arrive.
   *
   * Handles the full agentic loop: sends the user prompt, streams model
   * responses, executes any tool calls the model requests, and continues
   * the loop until the model produces a final response with no tool calls.
   *
   * @param prompt - The user message to send.
   * @param signal - Optional {@link AbortSignal} to cancel the stream.
   * @yields {@link ServerGeminiStreamEvent} events as they are received from
   *   the model.
   *
   * @example
   * ```typescript
   * for await (const event of session.sendStream('Explain this code')) {
   *   if (event.type === GeminiEventType.ModelResponse) {
   *     process.stdout.write(event.value);
   *   }
   * }
   * ```
   */
  async *sendStream(
    prompt: string,
    signal?: AbortSignal,
  ): AsyncGenerator<ServerGeminiStreamEvent> {
    if (!this.initialized || !this.client) {
      await this.initialize();
    }
    const client = this.client;
    const config = this.config;
    if (!client || !config) {
      throw new Error('Session is not initialized.');
    }
    const abortSignal = signal ?? new AbortController().signal;
    const sessionId = config.getSessionId();

    const fs = new SdkAgentFilesystem(config);
    const shell = new SdkAgentShell(config);

    let request: Parameters<GeminiClient['sendMessageStream']>[0] = [
      { text: prompt },
    ];

    while (true) {
      if (typeof this.instructions === 'function') {
        const context: SessionContext = {
          sessionId,
          transcript: client.getHistory(),
          cwd: config.getWorkingDir(),
          timestamp: new Date().toISOString(),
          fs,
          shell,
          agent: this.agent,
          session: this,
        };
        const newInstructions = await this.instructions(context);
        config.setUserMemory(newInstructions);
        client.updateSystemInstruction();
      }

      const stream = client.sendMessageStream(request, abortSignal, sessionId);

      const toolCallsToSchedule: ToolCallRequestInfo[] = [];

      for await (const event of stream) {
        yield event;
        if (event.type === GeminiEventType.ToolCallRequest) {
          const toolCall = event.value;
          let args = toolCall.args;
          if (typeof args === 'string') {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            args = JSON.parse(args);
          }
          toolCallsToSchedule.push({
            ...toolCall,
            args,
            isClientInitiated: false,
            prompt_id: sessionId,
          });
        }
      }

      if (toolCallsToSchedule.length === 0) {
        break;
      }

      const transcript: readonly Content[] = client.getHistory();
      const context: SessionContext = {
        sessionId,
        transcript,
        cwd: config.getWorkingDir(),
        timestamp: new Date().toISOString(),
        fs,
        shell,
        agent: this.agent,
        session: this,
      };

      const loopContext: AgentLoopContext = config;
      const originalRegistry = loopContext.toolRegistry;
      const scopedRegistry: ToolRegistry = originalRegistry.clone();
      const originalGetTool = scopedRegistry.getTool.bind(scopedRegistry);
      scopedRegistry.getTool = (name: string) => {
        const tool = originalGetTool(name);
        if (tool instanceof SdkTool) {
          return tool.bindContext(context);
        }
        return tool;
      };

      const completedCalls = await scheduleAgentTools(
        config,
        toolCallsToSchedule,
        {
          schedulerId: sessionId,
          toolRegistry: scopedRegistry,
          signal: abortSignal,
        },
      );

      const functionResponses = completedCalls.flatMap(
        (call) => call.response.responseParts,
      );

      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      request = functionResponses as unknown as Parameters<
        GeminiClient['sendMessageStream']
      >[0];
    }
  }
}
