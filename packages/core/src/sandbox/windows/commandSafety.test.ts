/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isKnownSafeCommand, isDangerousCommand } from './commandSafety.js';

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
        isKnownSafeCommand(['dir', '/B'], 'C:\\workspace', 'C:\\workspace'),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['findstr', '/s'], 'C:\\workspace', 'C:\\workspace'),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['sort', '-nonExistentFlag'],
          'C:\\workspace',
          'C:\\workspace',
        ),
      ).toBe(true);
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
});
