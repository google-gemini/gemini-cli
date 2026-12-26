/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { PromptProvider } from '../prompts/promptProvider.js';
import type { LocalAgentDefinition } from './types.js';

import { ApprovalMode } from '../policy/types.js';
import { AGENT_TOOL_NAME } from '../tools/tool-names.js';

const GeneralistAgentSchema = z.object({
  response: z.string().describe('The final response from the agent.'),
});

/**
 * A general-purpose AI agent with access to all tools.
 * It uses the same core system prompt as the main agent but in a non-interactive mode.
 */
export const GeneralistAgent = (
  context: AgentLoopContext,
): LocalAgentDefinition<typeof GeneralistAgentSchema> => ({
  kind: 'local',
  name: 'generalist',
  displayName: 'Generalist Agent',
  get description() {
    const baseDescription =
      'A general-purpose AI agent with access to all tools. Highly recommended for tasks that are turn-intensive or involve processing large amounts of data. Use this to keep the main session history lean and efficient. Excellent for: ';
    if (context.config.getApprovalMode() === ApprovalMode.PLAN) {
      return `${baseDescription}large-scale investigation and batch planning across multiple files.`;
    }
    return `${baseDescription}batch refactoring/error fixing across multiple files, running commands with high-volume output, and speculative investigations.`;
  },
  inputConfig: {
    inputSchema: {
      type: 'object',
      properties: {
        request: {
          type: 'string',
          description: 'The task or question for the generalist agent.',
        },
      },
      required: ['request'],
    },
  },
  outputConfig: {
    outputName: 'result',
    description: 'The final answer or results of the task.',
    schema: GeneralistAgentSchema,
  },
  modelConfig: {
    model: 'inherit',
  },
  get toolConfig() {
    // Exclude invoke_agent by default so generalist stays a leaf worker and
    // cannot enter unintended self-delegation loops via the core system prompt.
    const tools = context.toolRegistry
      .getAllToolNames()
      .filter((name) => name !== AGENT_TOOL_NAME);
    return {
      tools,
    };
  },
  get promptConfig() {
    // Suppress subagent delegation instructions to match the excluded
    // invoke_agent tool so generalist operates as a self-contained worker.
    return {
      systemPrompt: new PromptProvider().getCoreSystemPrompt(
        context,
        /*userMemory=*/ undefined,
        /*interactiveOverride=*/ false,
        /*topicUpdateNarrationOverride=*/ false,
        /*disableSubagents=*/ true,
      ),
      query: '${request}',
    };
  },
  runConfig: {
    maxTimeMinutes: 10,
    maxTurns: 20,
  },
});
