/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { Config } from '../config/config.js';
import {
  getRemoteAgentTargetUrl,
  type RemoteAgentDefinition,
} from './types.js';

export interface RemoteConversationState {
  contextId?: string;
  taskId?: string;
}

function resolveParentSessionId(context: AgentLoopContext): string {
  if (context.parentSessionId) {
    return context.parentSessionId;
  }
  if (typeof context.config.getSessionId === 'function') {
    return context.config.getSessionId() || '';
  }
  return '';
}

function buildConversationKey(
  context: AgentLoopContext,
  definition: RemoteAgentDefinition,
): string {
  const parentSessionId = resolveParentSessionId(context);
  const endpoint =
    getRemoteAgentTargetUrl(definition) ?? definition.agentCardJson ?? null;
  return JSON.stringify([parentSessionId, definition.name, endpoint]);
}

/**
 * Stores remote A2A conversation identifiers (`contextId`/`taskId`) scoped to
 * parent `Config`, parent session ID, agent name, and target endpoint.
 *
 * The outer `WeakMap<Config, ...>` ensures independent `Config` instances never
 * leak state across sessions and allows finished sessions to be garbage-collected.
 */
export class RemoteConversationStateStore {
  private readonly stateByConfig = new WeakMap<
    Config,
    Map<string, RemoteConversationState>
  >();

  get(
    context: AgentLoopContext,
    definition: RemoteAgentDefinition,
  ): RemoteConversationState | undefined {
    const stateMap = this.stateByConfig.get(context.config);
    if (!stateMap) {
      return undefined;
    }
    const state = stateMap.get(buildConversationKey(context, definition));
    return state ? { ...state } : undefined;
  }

  set(
    context: AgentLoopContext,
    definition: RemoteAgentDefinition,
    state: RemoteConversationState,
  ): void {
    const key = buildConversationKey(context, definition);
    if (state.contextId === undefined && state.taskId === undefined) {
      this.stateByConfig.get(context.config)?.delete(key);
      return;
    }
    let stateMap = this.stateByConfig.get(context.config);
    if (!stateMap) {
      stateMap = new Map();
      this.stateByConfig.set(context.config, stateMap);
    }
    stateMap.set(key, { ...state });
  }
}
