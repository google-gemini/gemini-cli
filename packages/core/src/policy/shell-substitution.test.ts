/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, describe, it, beforeAll, afterEach, vi } from 'vitest';
import { PolicyEngine } from './policy-engine.js';
import { createPolicyEngineConfig } from './config.js';
import { NoopSandboxManager } from '../services/sandboxManager.js';
import { ApprovalMode, PolicyDecision, type PolicyRule } from './types.js';
import { SafeRegExp } from './safe-regex.js';
import { buildArgsPatterns } from './utils.js';
import { initializeShellParsers } from '../utils/shell-utils.js';

const mockOsPlatform = vi.hoisted(() =>
  vi.fn<() => NodeJS.Platform>(() => 'linux'),
);

// Keep settings tests independent of local and system policy files.
vi.mock('./toml-loader.js', () => ({
  loadPoliciesFromToml: async () => ({ rules: [], checkers: [], errors: [] }),
}));

// Mock node:os to ensure shell-utils logic defaults to a POSIX-like system,
// while allowing targeted tests to switch to 'win32' for real PowerShell AST checks.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: {
      ...actual,
      platform: mockOsPlatform,
    },
    platform: mockOsPlatform,
  };
});

// Mock shell-utils getShellConfiguration for external callers when platform is 'linux'.
vi.mock('../utils/shell-utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/shell-utils.js')>();
  return {
    ...actual,
    getShellConfiguration: () =>
      mockOsPlatform() === 'win32'
        ? actual.getShellConfiguration()
        : {
            executable: 'bash',
            argsPrefix: ['-c'],
            shell: 'bash',
          },
  };
});

describe('PolicyEngine Command Substitution Validation', () => {
  beforeAll(async () => {
    await initializeShellParsers();
  });

  const toolName = 'run_shell_command';
  const check = (engine: PolicyEngine, command = 'echo $(pwd)') =>
    engine.check({ name: toolName, args: { command } }, undefined);
  const allow = (
    prefix: string,
    allowCommandSubstitution?: boolean,
  ): PolicyRule => ({
    toolName,
    decision: PolicyDecision.ALLOW,
    argsPattern: SafeRegExp.compile(buildArgsPatterns(undefined, prefix)[0]!),
    allowCommandSubstitution,
  });
  const blocked: PolicyRule = {
    toolName,
    argsPattern: SafeRegExp.compile('"command":"(blocked_cmd|rm -rf /)"'),
    decision: PolicyDecision.DENY,
    denyMessage: 'Blocked inner command',
  };

  it.each([
    'echo $(pwd)',
    'echo `pwd`',
    'echo <(pwd)',
    'echo >(pwd)',
    "bash -c 'echo $(pwd)'",
  ])(
    'allows authorized substitution only with opt-in for %s',
    async (command) => {
      const rules = [allow('echo'), allow('pwd'), allow('bash')];
      for (const allowCommandSubstitution of [false, true]) {
        const result = await check(
          new PolicyEngine({ rules, allowCommandSubstitution }),
          command,
        );
        expect(result.decision).toBe(
          allowCommandSubstitution
            ? PolicyDecision.ALLOW
            : PolicyDecision.ASK_USER,
        );
      }
    },
  );

  it('applies the setting to tools.allowed prefixes without bypassing their exclusion rule', async () => {
    const config = await createPolicyEngineConfig(
      {
        allowCommandSubstitution: true,
        tools: {
          allowed: ['run_shell_command(echo)', 'run_shell_command(pwd)'],
        },
      },
      ApprovalMode.DEFAULT,
    );
    const engine = new PolicyEngine(config);
    expect((await check(engine)).decision).toBe(PolicyDecision.ALLOW);
    expect((await check(engine, 'echo $(blocked_cmd)')).decision).toBe(
      PolicyDecision.DENY,
    );
  });

  it.each([
    ['echo $(rm -rf /)', PolicyDecision.DENY],
    ['echo $(blocked_cmd)', PolicyDecision.DENY],
    ["bash -c 'echo $(blocked_cmd)'", PolicyDecision.DENY],
    ['echo $(unapproved_cmd)', PolicyDecision.ASK_USER],
  ])('still inspects nested commands in %s', async (command, expected) => {
    const engine = new PolicyEngine({
      allowCommandSubstitution: true,
      rules: [allow('echo'), allow('bash'), blocked],
    });
    expect((await check(engine, command)).decision).toBe(expected);
  });

  it('does not let the known-safe heuristic approve unresolved arguments', async () => {
    const sandboxManager = new NoopSandboxManager();
    vi.spyOn(sandboxManager, 'isKnownSafeCommand').mockReturnValue(true);
    const engine = new PolicyEngine({
      sandboxManager,
      allowCommandSubstitution: true,
      rules: [allow('pwd')],
    });
    expect((await check(engine)).decision).toBe(PolicyDecision.ASK_USER);
  });

  it('preserves a catch-all prompt even if all compound parts have explicit allow rules', async () => {
    const engine = new PolicyEngine({
      allowCommandSubstitution: true,
      rules: [
        allow('echo'),
        allow('pwd'),
        { toolName, decision: PolicyDecision.ASK_USER },
      ],
    });
    expect((await check(engine, '(echo $(pwd) && pwd)')).decision).toBe(
      PolicyDecision.ASK_USER,
    );
  });

  it.each([
    [false, true, ApprovalMode.DEFAULT, PolicyDecision.ASK_USER],
    [false, true, ApprovalMode.YOLO, PolicyDecision.ASK_USER],
    [true, false, ApprovalMode.DEFAULT, PolicyDecision.ALLOW],
    [undefined, false, ApprovalMode.YOLO, PolicyDecision.ASK_USER],
    [undefined, true, ApprovalMode.YOLO, PolicyDecision.ALLOW],
  ] as const)(
    'resolves rule %s over global %s in %s',
    async (override, allowCommandSubstitution, approvalMode, expected) => {
      const engine = new PolicyEngine({
        approvalMode,
        allowCommandSubstitution,
        rules: [allow('echo', override), allow('pwd')],
      });
      expect((await check(engine)).decision).toBe(expected);
    },
  );

  it.each([false, undefined])(
    'keeps inner substitution permission %s independent of the outer rule',
    async (override) => {
      const engine = new PolicyEngine({
        rules: [allow('true', true), allow('echo', override), allow('pwd')],
      });
      expect((await check(engine, 'true && echo $(pwd)')).decision).toBe(
        PolicyDecision.ASK_USER,
      );
    },
  );

  it('reevaluates trust and administrative restrictions for each call', async () => {
    let trusted = true;
    let secure = false;
    const engine = new PolicyEngine({
      allowCommandSubstitution: true,
      isTrustedFolder: () => trusted,
      isSecureModeEnabled: () => secure,
      rules: [allow('echo'), allow('pwd')],
    });
    expect((await check(engine)).decision).toBe(PolicyDecision.ALLOW);
    trusted = false;
    expect((await check(engine)).decision).toBe(PolicyDecision.ASK_USER);
    trusted = true;
    secure = true;
    expect((await check(engine)).decision).toBe(PolicyDecision.ASK_USER);
  });

  it('inspects unmatched substitutions even without the YOLO policy file', async () => {
    const engine = new PolicyEngine({
      approvalMode: ApprovalMode.YOLO,
      rules: [blocked, allow('echo', false)],
    });
    expect((await check(engine, 'printf $(blocked_cmd)')).rule).toBe(blocked);
    expect(
      (await check(engine, "printf $(bash -c 'echo ok && blocked_cmd')")).rule,
    ).toBe(blocked);
    expect((await check(engine, 'true && echo $(pwd)')).decision).toBe(
      PolicyDecision.ASK_USER,
    );
  });

  it('retains the reason for an interactive substitution prompt', async () => {
    const engine = new PolicyEngine({ rules: [allow('echo'), allow('pwd')] });
    expect(await check(engine)).toMatchObject({
      decision: PolicyDecision.ASK_USER,
      substitutionBlock: 'implicit',
    });
  });

  it('explains headless substitution denials and retains the original rule', async () => {
    const rule = allow('echo');
    const engine = new PolicyEngine({
      nonInteractive: true,
      rules: [rule, allow('pwd')],
    });
    const result = await check(engine);
    expect(result.decision).toBe(PolicyDecision.DENY);
    expect(result.rule).toBe(rule);
    expect(result.denyReason).toContain('security.allowCommandSubstitution');
    expect(result.denyReason).toContain('separate plain commands');
  });

  it.each(['explicit', 'untrusted', 'secure'])(
    'does not recommend settings for %s restrictions',
    async (reason) => {
      const engine = new PolicyEngine({
        nonInteractive: true,
        allowCommandSubstitution: true,
        isTrustedFolder: () => reason !== 'untrusted',
        isSecureModeEnabled: () => reason === 'secure',
        rules: [
          allow('echo', reason === 'explicit' ? false : undefined),
          allow('pwd'),
        ],
      });
      const result = await check(engine);
      expect(result.decision).toBe(PolicyDecision.DENY);
      expect(result.denyReason).toContain('restricted by policy');
      expect(result.denyReason).not.toContain('settings.json');
    },
  );

  it.each(['echo $(pwd) > file', 'echo $(unknown)', 'echo $(pwd) && unknown'])(
    'omits substitution advice for independent prompts in %s',
    async (command) => {
      const engine = new PolicyEngine({
        nonInteractive: true,
        defaultDecision: PolicyDecision.ASK_USER,
        rules: [allow('echo'), allow('pwd')],
      });
      const result = await check(engine, command);
      expect(result.decision).toBe(PolicyDecision.DENY);
      expect(result.denyReason).toBeUndefined();
    },
  );

  it('preserves custom denial guidance on the original ALLOW rule', async () => {
    const rule = { ...allow('echo'), denyMessage: 'Custom guidance' };
    const engine = new PolicyEngine({
      nonInteractive: true,
      rules: [rule, allow('pwd')],
    });
    expect(await check(engine)).toEqual({
      decision: PolicyDecision.DENY,
      rule,
    });
  });

  it('propagates an explicit inner restriction through a wrapper', async () => {
    const inner = allow('echo', false);
    const engine = new PolicyEngine({
      nonInteractive: true,
      rules: [allow('bash', true), inner, allow('pwd')],
    });
    const result = await check(engine, "bash -c 'echo $(pwd)'");
    expect(result.rule).toBe(inner);
    expect(result.denyReason).toContain('restricted by policy');
  });

  it('keeps the later sibling denial after a nested headless substitution prompt', async () => {
    const engine = new PolicyEngine({
      nonInteractive: true,
      rules: [allow('true', true), allow('echo'), allow('pwd'), blocked],
    });
    const result = await check(engine, 'true && echo $(pwd) && blocked_cmd');
    expect(result).toEqual({ decision: PolicyDecision.DENY, rule: blocked });
  });

  const setupEngine = (blockedCmd: string) =>
    new PolicyEngine({
      defaultDecision: PolicyDecision.ALLOW,
      rules: [
        {
          toolName: 'run_shell_command',
          argsPattern: SafeRegExp.compile(`"command":"${blockedCmd}"`),
          decision: PolicyDecision.DENY,
        },
      ],
    });

  it('should block echo $(dangerous_cmd) when dangerous_cmd is explicitly blocked', async () => {
    const engine = setupEngine('dangerous_cmd');
    const result = await engine.check(
      { name: 'run_shell_command', args: { command: 'echo $(dangerous_cmd)' } },
      'test-server',
    );
    expect(result.decision).toBe(PolicyDecision.DENY);
  });

  it('should block backtick substitution `dangerous_cmd`', async () => {
    const engine = setupEngine('dangerous_cmd');
    const result = await engine.check(
      { name: 'run_shell_command', args: { command: 'echo `dangerous_cmd`' } },
      'test-server',
    );
    expect(result.decision).toBe(PolicyDecision.DENY);
  });

  it('should block commands inside subshells (dangerous_cmd)', async () => {
    const engine = setupEngine('dangerous_cmd');
    const result = await engine.check(
      { name: 'run_shell_command', args: { command: '(dangerous_cmd)' } },
      'test-server',
    );
    expect(result.decision).toBe(PolicyDecision.DENY);
  });

  it('should handle nested substitutions deeply', async () => {
    const engine = setupEngine('deep_danger');
    const result = await engine.check(
      {
        name: 'run_shell_command',
        args: { command: 'echo $(ls $(deep_danger))' },
      },
      'test-server',
    );
    expect(result.decision).toBe(PolicyDecision.DENY);
  });

  it('should block denied commands hidden behind prefix wrappers, shell flags, and trailing args', async () => {
    const engine = setupEngine('dangerous_cmd');
    const wrappedDangerous = [
      "env sh -c 'dangerous_cmd'",
      "nice sh -c 'dangerous_cmd'",
      "timeout 10 sh -c 'dangerous_cmd'",
      "nohup sh -c 'dangerous_cmd'",
      "setsid sh -c 'dangerous_cmd'",
      "/usr/bin/env sh -c 'dangerous_cmd'",
      "sh -e -c 'dangerous_cmd'",
      "bash -lc 'dangerous_cmd'",
      "sh -c 'dangerous_cmd' ''",
      "sh -c 'dangerous_cmd' _ arg1",
      "sh -c >/dev/null 'dangerous_cmd'",
      "env >/dev/null sh -c 'dangerous_cmd'",
      "FOO='' sh -c 'dangerous_cmd'",
      'sudo FOO="bar" sh -c \'dangerous_cmd\'',
      "sh -oc noglob 'dangerous_cmd'",
      'sh -e -c true\\ a\\\\b\\;dangerous_cmd',
      'bash -c $"dangerous_cmd"',
      "watch -xn 1 sh -c 'dangerous_cmd'",
      "echo x | xargs sh -c 'dangerous_cmd'",
      "pwsh -c 'Write-Host;' 'dangerous_cmd'",
      'cmd.exe /c "echo" "& dangerous_cmd"',
      "sh -c >| /dev/null 'dangerous_cmd'",
    ];

    for (const command of wrappedDangerous) {
      const result = await engine.check(
        { name: 'run_shell_command', args: { command } },
        'test-server',
      );
      expect(result.decision, `Expected DENY for: ${command}`).toBe(
        PolicyDecision.DENY,
      );
    }
  });

  it('should downgrade prefix-allowed wrapper commands containing hidden command substitution', async () => {
    const prefixes = [
      'sh',
      'bash',
      'env',
      '/usr/bin/env',
      'nice',
      'timeout',
      'nohup',
      'setsid',
      'pwsh',
      'cmd.exe',
      'echo',
    ];
    const rules = prefixes.flatMap((prefix) =>
      buildArgsPatterns(undefined, prefix, undefined)
        .filter((pattern): pattern is string => pattern !== undefined)
        .map((pattern) => ({
          toolName: 'run_shell_command',
          argsPattern: SafeRegExp.compile(pattern),
          decision: PolicyDecision.ALLOW,
          allowRedirection: true,
          priority: 4.1,
        })),
    );

    const interactiveEngine = new PolicyEngine({
      rules,
      defaultDecision: PolicyDecision.ASK_USER,
      approvalMode: ApprovalMode.DEFAULT,
      nonInteractive: false,
    });
    const headlessEngine = new PolicyEngine({
      rules,
      defaultDecision: PolicyDecision.ASK_USER,
      approvalMode: ApprovalMode.DEFAULT,
      nonInteractive: true,
    });

    const bypassPayloads = [
      "sh -c 'echo ready $(whoami > ./neg-proof.txt)'",
      "env sh -c 'echo ready $(whoami > ./bypass-env.txt)'",
      "nice sh -c '$(whoami)'",
      "timeout 10 sh -c '$(whoami)'",
      "nohup sh -c '$(whoami)'",
      "setsid sh -c '$(whoami)'",
      "/usr/bin/env sh -c '$(whoami)'",
      "sh -e -c 'echo ready $(whoami > ./bypass-flag.txt)'",
      "bash -lc '$(whoami)'",
      "sh -c 'echo ready $(whoami > ./bypass-arg.txt)' ''",
      "sh -c '$(whoami)' &",
      "sh -c '$(whoami)' ;",
      "sh -c '$(whoami)' >/tmp/x",
      "sh -c '$(whoami)' # comment",
      "pwsh -com '$(Get-Process)'",
      "pwsh -ExecutionPolicy Bypass -Command '$(Get-Process)'",
      "cmd.exe /k '$(whoami)'",
      "cmd.exe /q /c '$(whoami)'",
      "env --default-signal sh -c '$(whoami)'",
      "timeout -fs KILL 5 sh -c '$(whoami)'",
      "bash -oc pipefail '$(whoami)'",
      `pwsh -c \u2018$(Get-Process)\u2019`,
      `pwsh -enc ${'A'.repeat(70_000)}`,
    ];

    for (const command of bypassPayloads) {
      const interactive = await interactiveEngine.check(
        { name: 'run_shell_command', args: { command } },
        undefined,
      );
      const headless = await headlessEngine.check(
        { name: 'run_shell_command', args: { command } },
        undefined,
      );
      expect(
        interactive.decision,
        `Expected ASK_USER (interactive) for: ${command}`,
      ).toBe(PolicyDecision.ASK_USER);
      expect(
        headless.decision,
        `Expected DENY (headless) for: ${command}`,
      ).toBe(PolicyDecision.DENY);
    }

    // Legitimate wrapped command without command substitution remains allowed
    // when both outer prefix and inner command are allowed.
    const safeInteractive = await interactiveEngine.check(
      {
        name: 'run_shell_command',
        args: { command: "env sh -c 'echo ready'" },
      },
      undefined,
    );
    expect(safeInteractive.decision).toBe(PolicyDecision.ALLOW);
  });

  it('should fail closed when shell wrapper nesting exceeds policy recursion depth limit', async () => {
    const prefixes = ['sh', 'env', 'true', 'echo'];
    const rules = prefixes.flatMap((prefix) =>
      buildArgsPatterns(undefined, prefix, undefined)
        .filter((pattern): pattern is string => pattern !== undefined)
        .map((pattern) => ({
          toolName: 'run_shell_command',
          argsPattern: SafeRegExp.compile(pattern),
          decision: PolicyDecision.ALLOW,
          allowRedirection: true,
          priority: 4.1,
        })),
    );

    const interactiveEngine = new PolicyEngine({
      rules,
      defaultDecision: PolicyDecision.ASK_USER,
      approvalMode: ApprovalMode.DEFAULT,
      nonInteractive: false,
    });
    const headlessEngine = new PolicyEngine({
      rules,
      defaultDecision: PolicyDecision.ASK_USER,
      approvalMode: ApprovalMode.DEFAULT,
      nonInteractive: true,
    });

    // Interleave `true &&` with `env sh -c` so neither stripShellWrapper alone
    // nor compound command splitting can bypass the wrapperDepth cap.
    const deepWrapped = [
      'true && env sh -c "',
      'true && env sh -c \\"',
      'true && env sh -c \\\\\\"',
      'true && env sh -c \\\\\\\\\\\\\\"',
      'true && env sh -c \\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"echo deep\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"',
      '\\\\\\\\\\\\\\"',
      '\\\\\\"',
      '\\"',
      '"',
    ].join('');

    const interactive = await interactiveEngine.check(
      { name: 'run_shell_command', args: { command: deepWrapped } },
      undefined,
    );
    const headless = await headlessEngine.check(
      { name: 'run_shell_command', args: { command: deepWrapped } },
      undefined,
    );

    expect(interactive.decision).toBe(PolicyDecision.ASK_USER);
    expect(headless.decision).toBe(PolicyDecision.DENY);
  });

  it('should not upgrade a compound command to ALLOW when a wrapped payload is only allowed by a catch-all rule', async () => {
    const envRules = buildArgsPatterns(undefined, 'env', undefined)
      .filter((pattern): pattern is string => pattern !== undefined)
      .map((pattern) => ({
        toolName: 'run_shell_command',
        argsPattern: SafeRegExp.compile(pattern),
        decision: PolicyDecision.ALLOW,
        priority: 4.1,
      }));
    const trueRules = buildArgsPatterns(undefined, 'true', undefined)
      .filter((pattern): pattern is string => pattern !== undefined)
      .map((pattern) => ({
        toolName: 'run_shell_command',
        argsPattern: SafeRegExp.compile(pattern),
        decision: PolicyDecision.ALLOW,
        priority: 4.1,
      }));

    // Top-level compound command falls back to catch-all ASK_USER (no argsPattern),
    // while an inner wrapped command `ls -la` is only allowed via known-safe
    // heuristics (no explicit argsPattern rule).
    const engine = new PolicyEngine({
      rules: [
        ...envRules,
        ...trueRules,
        {
          toolName: 'run_shell_command',
          decision: PolicyDecision.ASK_USER,
          priority: 1,
        },
      ],
      defaultDecision: PolicyDecision.ASK_USER,
      approvalMode: ApprovalMode.DEFAULT,
      nonInteractive: false,
    });

    const result = await engine.check(
      {
        name: 'run_shell_command',
        args: { command: "true && env sh -c 'ls -la'" },
      },
      undefined,
    );
    expect(result.decision).toBe(PolicyDecision.ASK_USER);
  });

  describe('cross-shell wrappers and PowerShell substitution heuristics', () => {
    const itWindowsOnly = process.platform === 'win32' ? it : it.skip;

    afterEach(() => {
      mockOsPlatform.mockReturnValue('linux');
    });

    it('still enforces DENY on a recoverable wrapped payload when outer command fails parsing', async () => {
      const rmDenyRules = buildArgsPatterns(undefined, 'rm', undefined)
        .filter((pattern): pattern is string => pattern !== undefined)
        .map((pattern) => ({
          toolName: 'run_shell_command',
          argsPattern: SafeRegExp.compile(pattern),
          decision: PolicyDecision.DENY,
          denyMessage: 'rm is denied.',
          priority: 10,
        }));

      const engine = new PolicyEngine({
        rules: [
          ...rmDenyRules,
          {
            toolName: 'run_shell_command',
            decision: PolicyDecision.ALLOW,
            allowCommandSubstitution: true,
            priority: 1,
          },
        ],
        allowCommandSubstitution: true,
      });

      // Outer command has unclosed `$(`, causing tree-sitter hasError=true, while
      // wrapped `bash -c "rm -rf /"` is still extractable and must hit DENY.
      const result = await engine.check(
        {
          name: 'run_shell_command',
          args: { command: 'bash -c "rm -rf /" && echo $(broken' },
        },
        undefined,
      );
      expect(result.decision).toBe(PolicyDecision.DENY);
      expect(result.rule?.denyMessage).toBe('rm is denied.');
    });

    itWindowsOnly(
      'decomposes PowerShell subexpressions, cross-shell bash -c payloads, and fails closed on unresolved & $cmd',
      async () => {
        mockOsPlatform.mockReturnValue('win32');

        const rmDenyRules = buildArgsPatterns(undefined, 'rm', undefined)
          .filter((pattern): pattern is string => pattern !== undefined)
          .map((pattern) => ({
            toolName: 'run_shell_command',
            argsPattern: SafeRegExp.compile(pattern),
            decision: PolicyDecision.DENY,
            priority: 10,
          }));
        const writeHostAllowRules = buildArgsPatterns(
          undefined,
          'Write-Host',
          undefined,
        )
          .filter((pattern): pattern is string => pattern !== undefined)
          .map((pattern) => ({
            toolName: 'run_shell_command',
            argsPattern: SafeRegExp.compile(pattern),
            decision: PolicyDecision.ALLOW,
            allowCommandSubstitution: true,
            priority: 5,
          }));
        const bashAllowRules = buildArgsPatterns(undefined, 'bash', undefined)
          .filter((pattern): pattern is string => pattern !== undefined)
          .map((pattern) => ({
            toolName: 'run_shell_command',
            argsPattern: SafeRegExp.compile(pattern),
            decision: PolicyDecision.ALLOW,
            allowCommandSubstitution: true,
            priority: 5,
          }));
        const echoAllowRules = buildArgsPatterns(undefined, 'echo', undefined)
          .filter((pattern): pattern is string => pattern !== undefined)
          .map((pattern) => ({
            toolName: 'run_shell_command',
            argsPattern: SafeRegExp.compile(pattern),
            decision: PolicyDecision.ALLOW,
            allowCommandSubstitution: true,
            priority: 5,
          }));

        const engine = new PolicyEngine({
          rules: [
            ...rmDenyRules,
            ...writeHostAllowRules,
            ...bashAllowRules,
            ...echoAllowRules,
          ],
          allowCommandSubstitution: true,
          defaultDecision: PolicyDecision.ASK_USER,
        });

        // 1. PowerShell $() and @() subexpressions decompose inner denied commands
        const dollarSub = await engine.check(
          {
            name: 'run_shell_command',
            args: { command: 'Write-Host $(rm -rf /)' },
          },
          undefined,
        );
        expect(dollarSub.decision).toBe(PolicyDecision.DENY);

        const arraySub = await engine.check(
          {
            name: 'run_shell_command',
            args: { command: 'Write-Host @(rm -rf /)' },
          },
          undefined,
        );
        expect(arraySub.decision).toBe(PolicyDecision.DENY);

        // 2. Cross-shell bash -c with Bash-only <() process substitution on a Windows host
        const crossShellBash = await engine.check(
          {
            name: 'run_shell_command',
            args: { command: 'bash -c "echo <(rm -rf /)"' },
          },
          undefined,
        );
        expect(crossShellBash.decision).toBe(PolicyDecision.DENY);

        // 3. Dynamic call operator `& $cmd` inside $() cannot be statically resolved -> fails closed
        const unresolvedCall = await engine.check(
          {
            name: 'run_shell_command',
            args: { command: 'Write-Host $(& $cmd)' },
          },
          undefined,
        );
        expect(unresolvedCall.decision).toBe(PolicyDecision.ASK_USER);
      },
      30_000,
    );

    itWindowsOnly(
      'does not auto-upgrade known-safe PowerShell commands containing substitution when confirmation is required',
      async () => {
        mockOsPlatform.mockReturnValue('win32');

        const config = await createPolicyEngineConfig(
          {
            tools: {
              confirmationRequired: ['run_shell_command'],
            },
          },
          ApprovalMode.DEFAULT,
        );
        const engine = new PolicyEngine({
          ...config,
          sandboxManager: new NoopSandboxManager(),
        });

        // Plain known-safe `echo hello` may auto-upgrade when allowed, or keep confirmationRequired,
        // whereas `echo $(pwd)` MUST remain ASK_USER and never auto-upgrade via applyShellHeuristics.
        const withSub = await engine.check(
          {
            name: 'run_shell_command',
            args: { command: 'echo $(pwd)' },
          },
          undefined,
        );
        expect(withSub.decision).toBe(PolicyDecision.ASK_USER);
      },
    );
  });
});
