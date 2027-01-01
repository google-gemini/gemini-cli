/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isKnownSafeCommand,
  isDangerousCommand,
  isStrictlyApproved,
  tokenizeWindowsShellCommand,
} from './commandSafety.js';

describe('Windows commandSafety', () => {
  describe('isKnownSafeCommand', () => {
    it('should identify known safe commands', () => {
      expect(isKnownSafeCommand(['dir'])).toBe(true);
      expect(isKnownSafeCommand(['echo', 'hello'])).toBe(true);
      expect(isKnownSafeCommand(['whoami'])).toBe(true);
    });

    it('should strip .exe extension for safe commands', () => {
      expect(isKnownSafeCommand(['dir.exe'])).toBe(true);
      expect(isKnownSafeCommand(['ECHO.EXE', 'hello'])).toBe(true);
      expect(isKnownSafeCommand(['WHOAMI.exe'])).toBe(true);
    });

    it('should reject unknown commands', () => {
      expect(isKnownSafeCommand(['unknown'])).toBe(false);
      expect(isKnownSafeCommand(['npm', 'install'])).toBe(false);
    });

    it('should reject safe commands when effectiveCwd is outside workspace', () => {
      expect(isKnownSafeCommand(['dir'], 'C:\\Windows', 'C:\\workspace')).toBe(
        false,
      );
    });

    it('should reject file-reading commands with options pointing outside workspace', () => {
      expect(
        isKnownSafeCommand(
          ['findstr', '/F:C:\\Windows\\win.ini', 'foo'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['findstr', '/F:subdir\\..\\..\\outside\\win.ini', 'foo'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['dir', '/Windows/win.ini'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['dir', '/windows'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['sort', 'C:\\Windows\\win.ini'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
    });

    it('should reject cd with switches escaping workspace and bare cd escaping', () => {
      expect(
        isKnownSafeCommand(
          ['cd', '-Path', '..\\outside'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['cd', '/windows'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(isKnownSafeCommand(['cd'], 'C:\\workspace', 'C:\\workspace')).toBe(
        false,
      );
    });

    it('should allow file-reading commands with valid switches', () => {
      expect(
        isKnownSafeCommand(['dir', '-Name'], 'C:\\workspace', 'C:\\workspace'),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['findstr', '/s'], 'C:\\workspace', 'C:\\workspace'),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['sort', '-r'], 'C:\\workspace', 'C:\\workspace'),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['sort', '/R'], 'C:\\workspace', 'C:\\workspace'),
      ).toBe(true);
    });

    describe('out-of-workspace read bypass regressions (win32 semantics)', () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });

      const mockWin32Platform = () => {
        vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      };

      it('should allow legitimate workspace-local Get-Content and reject out-of-workspace bypasses', () => {
        mockWin32Platform();
        const ws = 'C:\\workspace';

        // Legitimate workspace-local read remains allowed
        expect(
          isKnownSafeCommand(
            ['Get-Content', '-Path', 'src\\local.txt', '-Raw'],
            ws,
            ws,
          ),
        ).toBe(true);

        // Comma-separated PowerShell arrays hiding an out-of-workspace path
        expect(
          isKnownSafeCommand(
            [
              'Get-Content',
              '-Path',
              'local.txt,D:\\outside\\secret.txt',
              '-Raw',
            ],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['Get-Content', 'a.txt,..\\secret.txt'], ws, ws),
        ).toBe(false);

        // PowerShell provider and multi-character PSDrive paths
        expect(
          isKnownSafeCommand(
            ['Get-Content', 'FileSystem::D:/outside/secret.txt'],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(
            [
              'Get-Content',
              'Microsoft.PowerShell.Core\\FileSystem::D:\\secret.txt',
            ],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['Get-Content', 'Env:\\USERPROFILE'], ws, ws),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['Get-ChildItem', 'HKLM:\\SOFTWARE'], ws, ws),
        ).toBe(false);

        // Slash-prefixed drive-root paths on PowerShell cmdlets and switchless type
        expect(isKnownSafeCommand(['Get-Content', '/flag'], ws, ws)).toBe(
          false,
        );
        expect(isKnownSafeCommand(['Get-ChildItem', '/tmp'], ws, ws)).toBe(
          false,
        );
        expect(
          isKnownSafeCommand(['Select-String', 'secret', '/flag'], ws, ws),
        ).toBe(false);
        expect(isKnownSafeCommand(['type', '/a'], ws, ws)).toBe(false);
        expect(isKnownSafeCommand(['cd', '/tmp'], ws, ws)).toBe(false);

        // Colon-delimited switch value containing '='
        expect(
          isKnownSafeCommand(
            ['Get-Content', '-Path:D:\\outside\\a=b', '-Raw'],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['findstr', '/F:C:\\Windows\\a=b', 'foo'], ws, ws),
        ).toBe(false);

        // PowerShell grouping / character expression constructing an outside path
        expect(
          isKnownSafeCommand(
            [
              'Get-Content',
              '(',
              'D',
              '+',
              '[char]58',
              '+',
              '[char]92',
              '+',
              'flag.txt',
              ')',
            ],
            ws,
            ws,
          ),
        ).toBe(false);

        // Wildcards that bypass static symlink resolution
        expect(
          isKnownSafeCommand(['Get-Content', 'my_lin*/flag.txt'], ws, ws),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['Get-Content', '[m]y_link/flag.txt'], ws, ws),
        ).toBe(false);

        // Commands in safeCommands that can inspect outside workspace or write output
        expect(isKnownSafeCommand(['where', '/R', 'D:\\', '*'], ws, ws)).toBe(
          false,
        );
        expect(
          isKnownSafeCommand(['Get-Help', 'D:\\outside\\script.ps1'], ws, ws),
        ).toBe(false);
        expect(isKnownSafeCommand(['Get-EventLog', 'Security'], ws, ws)).toBe(
          false,
        );
        expect(
          isKnownSafeCommand(['sort', '/O', 'out.txt', 'in.txt'], ws, ws),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['sort', '/O:out.txt', 'in.txt'], ws, ws),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['sort', '-oout.txt', 'in.txt'], ws, ws),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['sort', '-ro', 'out.txt', 'in.txt'], ws, ws),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['sort', '--out=out.txt', 'in.txt'], ws, ws),
        ).toBe(false);

        // dir slash arguments are drive-root paths under PowerShell (alias for Get-ChildItem)
        expect(isKnownSafeCommand(['dir', '/B'], ws, ws)).toBe(false);
        expect(isKnownSafeCommand(['dir', '/x'], ws, ws)).toBe(false);

        // findstr /F: reads indirect file path lists (including in-workspace files or stdin `/`)
        expect(
          isKnownSafeCommand(['findstr', '/F:local.txt', 'foo'], ws, ws),
        ).toBe(false);
        expect(isKnownSafeCommand(['findstr', '/F:/', 'foo'], ws, ws)).toBe(
          false,
        );
        expect(
          isKnownSafeCommand(['findstr', '-F:local.txt', 'foo'], ws, ws),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['findstr', '/sf:local.txt', 'foo'], ws, ws),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['findstr', '/c:foo', 'local.txt'], ws, ws),
        ).toBe(true);

        // PowerShell drive-qualified file variables and env expansions on non-file safeCommands
        expect(
          isKnownSafeCommand(
            ['echo', '$', '{', 'D:\\outside\\secret.txt', '}'],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(isKnownSafeCommand(['echo', '$env:SECRET_TOKEN'], ws, ws)).toBe(
          false,
        );
        expect(isKnownSafeCommand(['echo', '%USERPROFILE%'], ws, ws)).toBe(
          false,
        );
        expect(isKnownSafeCommand(['cd', '/d'], ws, ws)).toBe(false);
        expect(
          isKnownSafeCommand(['Get-ChildItem', '-FollowSymlink', '.'], ws, ws),
        ).toBe(false);
        expect(isKnownSafeCommand(['Get-ChildItem', '-fol', '.'], ws, ws)).toBe(
          false,
        );
        expect(isKnownSafeCommand(['dir', '-fol', '.'], ws, ws)).toBe(false);

        // PowerShell Unicode dash parameter prefixes (en-dash, em-dash, horizontal bar)
        expect(
          isKnownSafeCommand(
            ['Get-ChildItem', '\u2013FollowSymlink', '.'],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(isKnownSafeCommand(['dir', '\u2013fol', '.'], ws, ws)).toBe(
          false,
        );
        expect(isKnownSafeCommand(['dir', '\u2014fol', '.'], ws, ws)).toBe(
          false,
        );
        expect(isKnownSafeCommand(['dir', '\u2015fol', '.'], ws, ws)).toBe(
          false,
        );

        // PowerShell Unicode smart quotes (\u2018-\u201e) and NextLine whitespace (\u0085)
        expect(
          isKnownSafeCommand(
            ['Get-Content', '\u201c..\\secret.txt\u201d'],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(
            ['Get-Content', '\u2018\\outside\\secret.txt\u2019'],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(
            ['Get-Content', '\u201e..\\secret.txt\u201d'],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(isKnownSafeCommand(['cd', '\u201c..\u201d'], ws, ws)).toBe(
          false,
        );
        expect(
          isKnownSafeCommand(
            ['Get-Content', '-Path\u0085..\\secret.txt'],
            ws,
            ws,
          ),
        ).toBe(false);

        // tokenizeWindowsShellCommand splits on PowerShell NextLine (\u0085)
        expect(
          tokenizeWindowsShellCommand('Get-Content -Path\u0085..\\secret.txt'),
        ).toEqual(['Get-Content', '-Path', '..\\secret.txt']);
        expect(
          tokenizeWindowsShellCommand(
            'Get-ChildItem -Name\u0085-FollowSymlink .',
          ),
        ).toEqual(['Get-ChildItem', '-Name', '-FollowSymlink', '.']);
        expect(tokenizeWindowsShellCommand('del\u0085foo')).toEqual([
          'del',
          'foo',
        ]);
      });

      it('should reject unquoted backslash traversal and variable expansion in isStrictlyApproved', async () => {
        mockWin32Platform();
        const ws = 'C:\\workspace';

        expect(
          await isStrictlyApproved(
            'Get-Content',
            ['-Path', '..\\..\\flag.txt', '-Raw'],
            [],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(
          await isStrictlyApproved(
            'Get-Content',
            ['$HOME\\secret.txt'],
            [],
            ws,
            ws,
          ),
        ).toBe(false);
      });
    });
  });

  describe('isDangerousCommand', () => {
    it('should identify dangerous commands', () => {
      expect(isDangerousCommand(['del', 'file.txt'])).toBe(true);
      expect(isDangerousCommand(['powershell', '-Command', 'echo'])).toBe(true);
      expect(isDangerousCommand(['cmd', '/c', 'dir'])).toBe(true);
    });

    it('should strip .exe extension for dangerous commands', () => {
      expect(isDangerousCommand(['del.exe', 'file.txt'])).toBe(true);
      expect(isDangerousCommand(['POWERSHELL.EXE', '-Command', 'echo'])).toBe(
        true,
      );
      expect(isDangerousCommand(['cmd.exe', '/c', 'dir'])).toBe(true);
    });

    it('should not flag safe commands as dangerous', () => {
      expect(isDangerousCommand(['dir'])).toBe(false);
      expect(isDangerousCommand(['echo', 'hello'])).toBe(false);
    });

    it('should flag unsafe git options and mutating branch flags as dangerous on Windows', () => {
      expect(
        isDangerousCommand(['git', '-c', 'diff.evil.command=calc', 'diff']),
      ).toBe(true);
      expect(
        isDangerousCommand([
          'C:\\Program Files\\Git\\bin\\git.exe',
          '-c',
          'diff.evil.command=calc',
          'diff',
        ]),
      ).toBe(true);
      expect(
        isDangerousCommand(['git.cmd', '-c', 'diff.evil.command=calc', 'diff']),
      ).toBe(true);
      expect(
        isDangerousCommand(['git.bat', '-c', 'diff.evil.command=calc', 'diff']),
      ).toBe(true);
      expect(
        isDangerousCommand(['git', '--exec-path=C:\\evil', 'status']),
      ).toBe(true);
      expect(
        isDangerousCommand(['git', '--exec-path', 'C:\\evil', 'status']),
      ).toBe(true);
      expect(isDangerousCommand(['git', '--attr-source=HEAD', 'diff'])).toBe(
        true,
      );
      expect(isDangerousCommand(['git', 'diff', '--ext-diff'])).toBe(true);
      expect(isDangerousCommand(['git', 'diff', '--textconv'])).toBe(true);
      expect(isDangerousCommand(['git', 'diff', '--output=C:\\evil.txt'])).toBe(
        true,
      );
      expect(isDangerousCommand(['git', 'log', '--exec=calc.exe'])).toBe(true);
      expect(isDangerousCommand(['git', 'branch', '-D', 'main'])).toBe(true);
    });
  });

  describe('git command safety in isKnownSafeCommand', () => {
    it('should reject unsafe git flags and mutating subcommands on Windows', () => {
      expect(
        isKnownSafeCommand(
          ['git', 'diff', '--ext-diff'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'diff', '--textconv'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'diff', '--output=C:\\evil.txt'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'log', '--exec=calc.exe'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'show', '--paginate'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'branch', '-D', 'main'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git.exe', 'diff', '--ext-diff'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '-C', 'C:\\outside', 'diff'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '-CC:\\outside', 'diff'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '-C', '..', '-C', '..\\outside', 'diff'],
          'C:\\workspace\\subdir',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          [
            'git',
            '--git-dir=..\\outside\\.git',
            '--work-tree=..\\outside',
            '-C',
            '..',
            'diff',
          ],
          'C:\\workspace\\subdir',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '--git-dir=', 'diff'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '--work-tree=', 'diff'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '--exec-path=C:\\evil', 'status'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '--exec-path', 'C:\\evil', 'status'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '--attr-source=HEAD', 'diff'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      // Implicit --no-index external reads via git diff on Windows
      expect(
        isKnownSafeCommand(
          ['git', 'diff', 'NUL', 'C:\\outside\\secret.txt'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'diff', 'a.txt', '..\\outside\\secret.txt'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'diff', '--', '..\\outside\\secret.txt'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      // Drive-relative Windows paths depend on per-drive cwd and must fail closed
      expect(
        isKnownSafeCommand(
          ['git', '-C', 'C:..\\outside', 'diff'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'diff', 'NUL', 'D:secret.txt'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['type', 'C:..\\outside'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['type', 'D:secret.txt'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['dir', 'C:..\\outside'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(false);
    });

    it('should allow read-only git commands within workspace on Windows', () => {
      expect(
        isKnownSafeCommand(['git', 'status'], 'C:\\workspace', 'C:\\workspace'),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['git', 'diff'], 'C:\\workspace', 'C:\\workspace'),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['git', 'log', '-p'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['git.exe', 'branch', '-a'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(true);
      expect(isDangerousCommand(['git', 'log', '-p'])).toBe(false);
      expect(isDangerousCommand(['git', 'add', '-p'])).toBe(false);
      expect(isDangerousCommand(['git', 'commit', '-c', 'HEAD'])).toBe(false);
    });

    it.runIf(process.platform === 'win32')(
      'should handle chained -C and symlink-assisted escapes with real Windows paths',
      () => {
        const tempRoot = fs.mkdtempSync(
          path.join(os.tmpdir(), 'gemini-cli-win-git-safety-'),
        );
        try {
          const workspaceDir = path.join(tempRoot, 'workspace');
          const subDir = path.join(workspaceDir, 'subdir');
          const outsideDir = path.join(tempRoot, 'outside');
          fs.mkdirSync(subDir, { recursive: true });
          fs.mkdirSync(path.join(workspaceDir, 'a', 'b'), { recursive: true });
          fs.mkdirSync(outsideDir, { recursive: true });
          fs.symlinkSync(
            workspaceDir,
            path.join(workspaceDir, 'a', 'b', 'link'),
            'junction',
          );

          expect(
            isKnownSafeCommand(
              ['git', '-C', 'subdir', '-C', '..', 'diff'],
              workspaceDir,
              workspaceDir,
            ),
          ).toBe(true);
          expect(
            isKnownSafeCommand(
              ['git', '-C', '..', '-C', '..\\outside', 'diff'],
              subDir,
              workspaceDir,
            ),
          ).toBe(false);
          expect(
            isKnownSafeCommand(
              ['git', '-C', 'a\\b\\link', '-C', '..\\outside', 'diff'],
              workspaceDir,
              workspaceDir,
            ),
          ).toBe(false);
          expect(
            isKnownSafeCommand(
              ['git', '-C', 'a\\b\\link\\..\\outside', 'diff'],
              workspaceDir,
              workspaceDir,
            ),
          ).toBe(false);
        } finally {
          fs.rmSync(tempRoot, { recursive: true, force: true });
        }
      },
    );
  });

  describe('blocked sensitive path segments (win32 semantics)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('should reject blocked sensitive path segments and allow safe templates', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const ws = 'C:\\workspace';

      const blockedCommands: string[][] = [
        ['Get-Content', 'gha-creds-12345.json'],
        ['Get-Content', '-Path', 'subdir\\GHA-CREDS-abc.JSON', '-Raw'],
        ['type', '.env'],
        ['Get-Content', '.env.local'],
        ['Get-Content', 'ENV~1'],
        ['Get-Content', 'gha-cr~1.json'],
        ['Select-String', 'SECRET', '.env'],
        ['dir', '.git'],
        ['Get-ChildItem', 'node_modules'],
        ['cd', '.git'],
      ];

      for (const cmd of blockedCommands) {
        expect(
          isKnownSafeCommand(cmd, ws, ws),
          `Expected false for: ${cmd.join(' ')}`,
        ).toBe(false);
      }

      // Blocked cwd inside workspace must fail closed
      expect(isKnownSafeCommand(['dir'], 'C:\\workspace\\.git', ws)).toBe(
        false,
      );

      // Safe templates and regular workspace files remain allowed
      expect(isKnownSafeCommand(['Get-Content', '.env.example'], ws, ws)).toBe(
        true,
      );
      expect(isKnownSafeCommand(['type', '.env.template'], ws, ws)).toBe(true);
      expect(isKnownSafeCommand(['type', 'gha-creds.json'], ws, ws)).toBe(true);

      // Workspace nested under an ancestor named node_modules must not false-positive
      const nestedWs = 'C:\\node_modules\\workspace';
      expect(
        isKnownSafeCommand(['type', 'README.md'], nestedWs, nestedWs),
      ).toBe(true);
      expect(isKnownSafeCommand(['type', '.env'], nestedWs, nestedWs)).toBe(
        false,
      );
    });

    it('should allow legitimate Windows search and filter commands while blocking sensitive file operands', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const ws = 'C:\\workspace';

      const allowedCommands: string[][] = [
        ['Select-String', '.env', 'src\\config.ts'],
        ['Select-String', 'node_modules', 'package.json'],
        ['Select-String', '-Path', 'src\\config.ts', '-Pattern', '.env'],
        ['Select-String', '-Pattern', '.env', '-Path', 'src\\config.ts'],
        ['Select-String', '-Path:src\\config.ts', '-Pattern:.env'],
        ['Select-String', 'src\\config.ts', '-Pattern', '.env'],
        ['Select-String', 'src\\config.ts', '-Pattern:.env'],
        ['Select-String', '--', '.env', '-Pattern', 'src\\config.ts'],
        ['findstr', '.env', 'README.md'],
        ['findstr', 'node_modules', 'package.json'],
        ['findstr', '/C:.env', 'README.md'],
        ['findstr', 'README.md', '/C:.env'],
        ['findstr', '/ic:.env', 'README.md'],
        ['Get-ChildItem', '-Exclude', 'node_modules'],
        ['Get-ChildItem', '-Exclude:node_modules'],
        ['dir', '-Exclude', 'node_modules'],
        ['git', '--git-dir=.git', 'status'],
        ['git', 'log', '-S', '.env'],
        ['git', 'log', '-S', 'node_modules'],
      ];

      for (const cmd of allowedCommands) {
        expect(
          isKnownSafeCommand(cmd, ws, ws),
          `Expected true for: ${cmd.join(' ')}`,
        ).toBe(true);
      }

      const blockedControls: string[][] = [
        ['Select-String', '-Path', '.env', '-Pattern', 'SECRET'],
        ['Select-String', '-Path:.env', '-Pattern:SECRET'],
        ['Select-String', 'SECRET', '.env'],
        ['Select-String', '.env', '-Pattern', 'SECRET'],
        ['Select-String', '.env', '-Pattern:SECRET'],
        ['Select-String', '.env', '-Patt', 'SECRET'],
        ['Select-String', '.env', '-Patt:SECRET'],
        ['Select-String', '-Pattern', 'SECRET', '--', '.env'],
        ['Select-String', '--', '-Pattern', '.env'],
        ['Select-String', '-lp', '.env', 'SECRET'],
        ['Select-String', '-Literal', '.env', 'SECRET'],
        ['findstr', 'SECRET', '.env'],
        ['findstr', '/C:SECRET', '.env'],
        ['findstr', '.env', '/C:SECRET'],
        ['findstr', '.env', '-C:SECRET'],
        ['findstr', '/ic:SECRET', '.env'],
        ['findstr', '.env', '/ic:SECRET'],
        ['findstr', '.env', '-ic:SECRET'],
        ['findstr', '/G:.env', 'README.md'],
        ['findstr', '/G:patterns.txt', '.env'],
        ['findstr', '.env', '/G:patterns.txt'],
        ['findstr', '.env', '/ig:patterns.txt'],
        ['findstr', '/ig:.env', 'README.md'],
        ['Get-ChildItem', '-Exclude', 'node_modules', '-Path', '.git'],
        ['git', '-C', '.git', 'status'],
        ['git', 'diff', '.env'],
        ['git', 'diff', '-M', '.env'],
        ['git', '--git-dir=..\\outside\\.git', 'status'],
      ];

      for (const cmd of blockedControls) {
        expect(
          isKnownSafeCommand(cmd, ws, ws),
          `Expected false for: ${cmd.join(' ')}`,
        ).toBe(false);
      }
    });

    it('should normalize Windows 8.3 SFN workspace ancestors without false positives', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const longWs = 'C:\\Users\\LongUser\\node_modules\\ws';
      const sfnReadme = 'C:\\Users\\LONGUS~1\\node_modules\\ws\\README.md';
      const sfnEnv = 'C:\\Users\\LONGUS~1\\node_modules\\ws\\.env';

      vi.spyOn(fs.realpathSync, 'native').mockImplementation((p) => {
        const s = String(p);
        if (s.endsWith(sfnReadme)) {
          return `${longWs}\\README.md`;
        }
        if (s.endsWith(sfnEnv)) {
          return `${longWs}\\.env`;
        }
        if (s.endsWith(longWs)) {
          return longWs;
        }
        const err = new Error('ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      });

      expect(isKnownSafeCommand(['type', sfnReadme], longWs, longWs)).toBe(
        true,
      );
      expect(isKnownSafeCommand(['type', sfnEnv], longWs, longWs)).toBe(false);
      expect(isKnownSafeCommand(['type', 'ENV~1'], longWs, longWs)).toBe(false);
      expect(
        isKnownSafeCommand(['Get-Content', 'gha-cr~1.json'], longWs, longWs),
      ).toBe(false);
    });
  });
});
