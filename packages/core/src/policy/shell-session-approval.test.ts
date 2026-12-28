/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Keep shell parsing on the Bash grammar across all CI platforms without
// mocking shell-utils itself.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: {
      ...actual,
      platform: () => 'linux',
    },
    platform: () => 'linux',
  };
});

import { Storage } from '../config/storage.js';
import { updatePolicy } from '../scheduler/policy.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { ShellTool } from '../tools/shell.js';
import { SHELL_TOOL_NAME } from '../tools/tool-names.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import { initializeShellParsers } from '../utils/shell-utils.js';
import {
  ALWAYS_ALLOW_PRIORITY,
  createPolicyEngineConfig,
  createPolicyUpdater,
  DEFAULT_CORE_POLICIES_DIR,
  USER_POLICY_TIER,
} from './config.js';
import { PolicyEngine } from './policy-engine.js';
import { SafeRegExp } from './safe-regex.js';
import { loadPoliciesFromToml } from './toml-loader.js';
import {
  ALWAYS_ALLOW_PRIORITY_OFFSET,
  ApprovalMode,
  DYNAMIC_CONFIRMED_RULE_SOURCE,
  PolicyDecision,
  type PolicyRule,
} from './types.js';
import { buildArgsPatterns } from './utils.js';

const USER_ALWAYS_ALLOW_PRIORITY =
  USER_POLICY_TIER + ALWAYS_ALLOW_PRIORITY_OFFSET;

function compilePrefix(prefix: string): SafeRegExp {
  const [pattern] = buildArgsPatterns(undefined, prefix);
  if (!pattern) {
    throw new Error(`Expected pattern for prefix: ${prefix}`);
  }
  return SafeRegExp.compile(pattern);
}

describe('Shell session approval pipeline', () => {
  const tempDirs: string[] = [];

  beforeAll(async () => {
    await initializeShellParsers();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function createHarness(options?: {
    approvalMode?: ApprovalMode;
    trustedFolder?: boolean;
  }) {
    const approvalMode = options?.approvalMode ?? ApprovalMode.DEFAULT;
    const trustedFolder = options?.trustedFolder ?? true;
    const tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gcli-shell-approval-'),
    );
    tempDirs.push(tempDir);

    const systemPoliciesDir = path.join(tempDir, 'system-policies');
    const userPoliciesDir = path.join(tempDir, 'user-policies');
    const workspacePoliciesDir = path.join(tempDir, 'workspace-policies');
    const userAutoSavedPath = path.join(userPoliciesDir, 'auto-saved.toml');
    const workspaceAutoSavedPath = path.join(
      workspacePoliciesDir,
      'auto-saved.toml',
    );

    vi.spyOn(Storage, 'getSystemPoliciesDir').mockReturnValue(
      systemPoliciesDir,
    );
    vi.spyOn(Storage, 'getUserPoliciesDir').mockReturnValue(userPoliciesDir);

    const policyEngineConfig = await createPolicyEngineConfig(
      { policyPaths: [userPoliciesDir] },
      approvalMode,
      DEFAULT_CORE_POLICIES_DIR,
      true,
    );

    const config = makeFakeConfig({
      interactive: true,
      usageStatisticsEnabled: false,
      targetDir: tempDir,
      cwd: tempDir,
      approvalMode,
      trustedFolder,
      policyEngineConfig,
    });
    vi.spyOn(config.geminiClient, 'getHistory').mockReturnValue([]);
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(trustedFolder);
    vi.spyOn(config, 'getWorkspacePoliciesDir').mockReturnValue(undefined);

    const policyEngine = config.getPolicyEngine();
    const messageBus = config.getMessageBus();
    const storage = new Storage(tempDir);
    vi.spyOn(storage, 'getAutoSavedPolicyPath').mockReturnValue(
      userAutoSavedPath,
    );
    vi.spyOn(storage, 'getWorkspaceAutoSavedPolicyPath').mockReturnValue(
      workspaceAutoSavedPath,
    );

    createPolicyUpdater(policyEngine, messageBus, storage);
    const shellTool = new ShellTool(config, messageBus);

    const check = async (command: string) =>
      (
        await policyEngine.check(
          { name: SHELL_TOOL_NAME, args: { command } },
          undefined,
        )
      ).decision;

    const shouldConfirm = async (command: string) =>
      shellTool
        .build({ command })
        .shouldConfirmExecute(new AbortController().signal);

    const approve = async (
      command: string,
      outcome: ToolConfirmationOutcome = ToolConfirmationOutcome.ProceedAlways,
    ) => {
      const invocation = shellTool.build({ command });
      const details = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );
      expect(details, `Expected confirmation prompt for: ${command}`).not.toBe(
        false,
      );
      if (!details) {
        throw new Error(`Expected confirmation prompt for: ${command}`);
      }
      await details.onConfirm(outcome);
      await updatePolicy(
        shellTool,
        outcome,
        details,
        config,
        messageBus,
        invocation,
      );
    };

    return {
      config,
      policyEngine,
      policyEngineConfig,
      userPoliciesDir,
      userAutoSavedPath,
      check,
      shouldConfirm,
      approve,
    };
  }

  it('allows repeated invocations for literal path forms without matching other spellings', async () => {
    const harness = await createHarness();

    await harness.approve('tools/autotest.py foo');
    expect(await harness.check('tools/autotest.py bar')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await harness.shouldConfirm('tools/autotest.py bar')).toBe(false);
    expect(await harness.check('autotest.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );
    expect(await harness.check('./tools/autotest.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );

    for (const prefix of [
      './tools/autotest.py',
      '/opt/tools/autotest.py',
      '../tools/autotest.py',
      '~/tools/autotest.py',
      '$HOME/tools/autotest.py',
    ]) {
      const isolated = await createHarness();
      await isolated.approve(`${prefix} foo`);
      expect(
        await isolated.check(`${prefix} bar`),
        `Expected repeat ALLOW for: ${prefix}`,
      ).toBe(PolicyDecision.ALLOW);
    }
  });

  it('preserves quoted and escaped executable paths and rejects adjacent quote segments', async () => {
    const doubleQuoted = await createHarness();
    await doubleQuoted.approve('"tools/my script.py" foo');
    expect(await doubleQuoted.check('"tools/my script.py" bar')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await doubleQuoted.shouldConfirm('"tools/my script.py" bar')).toBe(
      false,
    );
    expect(await doubleQuoted.check('tools/my script.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );
    expect(await doubleQuoted.check('"tools/my script.py""2" foo')).toBe(
      PolicyDecision.ASK_USER,
    );

    const singleQuoted = await createHarness();
    await singleQuoted.approve("'tools/my script.py' foo");
    expect(await singleQuoted.check("'tools/my script.py' bar")).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await singleQuoted.check('tools/my script.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );

    const quotedNoSpace = await createHarness();
    await quotedNoSpace.approve('"tools/autotest.py" foo');
    expect(await quotedNoSpace.check('"tools/autotest.py" bar')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await quotedNoSpace.check('tools/autotest.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );

    const splitQuoted = await createHarness();
    await splitQuoted.approve('"tools/dir"/"my script.py" foo');
    expect(await splitQuoted.check('"tools/dir"/"my script.py" bar')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await splitQuoted.check('tools/dir/my script.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );

    const emptyWrapped = await createHarness();
    await emptyWrapped.approve('""tools/autotest.py"" foo');
    expect(await emptyWrapped.check('""tools/autotest.py"" bar')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await emptyWrapped.check('tools/autotest.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );

    const backslashEscaped = await createHarness();
    await backslashEscaped.approve('tools/my\\ script.py foo');
    expect(await backslashEscaped.check('tools/my\\ script.py bar')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await backslashEscaped.check('tools/my script.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );

    const unquoted = await createHarness();
    await unquoted.approve('tools/autotest.py foo');
    expect(await unquoted.check('tools/autotest.py"2" foo')).toBe(
      PolicyDecision.ASK_USER,
    );
  });

  it('preserves trailing backslash-escaped spaces in standalone, subshell, and chained commands', async () => {
    const harness = await createHarness();
    await harness.approve('tools/my\\  foo');
    expect(await harness.check('tools/my\\  bar')).toBe(PolicyDecision.ALLOW);
    expect(await harness.check('tools/my\\ ')).toBe(PolicyDecision.ALLOW);
    expect(await harness.check('(tools/my\\ )')).toBe(PolicyDecision.ALLOW);
    expect(await harness.check('tools/my\\ "2"')).toBe(PolicyDecision.ASK_USER);

    await harness.approve('tools/other.py ok');
    expect(await harness.check('tools/my\\  && tools/other.py ok')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await harness.check('tools/other.py ok && tools/my\\ ')).toBe(
      PolicyDecision.ALLOW,
    );
  });

  it('keeps inline environment variable assignments in the prefix and scopes saves to the session', async () => {
    const harness = await createHarness({ trustedFolder: false });
    await harness.approve(
      'FOO=1 tools/autotest.py foo',
      ToolConfirmationOutcome.ProceedAlwaysAndSave,
    );

    expect(await harness.check('FOO=1 tools/autotest.py bar')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await harness.check('FOO=2 tools/autotest.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );
    expect(await harness.check('tools/autotest.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );

    const dynamicRules = harness.policyEngine
      .getRules()
      .filter((r) => r.source === DYNAMIC_CONFIRMED_RULE_SOURCE);
    expect(dynamicRules).toHaveLength(1);
    expect(dynamicRules[0]?.priority).toBe(ALWAYS_ALLOW_PRIORITY);

    // Allow any queued async persistence step to flush before checking disk.
    await new Promise((resolve) => setTimeout(resolve, 25));
    await expect(fs.access(harness.userAutoSavedPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('preserves leading redirections in the approved prefix', async () => {
    const harness = await createHarness();
    await harness.approve('> out.txt tools/autotest.py foo');
    expect(await harness.check('> out.txt tools/autotest.py bar')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await harness.check('tools/autotest.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );
    expect(await harness.check('> out.txt tools/other.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );
  });

  it('matches tab-separated arguments without matching literal backslash-t', async () => {
    const harness = await createHarness();
    await harness.approve('tools/autotest.py foo');
    expect(await harness.check('tools/autotest.py\tfoo')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await harness.check('tools/autotest.py\\tfoo')).toBe(
      PolicyDecision.ASK_USER,
    );
  });

  it.each([ApprovalMode.DEFAULT, ApprovalMode.AUTO_EDIT])(
    'handles unspaced and subshell redirections consistently in %s mode',
    async (approvalMode) => {
      const redirectedCommands = [
        'tools/autotest.py>out.txt',
        'tools/autotest.py>>out.txt',
        'tools/autotest.py<in.txt',
        '(tools/autotest.py foo > out.txt)',
        '(tools/autotest.py foo) > out.txt',
      ];

      const harness = await createHarness({ approvalMode });
      await harness.approve('tools/autotest.py foo');
      for (const cmd of redirectedCommands) {
        expect(
          await harness.check(cmd),
          `Expected ASK_USER without allowRedirection for: ${cmd}`,
        ).toBe(PolicyDecision.ASK_USER);
      }

      await harness.approve('tools/autotest.py>out.txt');
      for (const cmd of redirectedCommands) {
        expect(
          await harness.check(cmd),
          `Expected ALLOW with allowRedirection for: ${cmd}`,
        ).toBe(PolicyDecision.ALLOW);
      }
    },
  );

  it('propagates allowRedirection across nested wrapped sub-commands', async () => {
    const harness = await createHarness();
    harness.policyEngine.addRule({
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.ALLOW,
      priority: ALWAYS_ALLOW_PRIORITY,
      argsPattern: compilePrefix('cat'),
      source: DYNAMIC_CONFIRMED_RULE_SOURCE,
    });
    harness.policyEngine.addRule({
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.ALLOW,
      priority: ALWAYS_ALLOW_PRIORITY,
      argsPattern: compilePrefix('echo'),
      allowRedirection: true,
      source: DYNAMIC_CONFIRMED_RULE_SOURCE,
    });
    harness.policyEngine.addRule({
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.ALLOW,
      priority: ALWAYS_ALLOW_PRIORITY,
      argsPattern: compilePrefix('tools/autotest.py'),
      allowRedirection: true,
      source: DYNAMIC_CONFIRMED_RULE_SOURCE,
    });

    expect(
      await harness.check('bash -c "(cat a.txt && echo b)" > out.txt'),
    ).toBe(PolicyDecision.ASK_USER);
    expect(await harness.check('bash -c "echo b && cat a.txt" > out.txt')).toBe(
      PolicyDecision.ASK_USER,
    );
    expect(
      await harness.check('bash -c "tools/autotest.py foo" > out.txt'),
    ).toBe(PolicyDecision.ALLOW);
  });

  it('does not upgrade redirections that capture trailing arguments after the target', async () => {
    const harness = await createHarness({ trustedFolder: true });
    harness.policyEngine.addRule({
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.ALLOW,
      priority: ALWAYS_ALLOW_PRIORITY,
      argsPattern: compilePrefix('git'),
      allowRedirection: true,
      source: DYNAMIC_CONFIRMED_RULE_SOURCE,
    });
    harness.policyEngine.addRule({
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.DENY,
      priority: 5,
      argsPattern: compilePrefix('git push'),
      source: 'Admin: test.toml',
    });

    expect(await harness.check('git>out.txt')).toBe(PolicyDecision.ALLOW);
    expect(await harness.check('git>out.txt push')).toBe(
      PolicyDecision.ASK_USER,
    );
    expect(await harness.check('(git >out.txt push)')).toBe(
      PolicyDecision.ASK_USER,
    );
    expect(await harness.check('git<<EOF push\nhi\nEOF')).toBe(
      PolicyDecision.ASK_USER,
    );
  });

  it('requires confirmation when bash command-name boundaries mismatch', async () => {
    const harness = await createHarness();
    for (const prefix of ['tools/x', '"tools/run"', 'echo', '0', 'ls']) {
      harness.policyEngine.addRule({
        toolName: SHELL_TOOL_NAME,
        decision: PolicyDecision.ALLOW,
        priority: ALWAYS_ALLOW_PRIORITY,
        argsPattern: compilePrefix(prefix),
        allowRedirection: true,
        source: DYNAMIC_CONFIRMED_RULE_SOURCE,
      });
    }

    for (const cmd of [
      'FOO="a"\\b tools/x',
      '0</dev/null tools/x',
      '"tools/run"\\-extra.sh',
      'echo hi && ""\\ls',
    ]) {
      expect(
        await harness.check(cmd),
        `Expected ASK_USER for: ${JSON.stringify(cmd)}`,
      ).toBe(PolicyDecision.ASK_USER);
    }
  });

  it('merges repeated in-memory approvals monotonically and partitions overlapping modes', async () => {
    const harness = await createHarness();
    await harness.approve('tools/autotest.py foo');
    await harness.approve('tools/autotest.py foo > out.txt');
    await harness.approve('tools/autotest.py $(echo ok)');

    expect(await harness.check('tools/autotest.py foo > out.txt')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await harness.check('tools/autotest.py $(echo ok)')).toBe(
      PolicyDecision.ALLOW,
    );

    // DEFAULT({}) -> AUTO_EDIT({redir}) -> DEFAULT({sub})
    const partitioned = await createHarness({
      approvalMode: ApprovalMode.DEFAULT,
    });
    const addDynamic = (
      modes: ApprovalMode[],
      flags: { allowRedirection?: boolean; allowCommandSubstitution?: boolean },
    ) => {
      partitioned.policyEngine.addRule({
        toolName: SHELL_TOOL_NAME,
        decision: PolicyDecision.ALLOW,
        priority: ALWAYS_ALLOW_PRIORITY,
        argsPattern: compilePrefix('tools/autotest.py'),
        modes,
        source: DYNAMIC_CONFIRMED_RULE_SOURCE,
        ...flags,
      });
    };
    partitioned.policyEngine.addRule({
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.ALLOW,
      priority: ALWAYS_ALLOW_PRIORITY,
      argsPattern: compilePrefix('echo'),
      source: DYNAMIC_CONFIRMED_RULE_SOURCE,
    });

    const fromDefault = [
      ApprovalMode.DEFAULT,
      ApprovalMode.AUTO_EDIT,
      ApprovalMode.YOLO,
    ];
    const fromAutoEdit = [ApprovalMode.AUTO_EDIT, ApprovalMode.YOLO];

    addDynamic(fromDefault, {});
    addDynamic(fromAutoEdit, { allowRedirection: true });
    addDynamic(fromDefault, { allowCommandSubstitution: true });

    partitioned.policyEngine.setApprovalMode(ApprovalMode.DEFAULT);
    expect(await partitioned.check('tools/autotest.py foo')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await partitioned.check('tools/autotest.py foo > out.txt')).toBe(
      PolicyDecision.ASK_USER,
    );
    expect(await partitioned.check('tools/autotest.py $(echo ok)')).toBe(
      PolicyDecision.ALLOW,
    );

    partitioned.policyEngine.setApprovalMode(ApprovalMode.AUTO_EDIT);
    expect(await partitioned.check('tools/autotest.py foo')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await partitioned.check('tools/autotest.py foo > out.txt')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await partitioned.check('tools/autotest.py $(echo ok)')).toBe(
      PolicyDecision.ALLOW,
    );

    // AUTO_EDIT({redir}) -> DEFAULT({})
    const reversed = await createHarness({
      approvalMode: ApprovalMode.DEFAULT,
    });
    reversed.policyEngine.addRule({
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.ALLOW,
      priority: ALWAYS_ALLOW_PRIORITY,
      argsPattern: compilePrefix('tools/autotest.py'),
      modes: fromAutoEdit,
      allowRedirection: true,
      source: DYNAMIC_CONFIRMED_RULE_SOURCE,
    });
    reversed.policyEngine.addRule({
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.ALLOW,
      priority: ALWAYS_ALLOW_PRIORITY,
      argsPattern: compilePrefix('tools/autotest.py'),
      modes: fromDefault,
      source: DYNAMIC_CONFIRMED_RULE_SOURCE,
    });

    expect(await reversed.check('tools/autotest.py foo')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await reversed.check('tools/autotest.py foo > out.txt')).toBe(
      PolicyDecision.ASK_USER,
    );
    reversed.policyEngine.setApprovalMode(ApprovalMode.AUTO_EDIT);
    expect(await reversed.check('tools/autotest.py foo > out.txt')).toBe(
      PolicyDecision.ALLOW,
    );
  });

  it('keeps auto-saved.toml rules immutable, preserves preceding equal-priority DENY, and does not promote non-overlapping modes', async () => {
    const fromDefault = [
      ApprovalMode.DEFAULT,
      ApprovalMode.AUTO_EDIT,
      ApprovalMode.YOLO,
    ];
    const fromAutoEdit = [ApprovalMode.AUTO_EDIT, ApprovalMode.YOLO];

    // Workspace auto-saved.toml at 3.95
    const wsSavedRule: PolicyRule = {
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.ALLOW,
      priority: ALWAYS_ALLOW_PRIORITY,
      argsPattern: compilePrefix('tools/autotest.py'),
      modes: fromDefault,
      source: 'Workspace: auto-saved.toml',
    };
    const wsHarness = await createHarness();
    wsHarness.policyEngine.addRule(wsSavedRule);
    expect(await wsHarness.check('tools/autotest.py foo > out.txt')).toBe(
      PolicyDecision.ASK_USER,
    );
    await wsHarness.approve('tools/autotest.py foo > out.txt');
    expect(await wsHarness.check('tools/autotest.py foo > out.txt')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(wsSavedRule.allowRedirection).toBeUndefined();

    // User auto-saved.toml at 4.95 with AUTO_EDIT/YOLO only, plus a 4.5 ASK_USER
    // rule in DEFAULT and a preceding 4.95 DENY rule for a specific sub-argument.
    const userSavedRule: PolicyRule = {
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.ALLOW,
      priority: USER_ALWAYS_ALLOW_PRIORITY,
      argsPattern: compilePrefix('tools/autotest.py'),
      modes: fromAutoEdit,
      source: 'User: auto-saved.toml',
    };
    const userHarness = await createHarness({
      approvalMode: ApprovalMode.DEFAULT,
    });
    userHarness.policyEngine.addRule({
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.DENY,
      priority: USER_ALWAYS_ALLOW_PRIORITY,
      argsPattern: compilePrefix('tools/autotest.py blocked'),
      source: 'User: custom.toml',
    });
    userHarness.policyEngine.addRule(userSavedRule);
    userHarness.policyEngine.addRule({
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.ASK_USER,
      priority: USER_POLICY_TIER + 0.5,
      argsPattern: compilePrefix('tools/autotest.py'),
      modes: [ApprovalMode.DEFAULT],
      source: 'User: custom.toml',
    });

    userHarness.policyEngine.addRule({
      toolName: SHELL_TOOL_NAME,
      decision: PolicyDecision.ALLOW,
      priority: ALWAYS_ALLOW_PRIORITY,
      argsPattern: compilePrefix('tools/autotest.py'),
      modes: fromDefault,
      allowRedirection: true,
      source: DYNAMIC_CONFIRMED_RULE_SOURCE,
    });

    expect(userSavedRule.allowRedirection).toBeUndefined();
    // DEFAULT was not promoted above the 4.5 user-tier ASK_USER rule.
    expect(await userHarness.check('tools/autotest.py foo > out.txt')).toBe(
      PolicyDecision.ASK_USER,
    );
    // AUTO_EDIT is upgraded at 4.95 while the preceding 4.95 DENY still wins.
    userHarness.policyEngine.setApprovalMode(ApprovalMode.AUTO_EDIT);
    expect(await userHarness.check('tools/autotest.py foo > out.txt')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await userHarness.check('tools/autotest.py blocked')).toBe(
      PolicyDecision.DENY,
    );
  });

  it('round-trips quoted command prefixes through auto-saved.toml', async () => {
    const harness = await createHarness();
    await harness.approve(
      '"tools/my script.py" foo',
      ToolConfirmationOutcome.ProceedAlwaysAndSave,
    );

    await vi.waitFor(async () => {
      await fs.access(harness.userAutoSavedPath);
    });

    const loaded = await loadPoliciesFromToml(
      [harness.userPoliciesDir],
      () => USER_POLICY_TIER,
    );
    expect(loaded.errors).toEqual([]);
    expect(loaded.rules).toHaveLength(1);

    const reloadedEngine = new PolicyEngine({
      ...harness.policyEngineConfig,
      rules: [...(harness.policyEngineConfig.rules ?? []), ...loaded.rules],
      approvalMode: ApprovalMode.DEFAULT,
    });
    const checkReloaded = async (command: string) =>
      (
        await reloadedEngine.check(
          { name: SHELL_TOOL_NAME, args: { command } },
          undefined,
        )
      ).decision;

    expect(await checkReloaded('"tools/my script.py" bar')).toBe(
      PolicyDecision.ALLOW,
    );
    expect(await checkReloaded('tools/my script.py foo')).toBe(
      PolicyDecision.ASK_USER,
    );
    expect(await checkReloaded('"tools/my script.py""2" foo')).toBe(
      PolicyDecision.ASK_USER,
    );
  });
});
