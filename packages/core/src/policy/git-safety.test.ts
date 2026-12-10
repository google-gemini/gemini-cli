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
  let outsideDir: string;

  beforeAll(async () => {
    await initializeShellParsers();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gcli-git-safety-'));
    workspace = path.join(tempRoot, 'workspace');
    outsideDir = path.join(tempRoot, 'outside');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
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

    it('requires confirmation for git --exec-path, global pagination, --no-index, and workspace-escaping repo paths', async () => {
      const engine = new PolicyEngine({
        approvalMode: ApprovalMode.DEFAULT,
        sandboxManager: new NoopSandboxManager({ workspace }),
        isTrustedFolder: () => true,
      });

      const unsafeGitCommands = [
        `git --exec-path=${outsideDir} status`,
        `git -C ${outsideDir} diff`,
        `git --git-dir=${path.join(outsideDir, '.git')} diff`,
        `git --work-tree=${outsideDir} diff`,
        'git -p diff',
        'git --paginate diff',
        `git diff --no-index ${path.join(outsideDir, 'a')} ${path.join(outsideDir, 'b')}`,
        `bash -lc "git -C ${outsideDir} diff"`,
        `bash -lc "git --exec-path=${outsideDir} status"`,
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
    });
  });
});
