/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: {
      ...actual,
      platform: () => 'win32',
    },
    platform: () => 'win32',
  };
});

vi.mock('../utils/shell-utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/shell-utils.js')>();
  const fakeParse = (command: string) => ({
    details: [
      {
        name: command.trim().split(/\s+/)[0] ?? '',
        text: command.trim(),
        startIndex: 0,
      },
    ],
    hasError: false,
    hasRedirection: false,
    hasCommandSubstitution: false,
  });
  return {
    ...actual,
    initializeShellParsers: vi.fn().mockResolvedValue(undefined),
    parseCommandDetails: fakeParse,
    parseCommandDetailsAsync: vi.fn(async (command: string) =>
      fakeParse(command),
    ),
    hasRedirection: () => false,
    hasRedirectionAsync: vi.fn(async () => false),
    detectCommandSubstitution: () => false,
  };
});

import { PolicyEngine } from './policy-engine.js';
import { ApprovalMode, PolicyDecision, type PolicyRule } from './types.js';
import { NoopSandboxManager } from '../services/sandboxManager.js';

const DEFAULT_SHELL_RULE: PolicyRule = {
  toolName: 'run_shell_command',
  decision: PolicyDecision.ASK_USER,
  priority: 1.01,
  interactive: true,
};

describe('PolicyEngine Windows shell out-of-workspace read safety', () => {
  const workspace = 'C:\\workspace';

  beforeEach(() => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const decide = async (
    command: string,
    approvalMode: ApprovalMode = ApprovalMode.DEFAULT,
  ): Promise<PolicyDecision> => {
    const engine = new PolicyEngine({
      rules: [DEFAULT_SHELL_RULE],
      approvalMode,
      nonInteractive: false,
      sandboxManager: new NoopSandboxManager({ workspace }),
    });
    const { decision } = await engine.check(
      { name: 'run_shell_command', args: { command } },
      undefined,
    );
    return decision;
  };

  const OUT_OF_WORKSPACE_READ_COMMANDS = [
    // Unquoted Windows backslash traversal and drive-root paths stripped by POSIX shell-quote
    'Get-Content -Path ..\\..\\secret.txt -Raw',
    'Get-Content \\outside\\secret.txt',
    'type ..\\..\\Windows\\win.ini',
    'findstr /F:..\\..\\secret.txt foo',
    'dir ..\\..',
    'Get-ChildItem \\Users',
    'Select-String secret ..\\..\\secret.txt',

    // Unresolved Windows/PowerShell variables stripped by bare shell-quote
    'Get-Content $HOME\\secret.txt',
    'Get-ChildItem $HOME',
    'Get-Content "$env:USERPROFILE\\secret.txt"',
    'Get-Content "$env:SystemRoot/win.ini"',
    'Get-Content "%USERPROFILE%\\secret.txt"',

    // PowerShell comma-separated array hiding an out-of-workspace path
    'Get-Content -Path "local.txt","D:\\outside\\secret.txt" -Raw',
    'Get-Content -Path local.txt,..\\secret.txt -Raw',

    // PowerShell provider and PSDrive paths
    'Get-Content FileSystem::D:/outside/secret.txt',
    'Get-Content Env:\\USERPROFILE',
    'Get-ChildItem HKLM:\\SOFTWARE',

    // Slash-prefixed drive-root paths misclassified as switches
    'Get-Content /flag',
    'Get-ChildItem /tmp',

    // PowerShell expression dynamically constructing an outside path
    'Get-Content ("D" + [char]58 + [char]92 + "outside" + [char]92 + "secret.txt")',

    // Colon switch value containing '='
    'Get-Content -Path:D:\\outside\\a=b -Raw',

    // Direct quoted cross-drive path
    'Get-Content -Path "D:\\outside\\secret.txt" -Raw',

    // Out-of-workspace enumeration / help / eventlog / write flag / unterminated quote
    'where /R D:\\ *',
    'Get-Help D:\\outside\\script.ps1',
    'Get-EventLog Security',
    'sort /O out.txt in.txt',
    'sort -oout.txt in.txt',
    'sort -ro out.txt in.txt',
    'findstr /F:local.txt foo',
    'findstr /F:/ foo',
    'dir /B',
    'dir /x',
    'Get-Content "unterminated',

    // PowerShell drive-qualified file variables, env expansions, Unicode dashes, and symlink traversal on safe commands
    'echo ${D:\\outside\\secret.txt}',
    'echo $env:SECRET_TOKEN',
    'echo %USERPROFILE%',
    'hostname ${D:\\outside\\secret.txt}',
    'cd /d',
    'Get-ChildItem -FollowSymlink .',
    'Get-ChildItem -fol .',
    'dir -fol .',
    'Get-ChildItem \u2013FollowSymlink .',
    'dir \u2013fol .',
    'dir \u2014fol .',
    'dir \u2015fol .',
    'Get-Content \u201c..\\secret.txt\u201d',
    'Get-Content \u2018\\outside\\secret.txt\u2019',
    'cd \u201c..\u201d',
    'Get-Content -Path\u0085..\\secret.txt',
    'Get-ChildItem -Name\u0085-FollowSymlink .',
    'cd -Path\u0085..\\outside',
  ];

  for (const command of OUT_OF_WORKSPACE_READ_COMMANDS) {
    it(`requires confirmation (ASK_USER) for: ${command}`, async () => {
      expect(await decide(command)).toBe(PolicyDecision.ASK_USER);
    });
  }

  const WORKSPACE_LOCAL_READ_COMMANDS = [
    'Get-Content -Path "src\\file.txt" -Raw',
    'Get-Content -Path src\\file.txt -Raw',
    'type README.md',
    'dir',
    'Get-ChildItem -Name',
    'Get-ChildItem src',
    'echo hello',
  ];

  for (const command of WORKSPACE_LOCAL_READ_COMMANDS) {
    it(`continues to auto-approve workspace-local read: ${command}`, async () => {
      expect(await decide(command)).toBe(PolicyDecision.ALLOW);
    });
  }

  it('fails closed on unparseable Windows shell arguments even when an ALLOW rule matches (except YOLO)', async () => {
    const allowRule: PolicyRule = {
      toolName: 'run_shell_command',
      decision: PolicyDecision.ALLOW,
      priority: 2.0,
      interactive: true,
    };
    const defaultEngine = new PolicyEngine({
      rules: [allowRule],
      approvalMode: ApprovalMode.DEFAULT,
      nonInteractive: false,
      sandboxManager: new NoopSandboxManager({ workspace }),
    });
    const defaultResult = await defaultEngine.check(
      {
        name: 'run_shell_command',
        args: { command: 'Get-Content "unterminated', dir_path: '..\\outside' },
      },
      undefined,
    );
    expect(defaultResult.decision).toBe(PolicyDecision.ASK_USER);

    const yoloEngine = new PolicyEngine({
      rules: [allowRule],
      approvalMode: ApprovalMode.YOLO,
      nonInteractive: false,
      sandboxManager: new NoopSandboxManager({ workspace }),
    });
    const yoloResult = await yoloEngine.check(
      {
        name: 'run_shell_command',
        args: { command: 'Get-Content "unterminated' },
      },
      undefined,
    );
    expect(yoloResult.decision).toBe(PolicyDecision.ALLOW);
  });
});
