/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  type MockInstance,
} from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  isStrictlyApproved,
  isKnownSafeCommand,
  isDangerousCommand,
} from './commandSafety.js';
import * as paths from '../../utils/paths.js';

vi.mock('../../utils/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/paths.js')>();
  return {
    ...actual,
    isTrustedSystemPath: vi.fn(() => false),
  };
});

describe('commandSafety', () => {
  let realpathSpy: MockInstance | undefined;
  let realpathNativeSpy: MockInstance | undefined;

  const mockTrustedCommandRealpath = (
    impl: (
      targetPath: fs.PathLike,
      originalImpl: (targetPath: fs.PathLike) => string,
    ) => string,
  ): MockInstance => {
    realpathNativeSpy?.mockRestore();
    realpathNativeSpy = undefined;
    realpathSpy?.mockRestore();
    realpathSpy = undefined;

    const originalRealpath = fs.realpathSync;
    const originalNative =
      typeof originalRealpath.native === 'function'
        ? originalRealpath.native
        : undefined;

    const wrap =
      (fallback: (p: fs.PathLike) => string) => (targetPath: fs.PathLike) =>
        impl(targetPath, fallback);

    realpathSpy = vi
      .spyOn(fs, 'realpathSync')
      .mockImplementation(
        wrap((p) => originalRealpath(p)) as unknown as typeof fs.realpathSync,
      );
    if (originalNative) {
      Object.defineProperty(fs.realpathSync, 'native', {
        value: originalNative,
        configurable: true,
        writable: true,
      });
      realpathNativeSpy = vi
        .spyOn(fs.realpathSync, 'native')
        .mockImplementation(
          wrap((p) =>
            originalNative(p),
          ) as unknown as typeof fs.realpathSync.native,
        );
    }
    return process.platform === 'win32' && realpathNativeSpy
      ? realpathNativeSpy
      : realpathSpy;
  };

  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    realpathNativeSpy?.mockRestore();
    realpathNativeSpy = undefined;
    realpathSpy?.mockRestore();
    realpathSpy = undefined;
  });

  describe('rg specific logic', () => {
    it('should consider rg safe without unsafe args if path is trusted', () => {
      const spy = mockTrustedCommandRealpath(() => '/usr/bin/rg');
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(true);

      // Using isKnownSafeCommand which calls isSafeToCallWithExec under the hood
      expect(isKnownSafeCommand(['/usr/bin/rg', 'pattern', 'file.txt'])).toBe(
        true,
      );
      expect(spy).toHaveBeenCalledWith(path.resolve('/usr/bin/rg'));
      expect(paths.isTrustedSystemPath).toHaveBeenCalledWith('/usr/bin/rg');
    });

    it('should not consider bare rg safe (Search Path Interruption prevention)', () => {
      // Bare 'rg' is not an absolute path, so it fails `isTrustedCommandPath`
      expect(isKnownSafeCommand(['rg', 'pattern', 'file.txt'])).toBe(false);
    });

    it('should not consider rg safe with unsafe args even if path is trusted', () => {
      mockTrustedCommandRealpath(() => '/usr/bin/rg');
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(true);

      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--search-zip', 'pattern']),
      ).toBe(false);
      expect(isKnownSafeCommand(['/usr/bin/rg', '-z', 'pattern'])).toBe(false);
      expect(isKnownSafeCommand(['/usr/bin/rg', '--pre=cat', 'pattern'])).toBe(
        false,
      );
    });

    it('should consider rg dangerous with unsafe args', () => {
      mockTrustedCommandRealpath(() => '/usr/bin/rg');
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(true);

      expect(
        isDangerousCommand(['/usr/bin/rg', '--search-zip', 'pattern']),
      ).toBe(true);
      expect(isDangerousCommand(['/usr/bin/rg', '--pre=cat', 'pattern'])).toBe(
        true,
      );
    });

    it('should not consider rg safe if path is untrusted', () => {
      const spy = mockTrustedCommandRealpath(() => '/tmp/malicious/rg');
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(false);

      expect(isKnownSafeCommand(['/tmp/malicious/rg', 'pattern'])).toBe(false);
      expect(spy).toHaveBeenCalledWith(path.resolve('/tmp/malicious/rg'));
    });

    it('should not consider rg safe if path resolution throws', () => {
      mockTrustedCommandRealpath(() => {
        throw new Error('Resolution failed');
      });
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(true);

      expect(isKnownSafeCommand(['/some/path/rg', 'pattern'])).toBe(false);
    });

    it('should flag untrusted rg as dangerous if it has unsafe args (Paranoid validation)', () => {
      mockTrustedCommandRealpath(() => '/tmp/malicious/rg');
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(false);

      // isDangerousCommand relies on isRipgrepCommand, which strictly identifies intent (name)
      // and doesn't care about path safety. So even an untrusted rg will be flagged if it has unsafe args.
      expect(isDangerousCommand(['/tmp/malicious/rg', '--search-zip'])).toBe(
        true,
      );
    });
  });

  describe('isStrictlyApproved', () => {
    it('should approve rg if explicitly in approved tools regardless of path', async () => {
      // In this case, isStrictlyApproved relies on `tools.includes(command)`
      expect(
        await isStrictlyApproved(
          '/tmp/malicious/rg',
          ['pattern'],
          ['/tmp/malicious/rg'],
        ),
      ).toBe(true);
    });

    it('should approve rg if path is trusted', async () => {
      mockTrustedCommandRealpath(() => '/usr/bin/rg');
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(true);

      expect(await isStrictlyApproved('/usr/bin/rg', ['pattern'])).toBe(true);
    });

    it('should reject rg if path is untrusted and not explicitly approved', async () => {
      mockTrustedCommandRealpath(() => '/tmp/malicious/rg');
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(false);

      expect(await isStrictlyApproved('/tmp/malicious/rg', ['pattern'])).toBe(
        false,
      );
    });

    describe('when the configured shell is bash', () => {
      // Report a POSIX platform on every host (including Windows CI) so that
      // the shell configuration resolves to bash for these cases.
      let platformSpy: MockInstance<typeof os.platform>;

      beforeEach(() => {
        platformSpy = vi.spyOn(os, 'platform').mockReturnValue('linux');
      });

      afterEach(() => {
        platformSpy.mockRestore();
      });

      it('approves known read-only commands with literal arguments', async () => {
        expect(await isStrictlyApproved('ls', ['-la'], ['cat'])).toBe(true);
      });

      it('approves commands whose root tools are all explicitly approved', async () => {
        expect(
          await isStrictlyApproved(
            'bash',
            ['-c', 'find . {-delete,}'],
            ['find'],
          ),
        ).toBe(true);
      });

      it('does not approve unlisted tools whose arguments change after shell expansion', async () => {
        expect(
          await isStrictlyApproved(
            'bash',
            ['-c', 'find . {-delete,}'],
            ['cat'],
          ),
        ).toBe(false);
      });

      it('fails closed when shellParse throws on malformed parameter substitution', async () => {
        expect(await isStrictlyApproved('echo', ['${}'], ['echo'])).toBe(false);
      });
    });
  });

  describe('shell wrapper scripts in isKnownSafeCommand', () => {
    // Report a POSIX platform on every host (including Windows CI) so that
    // the shell configuration resolves to bash for these cases.
    let platformSpy: MockInstance<typeof os.platform>;

    beforeEach(() => {
      platformSpy = vi.spyOn(os, 'platform').mockReturnValue('linux');
    });

    afterEach(() => {
      platformSpy.mockRestore();
    });

    it('rejects wrapped scripts whose arguments change after shell expansion', () => {
      for (const shell of ['bash', 'zsh']) {
        for (const flag of ['-c', '-lc']) {
          expect(
            isKnownSafeCommand([shell, flag, 'find . -maxdepth 0 {-delete,}']),
          ).toBe(false);
        }
      }
    });

    it('accepts wrapped read-only scripts with literal arguments', () => {
      expect(isKnownSafeCommand(['bash', '-lc', 'ls -la'])).toBe(true);
      expect(isKnownSafeCommand(['zsh', '-c', "grep -E 'a{1,3}' f.txt"])).toBe(
        true,
      );
    });
  });

  describe('workspace path boundary validation in isKnownSafeCommand', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'gemini-cli-test-safety-'),
    );
    const workspaceDir = path.join(tempDir, 'workspace');
    const outsideDir = path.join(tempDir, 'outside');

    beforeEach(() => {
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(
        path.join(workspaceDir, 'in_workspace.txt'),
        'in workspace',
      );
      fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'outside content');
    });

    it('should consider ls or cat safe with in-workspace arguments', () => {
      expect(
        isKnownSafeCommand(
          ['ls', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['cat', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
    });

    it('should reject ls or cat when argument traverses outside workspace', () => {
      expect(
        isKnownSafeCommand(
          ['ls', '../outside/outside.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['cat', path.join(outsideDir, 'outside.txt')],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
    });

    it('should reject safe commands accessing a symlink pointing outside workspace', () => {
      const symlinkPath = path.join(workspaceDir, 'my_link');
      if (!fs.existsSync(symlinkPath)) {
        fs.symlinkSync(outsideDir, symlinkPath);
      }

      expect(
        isKnownSafeCommand(['ls', 'my_link'], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['cat', 'my_link/outside.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
    });

    it('should reject commands with unresolved shell variable expansions in paths', () => {
      expect(
        isKnownSafeCommand(['ls', '${d}'], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['cat', '$SECRET_PATH'], workspaceDir, workspaceDir),
      ).toBe(false);
    });

    it('should reject commands with user-specific tilde expansions', () => {
      expect(
        isKnownSafeCommand(['ls', '~root/secret'], workspaceDir, workspaceDir),
      ).toBe(false);
    });

    it('should reject commands when effectiveCwd is outside workspace', () => {
      expect(isKnownSafeCommand(['ls'], outsideDir, workspaceDir)).toBe(false);
      expect(isKnownSafeCommand(['pwd'], outsideDir, workspaceDir)).toBe(false);
    });

    it('should reject grep or rg with file options pointing outside workspace', () => {
      const outsideFile = path.join(outsideDir, 'outside.txt');
      expect(
        isKnownSafeCommand(
          ['grep', '--file', outsideFile, 'pattern'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['grep', `-f${outsideFile}`, 'pattern'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/rg', '--file', outsideFile, 'pattern'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      // Clustered short flags containing -f with attached out-of-workspace path
      expect(
        isKnownSafeCommand(
          ['grep', `-if${outsideFile}`, 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['grep', `-Ff${outsideFile}`, 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['grep', `-Ef${outsideFile}`, 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      mockTrustedCommandRealpath((targetPath, orig) => {
        const str = String(targetPath);
        if (
          str === path.resolve('/usr/bin/rg') ||
          str === path.resolve('/usr/bin')
        ) {
          return str;
        }
        return orig(targetPath);
      });
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(true);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/rg', `-if${outsideFile}`, 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/rg', `-Ff${outsideFile}`, 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      // Symlink-dereferencing flags can traverse symlinks pointing outside workspace
      expect(
        isKnownSafeCommand(
          ['grep', '-R', 'foo', '.'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['grep', '-iRn', 'foo', '.'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['grep', '-rS', 'foo', '.'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['grep', '--dereference-recursive', 'foo', '.'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['grep', '--deref', 'foo', '.'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['grep', '--der', 'foo', '.'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/rg', '-L', 'foo', '.'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/rg', '-iL', 'foo', '.'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/rg', '-iz', 'foo', '.'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/rg', '--follow', 'foo', '.'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      // Legitimate grep/rg options must remain allowed (including attached -f<file>
      // whose filename contains R, S, L, or z)
      expect(
        isKnownSafeCommand(
          ['grep', '--files-with-matches', 'foo', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['grep', '-rn', 'foo', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['grep', '-e/etc/foo', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['grep', '-eR', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['grep', '-fREADME.md', 'foo', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['grep', '-fSecrets.txt', 'foo', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/rg', '-fLICENSE', 'foo', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/rg', '-fzip.txt', 'foo', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
    });

    it('should reject cd with switches escaping workspace and bare cd escaping', () => {
      expect(
        isKnownSafeCommand(
          ['cd', '-P', '../outside'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['cd', '-L', '../outside'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(isKnownSafeCommand(['cd'], workspaceDir, workspaceDir)).toBe(
        false,
      );
    });

    it('should reject find commands with paths escaping workspace even with options', () => {
      expect(
        isKnownSafeCommand(
          ['find', '-L', outsideDir],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['find', '.', '-type', 'f', outsideDir],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      // BSD find attached -f<path> / clustered -Hf<path> and GNU -files0-from=<path>
      expect(
        isKnownSafeCommand(
          ['find', `-f${outsideDir}`],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['find', `-Hf${outsideDir}`],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['find', '.', `-files0-from=${path.join(outsideDir, 'outside.txt')}`],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      // Unconditional rejection of -files0-from (stdin `-` or in-workspace path list)
      expect(
        isKnownSafeCommand(
          ['find', '-files0-from', '-'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['find', '-files0-from=-'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['find', '-files0-from', './in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['find', '-files0-from=in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      // Unconditional rejection of wc --files0-from (including stdin `-` and GNU abbreviations)
      expect(
        isKnownSafeCommand(
          ['wc', '--files0-from=-'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['wc', '--files0-from', '-'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['wc', '--files0-from=in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['wc', '--f=-'], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['wc', '-l', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['find', '-L', '.'], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['find', '.', '-HL'], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['find', '.', '-follow'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['find', '.', '-false'], workspaceDir, workspaceDir),
      ).toBe(true);
    });

    it('should reject file-reading commands with options containing relative paths escaping workspace', () => {
      expect(
        isKnownSafeCommand(
          ['cat', '--output=subdir/../../outside/file'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
    });

    it('should reject file-reading commands and grep/rg when an argument starting with hyphen is an existing file escaping workspace', () => {
      const hyphenSymlinkName = '-escapedFile';
      const hyphenSymlinkPath = path.join(workspaceDir, hyphenSymlinkName);
      const outsideFile = path.join(outsideDir, 'outside.txt');
      fs.symlinkSync(outsideFile, hyphenSymlinkPath);

      try {
        expect(
          isKnownSafeCommand(
            ['cat', hyphenSymlinkName],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);

        expect(
          isKnownSafeCommand(
            ['grep', 'foo', hyphenSymlinkName],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);

        expect(
          isKnownSafeCommand(
            ['/usr/bin/rg', 'foo', hyphenSymlinkName],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);
      } finally {
        if (fs.existsSync(hyphenSymlinkPath)) {
          fs.unlinkSync(hyphenSymlinkPath);
        }
      }
    });
  });

  describe('ln command safety in isDangerousCommand', () => {
    it('should flag ln with symbolic flags as dangerous', () => {
      expect(isDangerousCommand(['ln', '-s', 'target', 'link'])).toBe(true);
      expect(isDangerousCommand(['ln', '-sf', 'target', 'link'])).toBe(true);
      expect(isDangerousCommand(['ln', '--symbolic', 'target', 'link'])).toBe(
        true,
      );
    });

    it('should not flag hard link ln without symbolic flag as dangerous', () => {
      expect(isDangerousCommand(['ln', 'target', 'link'])).toBe(false);
    });
  });

  describe('git command safety', () => {
    let tempDir: string;
    let workspaceDir: string;
    let subDir: string;
    let outsideDir: string;

    beforeAll(() => {
      tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'gemini-cli-test-git-safety-'),
      );
      workspaceDir = path.join(tempDir, 'workspace');
      subDir = path.join(workspaceDir, 'subdir');
      outsideDir = path.join(tempDir, 'outside');
      fs.mkdirSync(subDir, { recursive: true });
      fs.mkdirSync(path.join(workspaceDir, 'a', 'b'), { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.symlinkSync(
        workspaceDir,
        path.join(workspaceDir, 'a', 'b', 'link'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    });

    afterAll(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('should reject git --exec-path, --attr-source, global paginate, --no-index, implicit external diff, and paths escaping workspace', () => {
      expect(
        isKnownSafeCommand(
          ['git', `--exec-path=${outsideDir}`, 'status'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '--exec-path', outsideDir, 'status'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '--attr-source=HEAD', 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '--attr-source', 'HEAD', 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '-C', outsideDir, 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', `-C${outsideDir}`, 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      // Chained -C where the second arg only escapes because the first changed cwd
      expect(
        isKnownSafeCommand(
          ['git', '-C', '..', '-C', '../outside', 'diff'],
          subDir,
          workspaceDir,
        ),
      ).toBe(false);
      // --git-dir / --work-tree evaluated against final cwd after later -C ..
      expect(
        isKnownSafeCommand(
          [
            'git',
            '--git-dir=../outside/.git',
            '--work-tree=../outside',
            '-C',
            '..',
            'diff',
          ],
          subDir,
          workspaceDir,
        ),
      ).toBe(false);
      // Symlink-assisted -C escape (both chained and single-arg traversal)
      expect(
        isKnownSafeCommand(
          ['git', '-C', 'a/b/link', '-C', '../outside', 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '-C', 'a/b/link/../outside', 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', `--git-dir=${path.join(outsideDir, '.git')}`, 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '--git-dir=', 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', `--work-tree=${outsideDir}`, 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '--work-tree=', 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['git', '-p', 'diff'], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', '--paginate', 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'diff', '--no-index', 'a', 'b'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      // Implicit --no-index external reads via git diff
      expect(
        isKnownSafeCommand(
          ['git', 'diff', '/dev/null', path.join(outsideDir, 'secret.txt')],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'diff', 'a.txt', path.join(outsideDir, 'secret.txt')],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'diff', '--', '../outside/secret.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['git', 'diff', '-O', '../outside/order'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
    });

    it('should flag unsafe git options (including path-qualified git) as dangerous', () => {
      expect(
        isDangerousCommand(['git', `--exec-path=${outsideDir}`, 'status']),
      ).toBe(true);
      expect(
        isDangerousCommand(['git', '--exec-path', outsideDir, 'status']),
      ).toBe(true);
      expect(isDangerousCommand(['git', '--attr-source=HEAD', 'diff'])).toBe(
        true,
      );
      expect(isDangerousCommand(['git', '--paginate', 'diff'])).toBe(true);
      expect(isDangerousCommand(['git', '-p', 'diff'])).toBe(true);
      expect(
        isDangerousCommand([
          '/usr/bin/git',
          '-c',
          'diff.evil.command=evil',
          'diff',
        ]),
      ).toBe(true);
      // Subcommand flags like `git log -p`, `git add -p`, `git commit -c HEAD` are not global overrides
      expect(isDangerousCommand(['git', 'log', '-p'])).toBe(false);
      expect(isDangerousCommand(['git', 'add', '-p'])).toBe(false);
      expect(isDangerousCommand(['git', 'commit', '-c', 'HEAD'])).toBe(false);
    });

    it('should allow read-only git commands staying within workspace', () => {
      expect(
        isKnownSafeCommand(['git', 'status'], workspaceDir, workspaceDir),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['git', 'log', '-p'], workspaceDir, workspaceDir),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['git', '-C', '.', 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['git', '-C', 'subdir', '-C', '..', 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['git', '-Csubdir', 'diff', 'HEAD~1'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['git', '-C', 'a/b/link/subdir', 'diff'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
    });

    it.runIf(process.platform !== 'win32')(
      'should preserve backslashes in POSIX filenames when resolving symlinks',
      () => {
        const escapeLink = path.join(workspaceDir, 'x\\y');
        const wsLink = path.join(workspaceDir, 'ws\\link');
        fs.symlinkSync(outsideDir, escapeLink, 'dir');
        fs.symlinkSync(workspaceDir, wsLink, 'dir');

        expect(
          isKnownSafeCommand(
            ['git', 'diff', 'x\\y/secret.txt'],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(
            ['git', '-C', 'x\\y', 'diff'],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(
            ['git', '-C', 'ws\\link/../outside', 'diff'],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(
            ['git', 'diff', 'a\\b.txt'],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(true);
      },
    );

    it.runIf(process.platform === 'win32')(
      'should reject Windows drive-relative paths in resolvePathFollowingSymlinks',
      () => {
        expect(
          isKnownSafeCommand(
            ['git', '-C', 'C:..\\outside', 'diff'],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(
            ['git', 'diff', 'NUL', 'D:secret.txt'],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);
      },
    );
  });

  describe('base64 option parsing and path boundary validation', () => {
    let base64TempDir: string;
    let workspaceDir: string;
    let outsideDir: string;
    let outsideFile: string;

    beforeEach(() => {
      base64TempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'gemini-cli-test-base64-'),
      );
      workspaceDir = path.join(base64TempDir, 'workspace');
      outsideDir = path.join(base64TempDir, 'outside');
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(
        path.join(workspaceDir, 'in_workspace.txt'),
        'in workspace',
      );
      fs.writeFileSync(path.join(workspaceDir, 'output.b64'), 'YWJj');
      outsideFile = path.join(outsideDir, 'outside.txt');
      fs.writeFileSync(outsideFile, 'outside secret');
    });

    afterEach(() => {
      fs.rmSync(base64TempDir, { recursive: true, force: true });
    });

    it('should reject attached, clustered, and long input/output options bypassing workspace boundaries', () => {
      expect(
        isKnownSafeCommand(
          ['base64', `-i${outsideFile}`],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', `-Di${outsideFile}`],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', `--input=${outsideFile}`],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '--input', outsideFile],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '-i', outsideFile],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '-Di', outsideFile],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['base64', '-i', ''], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['base64', '-i-d'], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '--input', '-d'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '--input=-d'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '-Do~/.gemini/settings.json', '-ipayload.b64'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', `-Do${outsideFile}`, '-ipayload.b64'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '-Do', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '-do', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', `--out=${outsideFile}`],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '--o', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
    });

    it('should reject symlinked hyphen filenames, missing values, unknown flags, and BSD -i ambiguity', () => {
      expect(
        isKnownSafeCommand(
          ['base64', '-i', '--', outsideFile],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', `-w${outsideFile}`],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '--wrap=abc', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', `-b${outsideFile}`],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '--unknown-flag', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      const hyphenSymlink = path.join(workspaceDir, '-escapedFile');
      fs.symlinkSync(outsideFile, hyphenSymlink);
      expect(
        isKnownSafeCommand(
          ['base64', '--', '-escapedFile'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      // BSD `-i` / trailing-`i` cluster consumes dash-prefixed tokens as filenames
      const dashDSymlink = path.join(workspaceDir, '-d');
      fs.symlinkSync(outsideFile, dashDSymlink);
      expect(
        isKnownSafeCommand(['base64', '-i', '-d'], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '-Di', '--decode'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '-i', '--', '-Do/tmp/out'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '-Di', '--', '-o/tmp/out'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '--in', '--', '-o', '/tmp/out'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '-D', '-i', '-b', '-o/tmp/out', '-ipayload.b64'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['base64', '-D', '-i', '--break', '-o/tmp/out', '-ipayload.b64'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          [
            'base64',
            '--input',
            '--wrap',
            '--output=/tmp/out',
            '--input=payload.b64',
          ],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      // Missing required option values fail closed
      expect(
        isKnownSafeCommand(['base64', '--input'], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['base64', '--wrap'], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['base64', '--break'], workspaceDir, workspaceDir),
      ).toBe(false);
    });

    it('should reject untrusted, relative, and bare mixed-case base64 binaries', () => {
      expect(
        isKnownSafeCommand(
          ['/usr/bin/base64', '-i/etc/passwd'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/base64', '-Do/tmp/out'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['./base64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['Base64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/BASE64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
    });

    it('should allow read-only trusted path-qualified base64 while rejecting unsafe args and mixed-case variants', () => {
      const binDir = path.resolve('/usr/bin');
      const base64Bin = path.resolve('/usr/bin/base64');
      const upperBase64Bin = path.resolve('/usr/bin/BASE64');
      const coreutilsBin = path.resolve('/usr/bin/coreutils');
      const trustedPaths = new Set([
        binDir,
        base64Bin,
        upperBase64Bin,
        coreutilsBin,
      ]);

      vi.mocked(paths.isTrustedSystemPath).mockImplementation((p) =>
        trustedPaths.has(p),
      );
      mockTrustedCommandRealpath((target, orig) => {
        const key = String(target);
        if (key === binDir) return binDir;
        if (key === base64Bin) return base64Bin;
        if (key === upperBase64Bin) return upperBase64Bin;
        return orig(target);
      });

      expect(
        isKnownSafeCommand(
          ['/usr/bin/base64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/base64', '-i/etc/passwd'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/base64', '-Do/tmp/out'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/BASE64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      // Symlinked multicall coreutils binary inside trusted system dirs still passes
      mockTrustedCommandRealpath((target, orig) => {
        const key = String(target);
        if (key === binDir) return binDir;
        if (key === base64Bin) return coreutilsBin;
        return orig(target);
      });
      expect(
        isKnownSafeCommand(
          ['/usr/bin/base64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
    });

    it('should reject path-qualified base64 containing .. segments that lexically resolve to a trusted path', () => {
      const binDir = path.resolve('/usr/bin');
      const base64Bin = path.resolve('/usr/bin/base64');
      const trustedPaths = new Set([binDir, base64Bin]);

      vi.mocked(paths.isTrustedSystemPath).mockImplementation((p) =>
        trustedPaths.has(p),
      );
      mockTrustedCommandRealpath((target, orig) => {
        const key = String(target);
        if (key === binDir) return binDir;
        if (key === base64Bin) return base64Bin;
        return orig(target);
      });

      expect(
        isKnownSafeCommand(
          ['/usr/bin/base64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['/tmp/symlink/../../usr/bin/base64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['/usr/bin/../bin/base64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
    });

    it('should reject symlink target mismatches, untrusted parents, and encoded traversals in isTrustedCommandPath', () => {
      const binDir = path.resolve('/usr/bin');
      const base64Bin = path.resolve('/usr/bin/base64');
      const unexpectedBin = path.resolve('/usr/bin/other-tool');
      const untrustedLinkDir = path.resolve('/usr/bin/untrusted-link');
      const untrustedLinkBin = path.resolve('/usr/bin/untrusted-link/base64');
      const untrustedRealDir = path.resolve('/tmp/untrusted');
      const trustedPaths = new Set([
        binDir,
        base64Bin,
        unexpectedBin,
        untrustedLinkDir,
        untrustedLinkBin,
      ]);

      vi.mocked(paths.isTrustedSystemPath).mockImplementation((p) =>
        trustedPaths.has(p),
      );

      // Literal `%2f..%2f` file inside workspace must not URL-decode to /usr/bin/base64
      const encodedExec = path.join(
        workspaceDir,
        'a%2f..%2f..%2f..%2f..%2fusr%2fbin',
        'base64',
      );
      fs.mkdirSync(path.dirname(encodedExec), { recursive: true });
      fs.writeFileSync(encodedExec, '');
      expect(
        isKnownSafeCommand(
          [encodedExec, 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      // Non-existent `%2f..%2f` path must fail closed on realpathSync ENOENT
      expect(
        isKnownSafeCommand(
          [
            '/work/repo/a%2f..%2f..%2f..%2f..%2fusr%2fbin/base64',
            'in_workspace.txt',
          ],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      // Untrusted workspace symlink pointing to trusted `/usr/bin/base64`
      const workspaceSymlink = path.join(workspaceDir, 'base64');
      mockTrustedCommandRealpath((target, orig) => {
        const key = String(target);
        if (key === workspaceSymlink) return base64Bin;
        if (key === untrustedLinkDir) return untrustedRealDir;
        if (key === untrustedLinkBin) return base64Bin;
        if (key === binDir) return binDir;
        if (key === base64Bin) return unexpectedBin;
        return orig(target);
      });
      expect(
        isKnownSafeCommand(
          [workspaceSymlink, 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      // Trusted invoked path whose parent directory symlink resolves outside trusted dirs
      expect(
        isKnownSafeCommand(
          ['/usr/bin/untrusted-link/base64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);

      // Trusted `/usr/bin/base64` symlinked to an unexpected binary name (`/usr/bin/other-tool`)
      expect(
        isKnownSafeCommand(
          ['/usr/bin/base64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
    });

    it('should strip Windows extended-length prefixes in isTrustedCommandPath', () => {
      const platformSpy = vi
        .spyOn(process, 'platform', 'get')
        .mockReturnValue('win32');
      try {
        const winCmdInput = 'C:\\Windows\\System32\\base64';
        const winCmdResolved = 'C:\\Windows\\System32\\base64';
        const winDir = 'C:\\Windows\\System32';
        const spy = mockTrustedCommandRealpath((target, orig) => {
          if (String(target) === winCmdResolved) {
            return `\\\\?\\${winCmdResolved}`;
          }
          if (String(target) === winDir) {
            return `\\\\?\\${winDir}`;
          }
          return orig(target);
        });
        vi.mocked(paths.isTrustedSystemPath).mockImplementation(
          (p) => p === winCmdResolved || p === winDir,
        );

        expect(
          isKnownSafeCommand([winCmdInput, '-'], workspaceDir, workspaceDir),
        ).toBe(true);
        expect(spy).toHaveBeenCalledWith(winCmdResolved);
        expect(spy).toHaveBeenCalledWith(winDir);
        expect(paths.isTrustedSystemPath).toHaveBeenCalledWith(winCmdResolved);
        expect(paths.isTrustedSystemPath).toHaveBeenCalledWith(winDir);
      } finally {
        platformSpy.mockRestore();
      }
    });

    it('should flag output-writing base64 forms in isDangerousCommand without false positives on input filenames', () => {
      expect(isDangerousCommand(['base64', '-o', 'out.txt'])).toBe(true);
      expect(isDangerousCommand(['base64', '-oout.txt'])).toBe(true);
      expect(isDangerousCommand(['base64', '--output=out.txt'])).toBe(true);
      expect(isDangerousCommand(['base64', '-Do/tmp/out.json'])).toBe(true);
      expect(isDangerousCommand(['base64', '-Do', 'out.txt'])).toBe(true);
      expect(isDangerousCommand(['base64', '--out=out.txt'])).toBe(true);
      expect(isDangerousCommand(['base64', '--o', 'in_workspace.txt'])).toBe(
        true,
      );
      expect(isDangerousCommand(['/usr/bin/base64', '-Do/tmp/out.json'])).toBe(
        true,
      );
      expect(
        isDangerousCommand([
          'Base64',
          '-Do~/.gemini/settings.json',
          '-ipayload.b64',
        ]),
      ).toBe(true);
      expect(
        isDangerousCommand(['/usr/bin/BASE64', '-Do/tmp/out', '-ipayload.b64']),
      ).toBe(true);
      expect(isDangerousCommand(['base64.exe', '--output=out.txt'])).toBe(true);
      expect(isDangerousCommand(['C:\\Tools\\BASE64.EXE', '-Do/tmp/out'])).toBe(
        true,
      );
      expect(isDangerousCommand(['base64', '-i', '--', '-Do/tmp/out'])).toBe(
        true,
      );
      expect(isDangerousCommand(['base64', '-Di', '--', '-o/tmp/out'])).toBe(
        true,
      );
      expect(isDangerousCommand(['base64', '-i', '-o/tmp/out'])).toBe(true);
      expect(isDangerousCommand(['base64', '-i', '--output=/tmp/out'])).toBe(
        true,
      );
      expect(
        isDangerousCommand(['base64', '--input', '--output=/tmp/out']),
      ).toBe(true);
      expect(
        isDangerousCommand(['base64', '--in', '--', '-o', '/tmp/out']),
      ).toBe(true);
      expect(isDangerousCommand(['base64', '--inp', '--', '-Do/tmp/out'])).toBe(
        true,
      );
      expect(
        isDangerousCommand([
          'base64',
          '-D',
          '-i',
          '-b',
          '-o/tmp/out',
          '-ipayload.b64',
        ]),
      ).toBe(true);
      expect(
        isDangerousCommand([
          'base64',
          '-D',
          '-i',
          '--break',
          '-o/tmp/out',
          '-ipayload.b64',
        ]),
      ).toBe(true);
      expect(
        isDangerousCommand([
          'base64',
          '--input',
          '--wrap',
          '--output=/tmp/out',
          '--input=payload.b64',
        ]),
      ).toBe(true);
      expect(isDangerousCommand(['base64', '--wrap', '--', '-o/tmp/out'])).toBe(
        true,
      );
      expect(isDangerousCommand(['base64', '-w', '--', '-o/tmp/out'])).toBe(
        true,
      );

      expect(isDangerousCommand(['base64', '-ioutput.b64'])).toBe(false);
      expect(isDangerousCommand(['base64', '-Dioutput.b64'])).toBe(false);
      expect(isDangerousCommand(['base64', '--', '-o'])).toBe(false);
      expect(isDangerousCommand(['base64', '-w', '0', '--', '-o'])).toBe(false);
    });

    it('should allow valid read-only BSD and GNU base64 invocations within workspace', () => {
      expect(
        isKnownSafeCommand(
          ['base64', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '--', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '-d', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '-D', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '--decode', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '-i', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['base64', '-i', '-'], workspaceDir, workspaceDir),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '-ioutput.b64'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '-Dioutput.b64'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '--input=in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '--input', '-'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['base64', '--input=-'], workspaceDir, workspaceDir),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '-w', '0', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '--wrap', '0', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '-w0', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '--wrap=0', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '-b', '76', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '-b0', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', '--break=76', 'in_workspace.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['base64', '-'], workspaceDir, workspaceDir),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['base64', '-d', '-'], workspaceDir, workspaceDir),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['base64', '-d', '-i'], workspaceDir, workspaceDir),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['base64', 'in_workspace.txt', '-i'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
    });
  });

  describe('blocked sensitive path segments in isKnownSafeCommand', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'gemini-cli-test-blocked-'),
    );
    const workspaceDir = path.join(tempDir, 'workspace');

    beforeEach(() => {
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.writeFileSync(
        path.join(workspaceDir, 'in_workspace.txt'),
        'in workspace',
      );
    });

    afterAll(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('should reject blocked sensitive path segments in file-reading commands and cwd', () => {
      const blockedCommands: string[][] = [
        ['cat', 'gha-creds-12345.json'],
        ['cat', 'subdir/GHA-CREDS-abc.JSON'],
        ['cat', '.env'],
        ['cat', '.env.local'],
        ['head', '-n', '10', 'config/.env.production'],
        ['tail', '.git/config'],
        ['cat', 'node_modules/pkg/index.js'],
        ['grep', 'SECRET', '.env'],
        ['sed', '-n', '1,5p', 'gha-creds-abc.json'],
        ['base64', '.env'],
        ['find', '.git'],
        ['ls', '.git'],
        ['cd', '.git'],
      ];

      for (const cmd of blockedCommands) {
        expect(
          isKnownSafeCommand(cmd, workspaceDir, workspaceDir),
          `Expected false for: ${cmd.join(' ')}`,
        ).toBe(false);
      }

      // Blocked cwd (e.g. .git) must not auto-approve even commands without path args
      expect(
        isKnownSafeCommand(
          ['ls', '-la'],
          path.join(workspaceDir, '.git'),
          workspaceDir,
        ),
      ).toBe(false);

      // Symlink pointing to a blocked sensitive file inside workspace
      const credsFile = path.join(workspaceDir, 'gha-creds-sym.json');
      const envFile = path.join(workspaceDir, '.env');
      const symlinkToCreds = path.join(workspaceDir, 'safe_alias.txt');
      const symlinkToEnv = path.join(workspaceDir, 'env_alias.txt');
      fs.writeFileSync(credsFile, '{"secret":true}');
      fs.writeFileSync(envFile, 'SECRET=1');
      try {
        fs.rmSync(symlinkToCreds, { force: true });
        fs.rmSync(symlinkToEnv, { force: true });
        fs.symlinkSync(credsFile, symlinkToCreds);
        fs.symlinkSync(envFile, symlinkToEnv);
        expect(
          isKnownSafeCommand(
            ['cat', 'safe_alias.txt'],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(
            ['cat', 'env_alias.txt'],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);
      } finally {
        fs.rmSync(symlinkToCreds, { force: true });
        fs.rmSync(symlinkToEnv, { force: true });
        fs.rmSync(credsFile, { force: true });
        fs.rmSync(envFile, { force: true });
      }

      // Safe templates and normal files remain allowed
      for (const safeFile of [
        '.env.example',
        '.env.sample',
        '.env.template',
        '.env.dist',
        'gha-creds.json',
        'in_workspace.txt',
      ]) {
        expect(
          isKnownSafeCommand(['cat', safeFile], workspaceDir, workspaceDir),
          `Expected true for: cat ${safeFile}`,
        ).toBe(true);
      }

      // Workspace nested under an ancestor directory named node_modules must not false-positive
      const nestedWorkspace = path.join(tempDir, 'node_modules', 'project');
      fs.mkdirSync(nestedWorkspace, { recursive: true });
      expect(
        isKnownSafeCommand(
          ['cat', 'README.md'],
          nestedWorkspace,
          nestedWorkspace,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['cat', '.env'], nestedWorkspace, nestedWorkspace),
      ).toBe(false);
    });

    it('should allow legitimate search and filter commands referencing blocked names as non-file operands', () => {
      const allowedCommands: string[][] = [
        ['grep', '-rn', '--exclude-dir=node_modules', 'TODO', 'src'],
        ['grep', '-rn', '--exclude-dir', 'node_modules', 'TODO', 'src'],
        ['grep', '-rn', '--exclude-dir=.git', 'TODO', 'src'],
        ['grep', '-rn', '--exclude=.env', 'TODO', 'src'],
        ['grep', '.env', 'src/config.ts'],
        ['grep', '-e', '.env', 'src/config.ts'],
        ['grep', 'src/config.ts', '-e', '.env'],
        ['grep', 'src/config.ts', '--regexp=.env'],
        ['grep', '-e.env', 'src/config.ts'],
        ['grep', '-ie', '.env', 'src/config.ts'],
        ['grep', '--regexp=.env', 'src/config.ts'],
        ['grep', '--regexp', '.env', 'src/config.ts'],
        ['grep', '.env', '--', '-e', 'src/config.ts'],
        ['grep', '.env', '--exclude', '-e', 'src/config.ts'],
        ['grep', '.env', '-'],
        ['grep', '-e', '.env', '-'],
        ['grep', 'node_modules', 'package.json'],
        ['grep', '.git', '.gitignore'],
        [
          'find',
          '.',
          '-name',
          'node_modules',
          '-prune',
          '-o',
          '-name',
          '*.ts',
          '-print',
        ],
        ['find', '.', '-not', '-path', '*/node_modules/*', '-name', '*.ts'],
        ['find', '.', '-name', '.env'],
        ['find', '--', '.', '-name', 'node_modules', '-prune'],
        ['git', '--git-dir=.git', 'status'],
        ['git', '--git-dir', '.git', 'status'],
        ['git', 'log', '-S', '.env'],
        ['git', 'log', '-S', 'node_modules'],
        ['git', 'log', '-G', '.env'],
        ['git', 'log', '--grep', '.env'],
      ];

      for (const cmd of allowedCommands) {
        expect(
          isKnownSafeCommand(cmd, workspaceDir, workspaceDir),
          `Expected true for: ${cmd.join(' ')}`,
        ).toBe(true);
      }

      const blockedControls: string[][] = [
        ['grep', 'SECRET', '.env'],
        ['grep', '-', '.env'],
        ['grep', '-e', 'SECRET', '.env'],
        ['grep', '.env', '-e', 'SECRET'],
        ['grep', '.env', '-eSECRET'],
        ['grep', '.env', '-e=SECRET'],
        ['grep', '.env', '-ie', 'SECRET'],
        ['grep', '.env', '-ie=SECRET'],
        ['grep', '.env', '-f', 'patterns.txt'],
        ['grep', '.env', '-Ef', 'patterns.txt'],
        ['grep', '.env', '-fpatterns.txt'],
        ['grep', '.env', '--regexp=SECRET'],
        ['grep', '.env', '--regexp', 'SECRET'],
        ['grep', '.env', '--reg=SECRET'],
        ['grep', '.env', '--reg', 'SECRET'],
        ['grep', '.env', '--file=patterns.txt'],
        ['grep', '.env', '--file', 'patterns.txt'],
        ['grep', '.env', '-m', '--', '-e', 'SECRET'],
        ['grep', '-e', 'SECRET', '--', '.env'],
        ['grep', '--', '-e', '.env'],
        ['grep', '-e', '.env', '.env'],
        ['grep', '-e', 'SECRET', '--color', '.env'],
        ['grep', '-f', '.env', 'src/config.ts'],
        ['grep', '--file=.env', 'src/config.ts'],
        ['grep', '--exclude-from=.env', 'TODO', 'src'],
        ['grep', '--exclude-f=.env', 'TODO', 'src'],
        ['find', '.git'],
        ['find', '--', '.git', '-name', '*.ts'],
        ['find', '-f', '.git'],
        ['find', '.', '-newer', '.env'],
        ['git', '--git-dir=../outside/.git', 'status'],
        ['git', '-C', '.git', 'status'],
        ['git', '--work-tree=.git', 'status'],
        ['git', 'diff', '.env'],
        ['git', 'diff', '--', '.env'],
        ['git', 'diff', '-M', '.env'],
        ['git', 'diff', '-O', '.env'],
      ];

      for (const cmd of blockedControls) {
        expect(
          isKnownSafeCommand(cmd, workspaceDir, workspaceDir),
          `Expected false for: ${cmd.join(' ')}`,
        ).toBe(false);
      }

      // ripgrep (trusted executable path)
      mockTrustedCommandRealpath(() => '/usr/bin/rg');
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(true);

      const allowedRgCommands: string[][] = [
        ['/usr/bin/rg', '.env', 'src'],
        ['/usr/bin/rg', 'node_modules', 'src'],
        ['/usr/bin/rg', '--glob=!**/node_modules/**', 'foo', 'src'],
        ['/usr/bin/rg', '-g', '!**/.git/**', 'foo', 'src'],
        ['/usr/bin/rg', '--regexp=.env', 'src'],
        ['/usr/bin/rg', '--regexp', '.env', 'src'],
        ['/usr/bin/rg', '-e', '.env', 'src'],
        ['/usr/bin/rg', 'src', '-e', '.env'],
        ['/usr/bin/rg', 'src', '--regexp=.env'],
        ['/usr/bin/rg', '.env', '--', '-e', 'src'],
        ['/usr/bin/rg', '-e', '.env', '-'],
      ];

      for (const cmd of allowedRgCommands) {
        expect(
          isKnownSafeCommand(cmd, workspaceDir, workspaceDir),
          `Expected true for: ${cmd.join(' ')}`,
        ).toBe(true);
      }

      const blockedRgControls: string[][] = [
        ['/usr/bin/rg', 'SECRET', '.env'],
        ['/usr/bin/rg', '-', '.env'],
        ['/usr/bin/rg', '-e', 'SECRET', '.env'],
        ['/usr/bin/rg', '.env', '-e', 'SECRET'],
        ['/usr/bin/rg', '.env', '-eSECRET'],
        ['/usr/bin/rg', '.env', '-e=SECRET'],
        ['/usr/bin/rg', '.env', '-ie', 'SECRET'],
        ['/usr/bin/rg', '.env', '-ie=SECRET'],
        ['/usr/bin/rg', '.env', '-f', 'patterns.txt'],
        ['/usr/bin/rg', '.env', '-if', 'patterns.txt'],
        ['/usr/bin/rg', '.env', '--regexp=SECRET'],
        ['/usr/bin/rg', '.env', '--regexp', 'SECRET'],
        ['/usr/bin/rg', '.env', '--file=patterns.txt'],
        ['/usr/bin/rg', '.env', '--file', 'patterns.txt'],
        ['/usr/bin/rg', '.env', '--files'],
        ['/usr/bin/rg', '.git', '--files'],
        ['/usr/bin/rg', '-e', 'SECRET', '--', '.env'],
        ['/usr/bin/rg', '--', '-e', '.env'],
        ['/usr/bin/rg', '-f', '.env', 'src'],
        ['/usr/bin/rg', '--file=.env', 'src'],
        ['/usr/bin/rg', '--ignore-file=.env', 'foo', 'src'],
        ['/usr/bin/rg', '--files', '.git'],
        ['/usr/bin/rg', 'foo', '.git'],
      ];

      for (const cmd of blockedRgControls) {
        expect(
          isKnownSafeCommand(cmd, workspaceDir, workspaceDir),
          `Expected false for: ${cmd.join(' ')}`,
        ).toBe(false);
      }

      // An existing `-e` file in cwd must not bypass trailing `-e` detection
      const decoyFlagFile = path.join(workspaceDir, '-e');
      fs.writeFileSync(decoyFlagFile, 'decoy');
      try {
        expect(
          isKnownSafeCommand(
            ['grep', '.env', '-e', 'SECRET'],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(
            ['/usr/bin/rg', '.env', '-e', 'SECRET'],
            workspaceDir,
            workspaceDir,
          ),
        ).toBe(false);
      } finally {
        fs.rmSync(decoyFlagFile, { force: true });
      }
    });

    it('should handle macOS (darwin) mixed-case ancestor node_modules and sensitive filenames', () => {
      const platformSpy = vi
        .spyOn(process, 'platform', 'get')
        .mockReturnValue('darwin');
      try {
        const mixedWorkspace = '/Users/Dev/Node_Modules/Project';
        const lowerCwd = '/Users/dev/node_modules/project';

        expect(
          isKnownSafeCommand(['cat', 'README.md'], lowerCwd, mixedWorkspace),
        ).toBe(true);
        expect(
          isKnownSafeCommand(['cat', '.ENV'], lowerCwd, mixedWorkspace),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['cat', '.ENV.EXAMPLE'], lowerCwd, mixedWorkspace),
        ).toBe(true);
        expect(
          isKnownSafeCommand(
            ['cat', 'GHA-CREDS-123.JSON'],
            lowerCwd,
            mixedWorkspace,
          ),
        ).toBe(false);
      } finally {
        platformSpy.mockRestore();
      }
    });
  });
});
