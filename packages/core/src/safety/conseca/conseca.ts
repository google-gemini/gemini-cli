/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InProcessChecker } from '../built-in.js';
import {
  SafetyCheckDecision,
  type SafetyCheckInput,
  type SafetyCheckResult,
} from '../protocol.js';

import {
  logConsecaPolicyGeneration,
  ConsecaPolicyGenerationEvent,
  logConsecaVerdict,
  ConsecaVerdictEvent,
} from '../../telemetry/index.js';
import { debugLogger } from '../../utils/debugLogger.js';
import type { Config } from '../../config/config.js';

import { generatePolicy } from './policy-generator.js';
import { enforcePolicy } from './policy-enforcer.js';
import type { SecurityPolicy } from './types.js';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';

interface PolicyCacheEntry {
  currentPolicy: SecurityPolicy | null;
  activeUserPrompt: string | null;
  activeTrustedContent: string | null;
  latestRequestId: number;
  inFlightPolicies: Map<string, Promise<SecurityPolicy | null>>;
}

export class ConsecaSafetyChecker implements InProcessChecker {
  private static instance: ConsecaSafetyChecker | undefined;
  private context: AgentLoopContext | null = null;
  private readonly contextCaches = new WeakMap<object, PolicyCacheEntry>();

  /**
   * Private constructor to enforce singleton pattern.
   * Use `getInstance()` to access the instance.
   */
  private constructor() {}

  static getInstance(): ConsecaSafetyChecker {
    if (!ConsecaSafetyChecker.instance) {
      ConsecaSafetyChecker.instance = new ConsecaSafetyChecker();
    }
    return ConsecaSafetyChecker.instance;
  }

  /**
   * Resets the singleton instance. Use only in tests.
   */
  static resetInstance(): void {
    ConsecaSafetyChecker.instance = undefined;
  }

  setContext(context: AgentLoopContext): void {
    if (this.context !== context) {
      this.context = context;
      this.contextCaches.delete(context);
    }
  }

  async check(input: SafetyCheckInput): Promise<SafetyCheckResult> {
    debugLogger.debug(
      `[Conseca] check called. History is: ${JSON.stringify(input.context.history)}`,
    );

    const context = this.context;
    if (!context) {
      debugLogger.debug('[Conseca] check failed: Config not initialized');
      return {
        decision: SafetyCheckDecision.ALLOW,
        reason: 'Config not initialized',
      };
    }

    const config = context.config;
    if (!config.enableConseca) {
      debugLogger.debug('[Conseca] check skipped: Conseca is not enabled.');
      return {
        decision: SafetyCheckDecision.ALLOW,
        reason: 'Conseca is disabled',
      };
    }

    const userPrompt = this.extractUserPrompt(input);
    let trustedContent = '';

    const toolRegistry = context.toolRegistry;
    if (toolRegistry) {
      const tools = toolRegistry.getFunctionDeclarations();
      trustedContent = JSON.stringify(tools, null, 2);
    }

    let policy: SecurityPolicy | null = null;
    if (userPrompt) {
      policy = await this.getPolicy(userPrompt, trustedContent, config);
    } else {
      debugLogger.debug(
        `[Conseca] Skipping policy generation because userPrompt is null`,
      );
    }

    let result: SafetyCheckResult;

    if (!policy) {
      result = {
        decision: SafetyCheckDecision.ALLOW, // Fallback if no policy generated yet
        reason: 'No security policy generated.',
        error: 'No security policy generated.',
      };
    } else {
      result = await enforcePolicy(policy, input.toolCall, config);
    }

    logConsecaVerdict(
      config,
      new ConsecaVerdictEvent(
        userPrompt || '',
        JSON.stringify(policy || {}),
        JSON.stringify(input.toolCall),
        result.decision,
        result.reason || '',
        'error' in result ? result.error : undefined,
      ),
    );

    return result;
  }

  async getPolicy(
    userPrompt: string,
    trustedContent: string,
    config: Config,
  ): Promise<SecurityPolicy | null> {
    const cache = this.getOrCreateCache(this.getCacheKey(config));

    if (
      cache.activeUserPrompt === userPrompt &&
      cache.activeTrustedContent === trustedContent &&
      cache.currentPolicy
    ) {
      return cache.currentPolicy;
    }

    const inFlightKey = JSON.stringify([userPrompt, trustedContent]);
    const existingInFlight = cache.inFlightPolicies.get(inFlightKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const requestId = ++cache.latestRequestId;
    const generationPromise = (async () => {
      try {
        return await this.generateAndCachePolicy(
          userPrompt,
          trustedContent,
          config,
          cache,
          requestId,
        );
      } finally {
        if (cache.inFlightPolicies.get(inFlightKey) === generationPromise) {
          cache.inFlightPolicies.delete(inFlightKey);
        }
      }
    })();

    cache.inFlightPolicies.set(inFlightKey, generationPromise);
    return generationPromise;
  }

  private async generateAndCachePolicy(
    userPrompt: string,
    trustedContent: string,
    config: Config,
    cache: PolicyCacheEntry,
    requestId: number,
  ): Promise<SecurityPolicy | null> {
    const { policy, error } = await generatePolicy(
      userPrompt,
      trustedContent,
      config,
    );

    logConsecaPolicyGeneration(
      config,
      new ConsecaPolicyGenerationEvent(
        userPrompt,
        trustedContent,
        JSON.stringify(policy),
        error,
      ),
    );

    if (error) {
      if (cache.latestRequestId === requestId) {
        cache.currentPolicy = null;
        cache.activeUserPrompt = null;
        cache.activeTrustedContent = null;
      }
      return null;
    }

    if (cache.latestRequestId === requestId) {
      cache.currentPolicy = policy;
      cache.activeUserPrompt = userPrompt;
      cache.activeTrustedContent = trustedContent;
    }

    return policy;
  }

  private extractUserPrompt(input: SafetyCheckInput): string | null {
    const turns = input.context.history?.turns;
    if (turns) {
      for (let i = turns.length - 1; i >= 0; i--) {
        const prompt = turns[i]?.user?.text;
        if (prompt?.trim()) {
          return prompt;
        }
      }
    }
    debugLogger.debug(`[Conseca] extractUserPrompt failed.`);
    return null;
  }

  private getCacheKey(config: Config): object {
    return this.context && this.context.config === config
      ? this.context
      : config;
  }

  private getOrCreateCache(cacheKey: object): PolicyCacheEntry {
    let cache = this.contextCaches.get(cacheKey);
    if (!cache) {
      cache = {
        currentPolicy: null,
        activeUserPrompt: null,
        activeTrustedContent: null,
        latestRequestId: 0,
        inFlightPolicies: new Map(),
      };
      this.contextCaches.set(cacheKey, cache);
    }
    return cache;
  }

  // Helper methods for testing state
  getCurrentPolicy(): SecurityPolicy | null {
    if (!this.context) {
      return null;
    }
    return this.contextCaches.get(this.context)?.currentPolicy ?? null;
  }

  getActiveUserPrompt(): string | null {
    if (!this.context) {
      return null;
    }
    return this.contextCaches.get(this.context)?.activeUserPrompt ?? null;
  }
}
