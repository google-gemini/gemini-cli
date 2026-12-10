/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PolicyEngine } from './policy-engine.js';
import { ApprovalMode, PolicyDecision, type PolicyRule } from './types.js';
import { NoopSandboxManager } from '../services/sandboxManager.js';
import { initializeShellParsers } from '../utils/shell-utils.js';
import { buildArgsPatterns } from './utils.js';
import { SafeRegExp } from './safe-regex.js';

// Force POSIX shell semantics consistently across hosts (including Windows CI).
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

const ALLOW_ALL_SHELL_RULE: PolicyRule = {
  toolName: 'run_shell_command',
  decision: PolicyDecision.ALLOW,
  priority: 4.1,
};

describe('PolicyEngine - Git safety and untrusted workspace enforcement', () => {
  let tempRoot: string;
  let workspace: string;
  let subDir: string;
  let outsideDir: string;

  beforeAll(async () => {
    await initializeShellParsers();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gcli-git-safety-'));
    workspace = path.join(tempRoot, 'workspace');
    subDir = path.join(workspace, 'sub');
    outsideDir = path.join(tempRoot, 'outside');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(path.join(workspace, 'a', 'b'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(
      workspace,
      path.join(workspace, 'a', 'b', 'link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  });

  afterAll(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  describe('untrusted workspace with catch-all ALLOW rule', () => {
    const wrappedAndPrefixedGitCommands = [
      'git diff',
      'bash -c "git diff"',
      'bash -lc "git diff"',
      'zsh -c "git diff"',
      'zsh -lc "git diff"',
      'sh -c "git diff"',
      'sh -lc "git diff"',
      'cmd /c "git diff"',
      'cmd.exe /c "git diff"',
      'powershell -Command "git diff"',
      'pwsh -c "git diff"',
      'nice git diff',
      'command git diff',
      'exec git diff',
      'nohup git diff',
      'timeout 5 git diff',
      'env -i git diff',
      'sudo -u root git diff',
      'echo hi\ngit diff',
      'bash -lc "echo hi\ngit diff"',
      '"C:\\Program Files\\Git\\bin\\git.exe" diff',
      'C:\\Git\\bin\\git.exe diff',
      'eval "git diff"',
      'env -S "git diff"',
      'watch git diff',
      'echo x | xargs git diff',
      'echo $(git diff)',
      '(git diff)',
      '{ git diff; }',
      '! git diff',
      // UTF-16LE base64 of `git diff`
      'pwsh -enc ZwBpAHQAIABkAGkAZgBmAA==',
      "pwsh -c 'if ($true) { git diff }'",
      "pwsh -c 'echo $(git diff)'",
      "pwsh -c 'echo @(git diff)'",
      'cmd /c ".\\git.exe diff"',
      'cmd /c "..\\Git\\bin\\git.exe diff"',
      'cmd /c "\\Git\\bin\\git.exe diff"',
      'cmd /c "bin\\git.exe diff"',
      'cmd /c "git.cmd diff"',
      'cmd /c "git.bat diff"',
    ];

    it.each(wrappedAndPrefixedGitCommands)(
      'forces ASK_USER for Git command in untrusted workspace: %s',
      async (command) => {
        const engine = new PolicyEngine({
          rules: [ALLOW_ALL_SHELL_RULE],
          approvalMode: ApprovalMode.DEFAULT,
          sandboxManager: new NoopSandboxManager({ workspace }),
          isTrustedFolder: () => false,
        });

        const result = await engine.check(
          { name: 'run_shell_command', args: { command, dir_path: workspace } },
          undefined,
        );
        expect(result.decision).toBe(PolicyDecision.ASK_USER);
      },
    );
  });

  describe('untrusted workspace in default interactive mode', () => {
    it.each([
      'bash -lc "git diff"',
      'zsh -lc "git diff"',
      'bash -c "git diff"',
      'zsh -c "git diff"',
    ])(
      'blocks wrapped Git command before known-safe auto-approval: %s',
      async (command) => {
        const sandboxManager = new NoopSandboxManager({ workspace });
        const isKnownSafeSpy = vi.spyOn(sandboxManager, 'isKnownSafeCommand');

        const engine = new PolicyEngine({
          approvalMode: ApprovalMode.DEFAULT,
          sandboxManager,
          isTrustedFolder: () => false,
        });

        const result = await engine.check(
          { name: 'run_shell_command', args: { command, dir_path: workspace } },
          undefined,
        );
        expect(result.decision).toBe(PolicyDecision.ASK_USER);
        expect(isKnownSafeSpy).not.toHaveBeenCalled();
      },
    );

    it('still allows safe non-git commands (including wrapped ls and echo git) in untrusted workspace', async () => {
      const engine = new PolicyEngine({
        approvalMode: ApprovalMode.DEFAULT,
        sandboxManager: new NoopSandboxManager({ workspace }),
        isTrustedFolder: () => false,
      });

      for (const command of ['echo git', 'bash -lc "ls -la"', 'ls -la']) {
        const result = await engine.check(
          { name: 'run_shell_command', args: { command, dir_path: workspace } },
          undefined,
        );
        expect(result.decision, `Expected ALLOW for: ${command}`).toBe(
          PolicyDecision.ALLOW,
        );
      }
    });
  });

  describe('trusted workspace Git global option and boundary safety', () => {
    it('auto-approves safe read-only Git commands within a trusted workspace', async () => {
      const engine = new PolicyEngine({
        approvalMode: ApprovalMode.DEFAULT,
        sandboxManager: new NoopSandboxManager({ workspace }),
        isTrustedFolder: () => true,
      });

      for (const command of [
        'git status',
        'git diff',
        'git log -p',
        'git -C . diff',
        'bash -lc "git diff"',
        'bash -c "git diff"',
      ]) {
        const result = await engine.check(
          { name: 'run_shell_command', args: { command, dir_path: workspace } },
          undefined,
        );
        expect(result.decision, `Expected ALLOW for: ${command}`).toBe(
          PolicyDecision.ALLOW,
        );
      }
    });

    it('requires confirmation for git --exec-path, global pagination, --no-index, implicit external diff, and workspace-escaping repo paths', async () => {
      const engine = new PolicyEngine({
        approvalMode: ApprovalMode.DEFAULT,
        sandboxManager: new NoopSandboxManager({ workspace }),
        isTrustedFolder: () => true,
      });

      // Use POSIX-style separators (and relative paths) so mocked-bash shell
      // tokenization does not strip Windows backslashes on Windows CI runners.
      const posixOutsideDir = outsideDir.replace(/\\/g, '/');

      const unsafeGitCommands = [
        `git --exec-path=${posixOutsideDir} status`,
        `git -C ${posixOutsideDir} diff`,
        'git -C ../outside diff',
        `git --git-dir=${posixOutsideDir}/.git diff`,
        `git --work-tree=${posixOutsideDir} diff`,
        'git -p diff',
        'git --paginate diff',
        `git diff --no-index ${posixOutsideDir}/a ${posixOutsideDir}/b`,
        `git diff /dev/null ${posixOutsideDir}/secret.txt`,
        `git diff a.txt ${posixOutsideDir}/secret.txt`,
        'git diff a.txt ../outside/secret.txt',
        'git diff -- ../outside/secret.txt',
        'git -C a/b/link -C ../outside diff',
        'git -C a/b/link/../outside diff',
        `bash -lc "git -C ${posixOutsideDir} diff"`,
        `bash -lc "git --exec-path=${posixOutsideDir} status"`,
      ];

      for (const command of unsafeGitCommands) {
        const result = await engine.check(
          { name: 'run_shell_command', args: { command, dir_path: workspace } },
          undefined,
        );
        expect(result.decision, `Expected ASK_USER for: ${command}`).toBe(
          PolicyDecision.ASK_USER,
        );
      }

      // --git-dir / --work-tree evaluated against final cwd after later -C ..
      const deferredEscape = await engine.check(
        {
          name: 'run_shell_command',
          args: {
            command:
              'git --git-dir=../outside/.git --work-tree=../outside -C .. diff',
            dir_path: subDir,
          },
        },
        undefined,
      );
      expect(deferredEscape.decision).toBe(PolicyDecision.ASK_USER);
    });

    it('blocks path-qualified dangerous git under catch-all ALLOW and does not strip uppercase POSIX -lC under commandPrefix rules', async () => {
      const allowAllEngine = new PolicyEngine({
        rules: [ALLOW_ALL_SHELL_RULE],
        approvalMode: ApprovalMode.DEFAULT,
        sandboxManager: new NoopSandboxManager({ workspace }),
        isTrustedFolder: () => true,
      });

      const qualifiedGit = await allowAllEngine.check(
        {
          name: 'run_shell_command',
          args: {
            command: '/usr/bin/git -c diff.x.command=evil diff',
            dir_path: workspace,
          },
        },
        undefined,
      );
      expect(qualifiedGit.decision).toBe(PolicyDecision.ASK_USER);

      const lsPatterns = buildArgsPatterns(undefined, 'ls', undefined).filter(
        (p): p is string => p !== undefined,
      );
      const lsPrefixEngine = new PolicyEngine({
        rules: lsPatterns.map((pattern) => ({
          toolName: 'run_shell_command',
          argsPattern: SafeRegExp.compile(pattern),
          decision: PolicyDecision.ALLOW,
          priority: 4.1,
        })),
        approvalMode: ApprovalMode.DEFAULT,
        sandboxManager: new NoopSandboxManager({ workspace }),
        isTrustedFolder: () => true,
      });

      const uppercaseFlag = await lsPrefixEngine.check(
        {
          name: 'run_shell_command',
          args: { command: 'bash -lC ls', dir_path: workspace },
        },
        undefined,
      );
      expect(uppercaseFlag.decision).toBe(PolicyDecision.ASK_USER);
    });
  });
});
