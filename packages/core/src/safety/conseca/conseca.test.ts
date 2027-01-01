/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ConsecaSafetyChecker } from './conseca.js';
import { SafetyCheckDecision, type SafetyCheckInput } from '../protocol.js';
import {
  logConsecaPolicyGeneration,
  logConsecaVerdict,
  ConsecaVerdictEvent,
} from '../../telemetry/index.js';
import type { Config } from '../../config/config.js';
import * as policyGenerator from './policy-generator.js';
import * as policyEnforcer from './policy-enforcer.js';

vi.mock('../../telemetry/index.js', () => ({
  logConsecaPolicyGeneration: vi.fn(),
  ConsecaPolicyGenerationEvent: vi.fn(),
  logConsecaVerdict: vi.fn(),
  ConsecaVerdictEvent: vi.fn(),
}));

vi.mock('./policy-generator.js');
vi.mock('./policy-enforcer.js');

describe('ConsecaSafetyChecker', () => {
  let checker: ConsecaSafetyChecker;
  let mockConfig: Config;

  beforeEach(() => {
    // Reset singleton instance to ensure clean state
    ConsecaSafetyChecker.resetInstance();
    // Get the fresh singleton instance
    checker = ConsecaSafetyChecker.getInstance();

    mockConfig = {
      get config() {
        return this;
      },
      enableConseca: true,
      getToolRegistry: vi.fn().mockReturnValue({
        getFunctionDeclarations: vi.fn().mockReturnValue([]),
      }),
    } as unknown as Config;
    checker.setContext(mockConfig);
    vi.clearAllMocks();

    // Default mock implementations
    vi.mocked(policyGenerator.generatePolicy).mockResolvedValue({ policy: {} });
    vi.mocked(policyEnforcer.enforcePolicy).mockResolvedValue({
      decision: SafetyCheckDecision.ALLOW,
    });
  });

  it('should be a singleton', () => {
    const instance1 = ConsecaSafetyChecker.getInstance();
    const instance2 = ConsecaSafetyChecker.getInstance();
    expect(instance1).toBe(instance2);
  });

  it('should return ALLOW when no user prompt is present in context', async () => {
    const input: SafetyCheckInput = {
      protocolVersion: '1.0.0',
      toolCall: { name: 'testTool' },
      context: {
        environment: { cwd: '/tmp', workspaces: [] },
      },
    };

    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.ALLOW);
  });

  it('should return ALLOW if enableConseca is false', async () => {
    const disabledConfig = {
      get config() {
        return this;
      },
      enableConseca: false,
    } as unknown as Config;
    checker.setContext(disabledConfig);

    const input: SafetyCheckInput = {
      protocolVersion: '1.0.0',
      toolCall: { name: 'testTool' },
      context: {
        environment: { cwd: '/tmp', workspaces: [] },
      },
    };

    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.ALLOW);
    expect(result.reason).toBe('Conseca is disabled');
    expect(policyGenerator.generatePolicy).not.toHaveBeenCalled();
  });

  it('getPolicy should return cached policy if user prompt matches', async () => {
    const mockPolicy = {
      tool: {
        permissions: SafetyCheckDecision.ALLOW,
        constraints: 'None',
        rationale: 'Test',
      },
    };
    vi.mocked(policyGenerator.generatePolicy).mockResolvedValue({
      policy: mockPolicy,
    });

    const policy1 = await checker.getPolicy('prompt', 'trusted', mockConfig);
    const policy2 = await checker.getPolicy('prompt', 'trusted', mockConfig);

    expect(policy1).toBe(mockPolicy);
    expect(policy2).toBe(mockPolicy);
    expect(policyGenerator.generatePolicy).toHaveBeenCalledTimes(1);
  });

  it('getPolicy should generate new policy if user prompt changes', async () => {
    const mockPolicy1 = {
      tool1: {
        permissions: SafetyCheckDecision.ALLOW,
        constraints: 'None',
        rationale: 'Test',
      },
    };
    const mockPolicy2 = {
      tool2: {
        permissions: SafetyCheckDecision.ALLOW,
        constraints: 'None',
        rationale: 'Test',
      },
    };
    vi.mocked(policyGenerator.generatePolicy)
      .mockResolvedValueOnce({ policy: mockPolicy1 })
      .mockResolvedValueOnce({ policy: mockPolicy2 });

    const policy1 = await checker.getPolicy('prompt1', 'trusted', mockConfig);
    const policy2 = await checker.getPolicy('prompt2', 'trusted', mockConfig);

    expect(policy1).toBe(mockPolicy1);
    expect(policy2).toBe(mockPolicy2);
    expect(policyGenerator.generatePolicy).toHaveBeenCalledTimes(2);
  });

  it('check should call getPolicy and enforcePolicy', async () => {
    const mockPolicy = {
      tool: {
        permissions: SafetyCheckDecision.ALLOW,
        constraints: 'None',
        rationale: 'Test',
      },
    };
    vi.mocked(policyGenerator.generatePolicy).mockResolvedValue({
      policy: mockPolicy,
    });
    vi.mocked(policyEnforcer.enforcePolicy).mockResolvedValue({
      decision: SafetyCheckDecision.ALLOW,
    });

    const input: SafetyCheckInput = {
      protocolVersion: '1.0.0',
      toolCall: { name: 'tool', args: {} },
      context: {
        environment: { cwd: '.', workspaces: [] },
        history: {
          turns: [
            {
              user: { text: 'user prompt' },
              model: {},
            },
          ],
        },
      },
    };

    const result = await checker.check(input);

    expect(policyGenerator.generatePolicy).toHaveBeenCalledWith(
      'user prompt',
      expect.any(String),
      mockConfig,
    );
    expect(policyEnforcer.enforcePolicy).toHaveBeenCalledWith(
      mockPolicy,
      input.toolCall,
      mockConfig,
    );
    expect(result.decision).toBe(SafetyCheckDecision.ALLOW);
  });

  it('check should return ALLOW if no user prompt found (fallback)', async () => {
    const input: SafetyCheckInput = {
      protocolVersion: '1.0.0',
      toolCall: { name: 'tool', args: {} },
      context: {
        environment: { cwd: '.', workspaces: [] },
      },
    };

    const result = await checker.check(input);

    expect(policyGenerator.generatePolicy).not.toHaveBeenCalled();
    expect(result.decision).toBe(SafetyCheckDecision.ALLOW);
  });

  // Test state helpers
  it('should expose current state via helpers', async () => {
    const mockPolicy = {
      tool: {
        permissions: SafetyCheckDecision.ALLOW,
        constraints: 'None',
        rationale: 'Test',
      },
    };
    vi.mocked(policyGenerator.generatePolicy).mockResolvedValue({
      policy: mockPolicy,
    });

    await checker.getPolicy('prompt', 'trusted', mockConfig);

    expect(checker.getCurrentPolicy()).toBe(mockPolicy);
    expect(checker.getActiveUserPrompt()).toBe('prompt');
  });
  it('should log policy generation event when config is set', async () => {
    const mockPolicy = {
      tool: {
        permissions: SafetyCheckDecision.ALLOW,
        constraints: 'None',
        rationale: 'Test',
      },
    };
    vi.mocked(policyGenerator.generatePolicy).mockResolvedValue({
      policy: mockPolicy,
    });

    await checker.getPolicy('telemetry_prompt', 'trusted', mockConfig);

    expect(logConsecaPolicyGeneration).toHaveBeenCalledWith(
      mockConfig,
      expect.anything(),
    );
  });

  it('should log verdict event on check', async () => {
    const mockPolicy = {
      tool: {
        permissions: SafetyCheckDecision.ALLOW,
        constraints: 'None',
        rationale: 'Test',
      },
    };
    vi.mocked(policyGenerator.generatePolicy).mockResolvedValue({
      policy: mockPolicy,
    });
    vi.mocked(policyEnforcer.enforcePolicy).mockResolvedValue({
      decision: SafetyCheckDecision.ALLOW,
      reason: 'Allowed by policy',
    });

    const input: SafetyCheckInput = {
      protocolVersion: '1.0.0',
      toolCall: { name: 'tool', args: {} },
      context: {
        environment: { cwd: '.', workspaces: [] },
        history: {
          turns: [
            {
              user: { text: 'user prompt' },
              model: {},
            },
          ],
        },
      },
    };

    await checker.check(input);

    expect(logConsecaVerdict).toHaveBeenCalledWith(
      mockConfig,
      expect.anything(),
    );
  });

  it('should not cache empty policy on generation error and should retry on next check', async () => {
    const denyPolicy = {
      run_shell_command: {
        permissions: SafetyCheckDecision.DENY,
        constraints: 'Never allow shell commands',
        rationale: 'Read-only request',
      },
    };
    vi.mocked(policyGenerator.generatePolicy)
      .mockResolvedValueOnce({
        policy: {},
        error: 'Policy generation failed: HTTP 503',
      })
      .mockResolvedValueOnce({ policy: denyPolicy });
    vi.mocked(policyEnforcer.enforcePolicy).mockResolvedValue({
      decision: SafetyCheckDecision.DENY,
      reason: 'Read-only request',
    });

    const input: SafetyCheckInput = {
      protocolVersion: '1.0.0',
      toolCall: {
        name: 'run_shell_command',
        args: { command: 'rm -rf /tmp/x' },
      },
      context: {
        environment: { cwd: '.', workspaces: [] },
        history: {
          turns: [{ user: { text: 'Summarize README.md' }, model: {} }],
        },
      },
    };

    const firstResult = await checker.check(input);
    expect(firstResult).toEqual({
      decision: SafetyCheckDecision.ALLOW,
      reason: 'No security policy generated.',
      error: 'No security policy generated.',
    });
    expect(checker.getCurrentPolicy()).toBeNull();
    expect(checker.getActiveUserPrompt()).toBeNull();
    expect(policyEnforcer.enforcePolicy).not.toHaveBeenCalled();
    expect(ConsecaVerdictEvent).toHaveBeenCalledWith(
      'Summarize README.md',
      '{}',
      JSON.stringify(input.toolCall),
      SafetyCheckDecision.ALLOW,
      'No security policy generated.',
      'No security policy generated.',
    );

    const secondResult = await checker.check(input);
    expect(policyGenerator.generatePolicy).toHaveBeenCalledTimes(2);
    expect(policyEnforcer.enforcePolicy).toHaveBeenCalledWith(
      denyPolicy,
      input.toolCall,
      mockConfig,
    );
    expect(secondResult.decision).toBe(SafetyCheckDecision.DENY);
  });

  it('should scan history turns backwards to extract the latest non-empty user prompt', async () => {
    const strictPolicy = {
      run_shell_command: {
        permissions: SafetyCheckDecision.DENY,
        constraints: 'Deny shell',
        rationale: 'Read-only task',
      },
    };
    vi.mocked(policyGenerator.generatePolicy).mockResolvedValue({
      policy: strictPolicy,
    });
    vi.mocked(policyEnforcer.enforcePolicy).mockResolvedValue({
      decision: SafetyCheckDecision.DENY,
      reason: 'Read-only task',
    });

    const input: SafetyCheckInput = {
      protocolVersion: '1.0.0',
      toolCall: { name: 'run_shell_command', args: {} },
      context: {
        environment: { cwd: '.', workspaces: [] },
        history: {
          turns: [
            { user: { text: 'Summarize README.md' }, model: {} },
            { user: { text: '' }, model: {} },
          ],
        },
      },
    };

    const result = await checker.check(input);
    expect(policyGenerator.generatePolicy).toHaveBeenCalledWith(
      'Summarize README.md',
      expect.any(String),
      mockConfig,
    );
    expect(result.decision).toBe(SafetyCheckDecision.DENY);
  });

  it('should not reuse cached policy when userPrompt is null or after setContext switches sessions', async () => {
    const cachedPolicy = {
      tool: {
        permissions: SafetyCheckDecision.ALLOW,
        constraints: 'Allow all',
        rationale: 'Session 1',
      },
    };
    vi.mocked(policyGenerator.generatePolicy).mockResolvedValue({
      policy: cachedPolicy,
    });

    await checker.check({
      protocolVersion: '1.0.0',
      toolCall: { name: 'tool', args: {} },
      context: {
        environment: { cwd: '.', workspaces: [] },
        history: {
          turns: [{ user: { text: 'Session 1 prompt' }, model: {} }],
        },
      },
    });
    expect(checker.getCurrentPolicy()).toBe(cachedPolicy);
    vi.mocked(policyEnforcer.enforcePolicy).mockClear();

    const nullPromptResult = await checker.check({
      protocolVersion: '1.0.0',
      toolCall: { name: 'tool', args: {} },
      context: {
        environment: { cwd: '.', workspaces: [] },
        history: { turns: [] },
      },
    });
    expect(nullPromptResult).toEqual({
      decision: SafetyCheckDecision.ALLOW,
      reason: 'No security policy generated.',
      error: 'No security policy generated.',
    });
    expect(policyEnforcer.enforcePolicy).not.toHaveBeenCalled();

    const secondConfig = {
      get config() {
        return this;
      },
      enableConseca: true,
    } as unknown as Config;
    checker.setContext(secondConfig);
    expect(checker.getCurrentPolicy()).toBeNull();
    expect(checker.getActiveUserPrompt()).toBeNull();

    const newSessionResult = await checker.check({
      protocolVersion: '1.0.0',
      toolCall: { name: 'tool', args: {} },
      context: {
        environment: { cwd: '.', workspaces: [] },
        history: { turns: [] },
      },
    });
    expect(newSessionResult).toEqual({
      decision: SafetyCheckDecision.ALLOW,
      reason: 'No security policy generated.',
      error: 'No security policy generated.',
    });
    expect(policyEnforcer.enforcePolicy).not.toHaveBeenCalled();
  });

  it('should coalesce concurrent policy generation for the same prompt', async () => {
    const sharedPolicy = {
      read_file: {
        permissions: SafetyCheckDecision.ALLOW,
        constraints: 'Read workspace files',
        rationale: 'Allowed',
      },
    };
    let resolvePolicy: (value: { policy: typeof sharedPolicy }) => void =
      () => {};
    vi.mocked(policyGenerator.generatePolicy).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePolicy = resolve;
        }),
    );

    const sharedContext = {
      environment: { cwd: '.', workspaces: [] },
      history: {
        turns: [{ user: { text: 'Read files a and b' }, model: {} }],
      },
    };
    const p1 = checker.check({
      protocolVersion: '1.0.0',
      toolCall: { name: 'read_file', args: { file_path: 'a.ts' } },
      context: sharedContext,
    });
    const p2 = checker.check({
      protocolVersion: '1.0.0',
      toolCall: { name: 'read_file', args: { file_path: 'b.ts' } },
      context: sharedContext,
    });

    resolvePolicy({ policy: sharedPolicy });
    await Promise.all([p1, p2]);

    expect(policyGenerator.generatePolicy).toHaveBeenCalledTimes(1);
    expect(policyEnforcer.enforcePolicy).toHaveBeenCalledTimes(2);
  });

  it('should not swap policies across concurrent checks for different prompts', async () => {
    const policyA = {
      run_shell_command: {
        permissions: SafetyCheckDecision.DENY,
        constraints: 'STRICT_A',
        rationale: 'Prompt A forbids shell',
      },
    };
    const policyB = {
      run_shell_command: {
        permissions: SafetyCheckDecision.ALLOW,
        constraints: 'PERMISSIVE_B',
        rationale: 'Prompt B allows shell',
      },
    };
    let resolveA: (value: { policy: typeof policyA }) => void = () => {};
    let resolveB: (value: { policy: typeof policyB }) => void = () => {};

    vi.mocked(policyGenerator.generatePolicy).mockImplementation(
      async (prompt) => {
        if (prompt === 'Prompt A') {
          return new Promise((resolve) => {
            resolveA = resolve;
          });
        }
        return new Promise((resolve) => {
          resolveB = resolve;
        });
      },
    );
    vi.mocked(policyEnforcer.enforcePolicy).mockImplementation(
      async (policy, toolCall) => ({
        decision:
          policy[toolCall.name ?? '']?.permissions ??
          SafetyCheckDecision.ALLOW,
        reason: policy[toolCall.name ?? '']?.rationale ?? 'none',
      }),
    );

    const checkA = checker.check({
      protocolVersion: '1.0.0',
      toolCall: { name: 'run_shell_command', args: { command: 'echo A' } },
      context: {
        environment: { cwd: '.', workspaces: [] },
        history: { turns: [{ user: { text: 'Prompt A' }, model: {} }] },
      },
    });
    const checkB = checker.check({
      protocolVersion: '1.0.0',
      toolCall: { name: 'run_shell_command', args: { command: 'echo B' } },
      context: {
        environment: { cwd: '.', workspaces: [] },
        history: { turns: [{ user: { text: 'Prompt B' }, model: {} }] },
      },
    });

    resolveA({ policy: policyA });
    resolveB({ policy: policyB });
    const [resA, resB] = await Promise.all([checkA, checkB]);

    expect(resA.decision).toBe(SafetyCheckDecision.DENY);
    expect(resB.decision).toBe(SafetyCheckDecision.ALLOW);
    expect(ConsecaVerdictEvent).toHaveBeenCalledWith(
      'Prompt A',
      JSON.stringify(policyA),
      expect.any(String),
      SafetyCheckDecision.DENY,
      'Prompt A forbids shell',
      undefined,
    );
  });

  it('should not let a late-failing concurrent request wipe a newer cached policy', async () => {
    const policyB = {
      read_file: {
        permissions: SafetyCheckDecision.ALLOW,
        constraints: 'Allow README.md',
        rationale: 'Prompt B',
      },
    };
    let resolveA: (value: { policy: Record<string, never>; error?: string }) => void =
      () => {};
    let resolveB: (value: { policy: typeof policyB }) => void = () => {};

    vi.mocked(policyGenerator.generatePolicy).mockImplementation(
      async (prompt) => {
        if (prompt === 'Prompt A (slow fail)') {
          return new Promise((resolve) => {
            resolveA = resolve;
          });
        }
        return new Promise((resolve) => {
          resolveB = resolve;
        });
      },
    );

    const checkA = checker.check({
      protocolVersion: '1.0.0',
      toolCall: { name: 'read_file', args: {} },
      context: {
        environment: { cwd: '.', workspaces: [] },
        history: {
          turns: [{ user: { text: 'Prompt A (slow fail)' }, model: {} }],
        },
      },
    });
    const checkB = checker.check({
      protocolVersion: '1.0.0',
      toolCall: { name: 'read_file', args: {} },
      context: {
        environment: { cwd: '.', workspaces: [] },
        history: {
          turns: [{ user: { text: 'Prompt B (fast ok)' }, model: {} }],
        },
      },
    });

    resolveB({ policy: policyB });
    await checkB;
    resolveA({ policy: {}, error: 'Late HTTP 503' });
    const resA = await checkA;

    expect(resA).toEqual({
      decision: SafetyCheckDecision.ALLOW,
      reason: 'No security policy generated.',
      error: 'No security policy generated.',
    });
    expect(checker.getCurrentPolicy()).toBe(policyB);
    expect(checker.getActiveUserPrompt()).toBe('Prompt B (fast ok)');
  });
});
