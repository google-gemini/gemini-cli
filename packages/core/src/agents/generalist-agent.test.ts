/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GeneralistAgent } from './generalist-agent.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { ApprovalMode } from '../policy/types.js';
import { AGENT_TOOL_NAME } from '../tools/tool-names.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { AgentRegistry } from './registry.js';

describe('GeneralistAgent', () => {
  beforeEach(() => {
    vi.stubEnv('GEMINI_SYSTEM_MD', '');
    vi.stubEnv('GEMINI_WRITE_SYSTEM_MD', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('should create a valid generalist agent definition', () => {
    const config = makeFakeConfig();
    const mockToolRegistry = {
      getAllToolNames: () => ['tool1', 'tool2', 'agent-tool'],
    } as unknown as ToolRegistry;
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(mockToolRegistry);
    Object.defineProperty(config, 'toolRegistry', {
      get: () => mockToolRegistry,
    });
    Object.defineProperty(config, 'config', {
      get() {
        return this;
      },
    });

    vi.spyOn(config, 'getAgentRegistry').mockReturnValue({
      getDirectoryContext: () => 'mock directory context',
      getAllAgentNames: () => ['agent-tool'],
      getAllDefinitions: () => [],
      getDefinition: () => undefined,
    } as unknown as AgentRegistry);

    const agent = GeneralistAgent(config);

    expect(agent.name).toBe('generalist');
    expect(agent.kind).toBe('local');
    expect(agent.modelConfig.model).toBe('inherit');
    expect(agent.toolConfig?.tools).toBeDefined();
    expect(agent.toolConfig?.tools).toContain('agent-tool');
    expect(agent.toolConfig?.tools).toContain('tool1');
    expect(agent.promptConfig.systemPrompt).toContain('CLI agent');
    // Ensure it's non-interactive
    expect(agent.promptConfig.systemPrompt).toContain('non-interactive');
  });

  it('should exclude invoke_agent from its default tool list', () => {
    const config = makeFakeConfig();
    const mockToolRegistry = {
      getAllToolNames: () => [
        'read_file',
        AGENT_TOOL_NAME,
        'run_shell_command',
      ],
    } as unknown as ToolRegistry;
    Object.defineProperty(config, 'toolRegistry', {
      get: () => mockToolRegistry,
    });
    Object.defineProperty(config, 'config', {
      get() {
        return this;
      },
    });

    const agent = GeneralistAgent(config);

    expect(agent.toolConfig?.tools).toEqual(['read_file', 'run_shell_command']);
    expect(agent.toolConfig?.tools).not.toContain(AGENT_TOOL_NAME);
  });

  it('should omit subagent delegation guidance from systemPrompt even when parent registry has invoke_agent', () => {
    const config = makeFakeConfig();
    const mockToolRegistry = {
      getAllToolNames: () => ['read_file', AGENT_TOOL_NAME],
      getAllTools: () => [],
    } as unknown as ToolRegistry;
    Object.defineProperty(config, 'toolRegistry', {
      get: () => mockToolRegistry,
    });
    Object.defineProperty(config, 'config', {
      get() {
        return this;
      },
    });
    vi.spyOn(config, 'getAgentRegistry').mockReturnValue({
      getAllDefinitions: () => [
        {
          name: 'codebase_investigator',
          description: 'Investigates codebases',
        },
      ],
      getDefinition: (name: string) =>
        name === 'codebase_investigator'
          ? { name: 'codebase_investigator', description: 'Investigates' }
          : undefined,
    } as unknown as AgentRegistry);

    const agent = GeneralistAgent(config);

    expect(agent.promptConfig.systemPrompt).not.toContain(
      '<available_subagents>',
    );
    expect(agent.promptConfig.systemPrompt).not.toContain(
      'codebase_investigator',
    );
  });

  it('should adjust its description dynamically based on the approval mode', () => {
    const config = makeFakeConfig();
    const mockToolRegistry = {
      getAllToolNames: () => ['tool1'],
    } as unknown as ToolRegistry;
    Object.defineProperty(config, 'toolRegistry', {
      get: () => mockToolRegistry,
    });
    Object.defineProperty(config, 'config', {
      get() {
        return this;
      },
    });

    const agent = GeneralistAgent(config);

    // Default description
    vi.spyOn(config, 'getApprovalMode').mockReturnValue(ApprovalMode.DEFAULT);
    expect(agent.description).toContain('batch refactoring/error fixing');
    expect(agent.description).not.toContain(
      'large-scale investigation and batch planning',
    );

    // Plan Mode description
    vi.spyOn(config, 'getApprovalMode').mockReturnValue(ApprovalMode.PLAN);
    expect(agent.description).not.toContain('batch refactoring/error fixing');
    expect(agent.description).toContain(
      'large-scale investigation and batch planning',
    );
  });
});
