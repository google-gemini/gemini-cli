/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import { createPolicyUpdater, ALWAYS_ALLOW_PRIORITY } from './config.js';
import { PolicyEngine } from './policy-engine.js';
import { MessageBus } from '../confirmation-bus/message-bus.js';
import { MessageBusType } from '../confirmation-bus/types.js';
import { Storage } from '../config/storage.js';
import toml from '@iarna/toml';
import { ShellToolInvocation } from '../tools/shell.js';
import { type Config } from '../config/config.js';
import {
  ToolConfirmationOutcome,
  type PolicyUpdateOptions,
} from '../tools/tools.js';
import * as shellUtils from '../utils/shell-utils.js';
import { escapeRegex, COMMAND_PREFIX_BOUNDARY } from './utils.js';
import { SafeRegExp } from './safe-regex.js';
import { coreEvents } from '../utils/events.js';

vi.mock('node:fs/promises');
vi.mock('../config/storage.js');
vi.mock('../utils/shell-utils.js', () => ({
  getCommandPrefixes: vi.fn(),
  getCommandRoots: vi.fn(),
  hasLeadingEnvAssignment: vi.fn(),
  stripShellWrapper: vi.fn(),
  hasRedirection: vi.fn(),
  detectCommandSubstitution: vi.fn(),
}));
interface ParsedPolicy {
  rule?: Array<{
    commandPrefix?: string | string[];
    mcpName?: string;
    toolName?: string;
  }>;
}

interface TestableShellToolInvocation {
  getPolicyUpdateOptions(
    outcome: ToolConfirmationOutcome,
  ): PolicyUpdateOptions | undefined;
}

describe('createPolicyUpdater', () => {
  let policyEngine: PolicyEngine;
  let messageBus: MessageBus;
  let mockStorage: Storage;

  beforeEach(() => {
    vi.resetAllMocks();
    policyEngine = new PolicyEngine({});
    vi.spyOn(policyEngine, 'addRule');

    messageBus = new MessageBus(policyEngine);
    mockStorage = new Storage('/mock/project');
    vi.spyOn(mockStorage, 'getAutoSavedPolicyPath').mockReturnValue(
      '/mock/user/.gemini/policies/auto-saved.toml',
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should add multiple rules when commandPrefix is an array', async () => {
    createPolicyUpdater(policyEngine, messageBus, mockStorage);

    await messageBus.publish({
      type: MessageBusType.UPDATE_POLICY,
      toolName: 'run_shell_command',
      commandPrefix: ['echo', 'ls'],
      mcpName: 'test-mcp',
      persist: false,
    });

    expect(policyEngine.addRule).toHaveBeenCalledTimes(2);
    expect(policyEngine.addRule).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        toolName: 'run_shell_command',
        priority: ALWAYS_ALLOW_PRIORITY,
        mcpName: 'test-mcp',
        argsPattern: SafeRegExp.compile(
          '\\x00' + escapeRegex('"command":"echo') + COMMAND_PREFIX_BOUNDARY,
        ),
      }),
    );
    expect(policyEngine.addRule).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        toolName: 'run_shell_command',
        priority: ALWAYS_ALLOW_PRIORITY,
        mcpName: 'test-mcp',
        argsPattern: SafeRegExp.compile(
          '\\x00' + escapeRegex('"command":"ls') + COMMAND_PREFIX_BOUNDARY,
        ),
      }),
    );
  });

  it('should pass mcpName to policyEngine.addRule for argsPattern updates', async () => {
    createPolicyUpdater(policyEngine, messageBus, mockStorage);

    await messageBus.publish({
      type: MessageBusType.UPDATE_POLICY,
      toolName: 'test_tool',
      argsPattern: '"foo":"bar"',
      mcpName: 'test-mcp',
      persist: false,
    });

    expect(policyEngine.addRule).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'test_tool',
        mcpName: 'test-mcp',
        argsPattern: SafeRegExp.compile('"foo":"bar"'),
      }),
    );
  });

  it('should persist mcpName to TOML', async () => {
    createPolicyUpdater(policyEngine, messageBus, mockStorage);
    vi.mocked(fs.readFile).mockRejectedValue(
      Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      }),
    );
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);

    const mockFileHandle = {
      writeFile: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(fs.open).mockResolvedValue(
      mockFileHandle as unknown as fs.FileHandle,
    );
    vi.mocked(fs.rename).mockResolvedValue(undefined);

    await messageBus.publish({
      type: MessageBusType.UPDATE_POLICY,
      toolName: 'mcp_test-mcp_tool',
      mcpName: 'test-mcp',
      commandPrefix: 'ls',
      persist: true,
    });

    // Wait for the async listener to complete
    await vi.waitFor(() => {
      expect(fs.open).toHaveBeenCalled();
    });
    const [content] = mockFileHandle.writeFile.mock.calls[0] as [
      string,
      string,
    ];
    const parsed = toml.parse(content) as unknown as ParsedPolicy;

    expect(parsed.rule).toHaveLength(1);
    expect(parsed.rule![0].mcpName).toBe('test-mcp');
    expect(parsed.rule![0].toolName).toBe('tool'); // toolName should be stripped of MCP prefix
  });

  it('should add a single rule when commandPrefix is a string', async () => {
    createPolicyUpdater(policyEngine, messageBus, mockStorage);

    await messageBus.publish({
      type: MessageBusType.UPDATE_POLICY,
      toolName: 'run_shell_command',
      commandPrefix: 'git',
      persist: false,
    });

    expect(policyEngine.addRule).toHaveBeenCalledTimes(1);
    expect(policyEngine.addRule).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'run_shell_command',
        priority: ALWAYS_ALLOW_PRIORITY,
        argsPattern: SafeRegExp.compile(
          '\\x00' + escapeRegex('"command":"git') + COMMAND_PREFIX_BOUNDARY,
        ),
      }),
    );
  });

  it('should pass allowRedirection to policyEngine.addRule', async () => {
    createPolicyUpdater(policyEngine, messageBus, mockStorage);

    await messageBus.publish({
      type: MessageBusType.UPDATE_POLICY,
      toolName: 'run_shell_command',
      commandPrefix: 'ls',
      persist: false,
      allowRedirection: true,
    });

    expect(policyEngine.addRule).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'run_shell_command',
        allowRedirection: true,
      }),
    );
  });

  it('should persist multiple rules correctly to TOML', async () => {
    createPolicyUpdater(policyEngine, messageBus, mockStorage);
    const enoentError = Object.assign(
      new Error('ENOENT: no such file or directory'),
      { code: 'ENOENT' },
    );
    vi.mocked(fs.readFile).mockRejectedValue(enoentError);
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);

    const mockFileHandle = {
      writeFile: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(fs.open).mockResolvedValue(
      mockFileHandle as unknown as fs.FileHandle,
    );
    vi.mocked(fs.rename).mockResolvedValue(undefined);

    await messageBus.publish({
      type: MessageBusType.UPDATE_POLICY,
      toolName: 'run_shell_command',
      commandPrefix: ['echo', 'ls'],
      persist: true,
    });

    // Wait for the async listener to complete
    await vi.waitFor(() => {
      expect(fs.open).toHaveBeenCalled();
      const [content] = mockFileHandle.writeFile.mock.calls[0] as [
        string,
        string,
      ];
      const parsed = toml.parse(content) as unknown as ParsedPolicy;

      expect(parsed.rule).toHaveLength(1);
      expect(parsed.rule![0].commandPrefix).toEqual(['echo', 'ls']);
    });
  });

  it('should reject unsafe regex patterns', async () => {
    createPolicyUpdater(policyEngine, messageBus, mockStorage);

    await messageBus.publish({
      type: MessageBusType.UPDATE_POLICY,
      toolName: 'test_tool',
      argsPattern: '(a+)+',
      persist: false,
    });

    expect(policyEngine.addRule).not.toHaveBeenCalled();
  });

  it('should report a pattern the linear-time engine does not support', async () => {
    createPolicyUpdater(policyEngine, messageBus, mockStorage);
    const emitFeedback = vi.spyOn(coreEvents, 'emitFeedback');

    await messageBus.publish({
      type: MessageBusType.UPDATE_POLICY,
      toolName: 'test_tool',
      argsPattern: '"command":"git (?!push)',
      persist: false,
    });

    expect(policyEngine.addRule).not.toHaveBeenCalled();
    expect(emitFeedback).toHaveBeenCalledWith(
      'error',
      expect.stringContaining(
        'regular expression for tool test_tool: "command":"git (?!push)',
      ),
    );
  });

  it('should skip adding or persisting when commandPrefix is an empty array', async () => {
    createPolicyUpdater(policyEngine, messageBus, mockStorage);

    await messageBus.publish({
      type: MessageBusType.UPDATE_POLICY,
      toolName: 'run_shell_command',
      commandPrefix: [],
      persist: true,
    });

    await Promise.resolve();
    expect(policyEngine.addRule).not.toHaveBeenCalled();
    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.open).not.toHaveBeenCalled();
  });

  it('should emit error feedback and skip an oversized commandPrefix', async () => {
    createPolicyUpdater(policyEngine, messageBus, mockStorage);
    const emitFeedback = vi.spyOn(coreEvents, 'emitFeedback');
    const oversizedPrefix = 'C:\\' + 'a\\'.repeat(500);

    await messageBus.publish({
      type: MessageBusType.UPDATE_POLICY,
      toolName: 'run_shell_command',
      commandPrefix: oversizedPrefix,
      persist: true,
    });

    await Promise.resolve();
    expect(policyEngine.addRule).not.toHaveBeenCalled();
    expect(fs.open).not.toHaveBeenCalled();
    expect(emitFeedback).toHaveBeenCalledWith(
      'error',
      expect.stringContaining(
        'Could not add command prefix policy for tool run_shell_command',
      ),
    );
  });

  it('should add and persist only valid entries from a mixed commandPrefix array', async () => {
    createPolicyUpdater(policyEngine, messageBus, mockStorage);
    const emitFeedback = vi.spyOn(coreEvents, 'emitFeedback');
    vi.mocked(fs.readFile).mockRejectedValue(
      Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      }),
    );
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    const mockFileHandle = {
      writeFile: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(fs.open).mockResolvedValue(
      mockFileHandle as unknown as fs.FileHandle,
    );
    vi.mocked(fs.rename).mockResolvedValue(undefined);

    const oversizedPrefix = 'C:\\' + 'a\\'.repeat(500);
    await messageBus.publish({
      type: MessageBusType.UPDATE_POLICY,
      toolName: 'run_shell_command',
      commandPrefix: ['tools/autotest.py', oversizedPrefix],
      persist: true,
    });

    expect(policyEngine.addRule).toHaveBeenCalledTimes(1);
    expect(emitFeedback).toHaveBeenCalledWith(
      'error',
      expect.stringContaining(
        'Could not add command prefix policy for tool run_shell_command',
      ),
    );
    await vi.waitFor(() => {
      expect(mockFileHandle.writeFile).toHaveBeenCalled();
    });
    const [content] = mockFileHandle.writeFile.mock.calls[0] as [
      string,
      string,
    ];
    const parsed = toml.parse(content) as unknown as ParsedPolicy;
    expect(parsed.rule).toHaveLength(1);
    expect(parsed.rule![0].commandPrefix).toEqual(['tools/autotest.py']);
  });
});

describe('ShellToolInvocation Policy Update', () => {
  let mockConfig: Config;
  let mockMessageBus: MessageBus;

  beforeEach(() => {
    vi.resetAllMocks();
    mockConfig = {} as Config;
    mockMessageBus = {} as MessageBus;

    vi.mocked(shellUtils.stripShellWrapper).mockImplementation(
      (c: string) => c,
    );
    vi.mocked(shellUtils.getCommandRoots).mockReturnValue([]);
    vi.mocked(shellUtils.hasRedirection).mockReturnValue(false);
    vi.mocked(shellUtils.detectCommandSubstitution).mockReturnValue(false);
    vi.mocked(shellUtils.hasLeadingEnvAssignment).mockReturnValue(false);
  });

  it('should extract multiple command prefixes for chained commands', () => {
    vi.mocked(shellUtils.getCommandPrefixes).mockReturnValue(['git', 'npm']);

    const invocation = new ShellToolInvocation(
      mockConfig,
      { command: 'git status && npm test' },
      mockMessageBus,
      'run_shell_command',
      'Shell',
    );

    // Accessing protected method for testing
    const options = (
      invocation as unknown as TestableShellToolInvocation
    ).getPolicyUpdateOptions(ToolConfirmationOutcome.ProceedAlways);
    expect(options!.commandPrefix).toEqual(['git', 'npm']);
    expect(shellUtils.getCommandPrefixes).toHaveBeenCalledWith(
      'git status && npm test',
    );
  });

  it('should extract a single command prefix', () => {
    vi.mocked(shellUtils.getCommandPrefixes).mockReturnValue(['ls']);

    const invocation = new ShellToolInvocation(
      mockConfig,
      { command: 'ls -la /tmp' },
      mockMessageBus,
      'run_shell_command',
      'Shell',
    );

    // Accessing protected method for testing
    const options = (
      invocation as unknown as TestableShellToolInvocation
    ).getPolicyUpdateOptions(ToolConfirmationOutcome.ProceedAlways);
    expect(options!.commandPrefix).toEqual(['ls']);
    expect(shellUtils.getCommandPrefixes).toHaveBeenCalledWith('ls -la /tmp');
  });

  it('should include allowRedirection if command has redirection', () => {
    vi.mocked(shellUtils.getCommandPrefixes).mockReturnValue(['echo']);
    vi.mocked(shellUtils.hasRedirection).mockReturnValue(true);

    const invocation = new ShellToolInvocation(
      mockConfig,
      { command: 'echo "hello" > file.txt' },
      mockMessageBus,
      'run_shell_command',
      'Shell',
    );

    const options = (
      invocation as unknown as TestableShellToolInvocation
    ).getPolicyUpdateOptions(ToolConfirmationOutcome.ProceedAlways);
    expect(options!.commandPrefix).toEqual(['echo']);
    expect(options!.allowRedirection).toBe(true);
    expect(shellUtils.hasRedirection).toHaveBeenCalledWith(
      'echo "hello" > file.txt',
    );
  });

  it('should include allowCommandSubstitution if command has command substitution', () => {
    vi.mocked(shellUtils.getCommandPrefixes).mockReturnValue(['echo', 'git']);
    vi.mocked(shellUtils.detectCommandSubstitution).mockReturnValue(true);

    const invocation = new ShellToolInvocation(
      mockConfig,
      { command: 'echo $(git status)' },
      mockMessageBus,
      'run_shell_command',
      'Shell',
    );

    const options = (
      invocation as unknown as TestableShellToolInvocation
    ).getPolicyUpdateOptions(ToolConfirmationOutcome.ProceedAlways);
    expect(options!.commandPrefix).toEqual(['echo', 'git']);
    expect(options!.allowCommandSubstitution).toBe(true);
    expect(shellUtils.detectCommandSubstitution).toHaveBeenCalledWith(
      'echo $(git status)',
    );
  });

  it('should set persist to false on ProceedAlwaysAndSave when command has a leading env assignment', () => {
    vi.mocked(shellUtils.getCommandPrefixes).mockReturnValue([
      'FOO=1 tools/autotest.py',
    ]);
    vi.mocked(shellUtils.hasLeadingEnvAssignment).mockReturnValue(true);

    const invocation = new ShellToolInvocation(
      mockConfig,
      { command: 'FOO=1 tools/autotest.py foo' },
      mockMessageBus,
      'run_shell_command',
      'Shell',
    );

    const saveOptions = (
      invocation as unknown as TestableShellToolInvocation
    ).getPolicyUpdateOptions(ToolConfirmationOutcome.ProceedAlwaysAndSave);
    expect(saveOptions!.commandPrefix).toEqual(['FOO=1 tools/autotest.py']);
    expect(saveOptions!.persist).toBe(false);

    const sessionOptions = (
      invocation as unknown as TestableShellToolInvocation
    ).getPolicyUpdateOptions(ToolConfirmationOutcome.ProceedAlways);
    expect(sessionOptions!.commandPrefix).toEqual(['FOO=1 tools/autotest.py']);
    expect(sessionOptions!.persist).toBeUndefined();
  });
});
