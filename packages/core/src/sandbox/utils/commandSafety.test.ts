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
      expect(isKnownSafeCommand(['/usr/bin/rg', '-iz', 'pattern'])).toBe(false);
      expect(isKnownSafeCommand(['/usr/bin/rg', '-niz', 'pattern'])).toBe(
        false,
      );
      expect(isKnownSafeCommand(['/usr/bin/rg', '-zi', 'pattern'])).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-e', '--', '-iz', 'pattern']),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--regexp', '--', '-z', 'pattern']),
      ).toBe(false);
      expect(isKnownSafeCommand(['/usr/bin/rg', '-e', '--', '-L', '.'])).toBe(
        false,
      );
      expect(isKnownSafeCommand(['/usr/bin/rg', '-e', '--', '-iL', '.'])).toBe(
        false,
      );
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-e', '--', '--follow', '.']),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-e', '--', '--pre=cat', '.']),
      ).toBe(false);
      expect(isKnownSafeCommand(['/usr/bin/rg', '--pre=cat', 'pattern'])).toBe(
        false,
      );
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--pre', 'cat', 'pattern']),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--hostname-bin=/tmp/evil', 'pat']),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-if/etc/passwd', 'pattern']),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-f=/etc/passwd', 'pattern']),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-if=/etc/passwd', 'pattern']),
      ).toBe(false);
      expect(isKnownSafeCommand(['/usr/bin/rg', '-f=', 'pattern'])).toBe(false);
      expect(isKnownSafeCommand(['/usr/bin/rg', '--file=', 'pattern'])).toBe(
        false,
      );
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--ignore-file=', 'pattern']),
      ).toBe(false);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '--ignore-file',
          '/etc/passwd',
          'p',
        ]),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-e', '--', '-f', '/etc/passwd']),
      ).toBe(false);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '-e',
          '--file',
          '-f/etc/passwd',
          '.',
        ]),
      ).toBe(false);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '-e',
          '--file',
          '--file=/etc/passwd',
          '.',
        ]),
      ).toBe(false);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '--regexp',
          '--file',
          '--ignore-file=/etc/passwd',
          '.',
        ]),
      ).toBe(false);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '-g',
          '-f',
          '--file=/etc/passwd',
          'pattern',
          '.',
        ]),
      ).toBe(false);
      expect(isKnownSafeCommand(['/usr/bin/rg', '-f', '--', '-z', '.'])).toBe(
        false,
      );
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--pre-glob', '--', '-z', '.']),
      ).toBe(false);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '--hyperlink-format',
          '--',
          '-z',
          '.',
        ]),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--in', 'paths.txt', 'root']),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--in=paths.txt', 'root']),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--in0', 'paths.txt', 'root']),
      ).toBe(false);
      expect(isKnownSafeCommand(['/usr/bin/rg', '--in0=-', 'root'])).toBe(
        false,
      );
      expect(
        isKnownSafeCommand([
          'bash',
          '-lc',
          'echo /etc/passwd | /usr/bin/rg --in - root',
        ]),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--in', '--', '--pre=sh', 'p', '.']),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--in0', '--', '-z', 'p', '.']),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-G', '--', '--pre=sh', 'p', '.']),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-iG', '--', '-z', 'p', '.']),
      ).toBe(false);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '--glob-not',
          '--',
          '--pre=sh',
          'p',
          '.',
        ]),
      ).toBe(false);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '--max-bytes',
          '--',
          '-z',
          'p',
          '.',
        ]),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-G', '--', '-f/etc/passwd', '.']),
      ).toBe(false);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '--glob-not',
          '--',
          '--file=/etc/passwd',
          '.',
        ]),
      ).toBe(false);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '--max-bytes',
          '--',
          '--ignore-file=/etc/passwd',
          '.',
        ]),
      ).toBe(false);
      expect(isKnownSafeCommand(['/usr/bin/rg', '-e'])).toBe(false);
      expect(isKnownSafeCommand(['/usr/bin/rg', '--regexp'])).toBe(false);
      expect(
        isKnownSafeCommand(['bash', '-lc', '/usr/bin/rg -iz pattern .']),
      ).toBe(false);

      // Value-taking short flags whose values contain `z`, or `--` terminators, remain safe
      expect(isKnownSafeCommand(['/usr/bin/rg', '-ez', 'file.txt'])).toBe(true);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-g*.gz', 'pattern', 'file.txt']),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-Gz', 'pattern', 'file.txt']),
      ).toBe(true);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '-G',
          '*.min.js',
          'pattern',
          'file.txt',
        ]),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-G', '/dist', 'pattern', '.']),
      ).toBe(true);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '--glob-not',
          '*.min.js',
          'pattern',
          '.',
        ]),
      ).toBe(true);
      expect(
        isKnownSafeCommand([
          '/usr/bin/rg',
          '--max-bytes',
          '4096',
          'pattern',
          '.',
        ]),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '-tzig', 'pattern', 'file.txt']),
      ).toBe(true);
      expect(isKnownSafeCommand(['/usr/bin/rg', '-e', '-z', 'file.txt'])).toBe(
        true,
      );
      expect(isKnownSafeCommand(['/usr/bin/rg', '-f', '-z', 'file.txt'])).toBe(
        true,
      );
      expect(
        isKnownSafeCommand(['/usr/bin/rg', '--pre-glob', '*.pdf', 'pat', '.']),
      ).toBe(true);
      expect(isKnownSafeCommand(['/usr/bin/rg', '--', '-z', 'file.txt'])).toBe(
        true,
      );
    });

    it('should check --ignore-file - against workspace boundary unlike --file -', () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'gemini-cli-rg-ignore-'),
      );
      const ws = fs.realpathSync(tempDir);
      const dashPath = path.join(ws, '-');
      const outsidePath = path.resolve(ws, '..', 'outside-ignore');
      const resolvedRg = path.resolve('/usr/bin/rg');
      const resolvedRgDir = path.dirname(resolvedRg);
      mockTrustedCommandRealpath((targetPath, originalImpl) => {
        const target = String(targetPath);
        if (target === resolvedRg || target === resolvedRgDir) {
          return '/usr/bin/rg';
        }
        if (target === dashPath) {
          return outsidePath;
        }
        return originalImpl(targetPath);
      });
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(true);
      const originalLstat = fs.lstatSync;
      const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((
        p: fs.PathLike,
        opts?: fs.StatSyncOptions,
      ) => {
        if (String(p) === dashPath) {
          return { isSymbolicLink: () => true } as fs.Stats;
        }
        return originalLstat(p, opts);
      }) as typeof fs.lstatSync);
      try {
        expect(
          isKnownSafeCommand(
            ['/usr/bin/rg', '--ignore-file', '-', 'pat'],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['/usr/bin/rg', '--ignore-file=-', 'pat'], ws, ws),
        ).toBe(false);
        expect(
          isKnownSafeCommand(['/usr/bin/rg', '--file', '-', 'pat'], ws, ws),
        ).toBe(true);
      } finally {
        lstatSpy.mockRestore();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should still consume value-flag args even when a matching hyphen file exists in cwd', () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'gemini-cli-rg-flagfile-'),
      );
      const ws = fs.realpathSync(tempDir);
      fs.writeFileSync(path.join(ws, '-e'), 'placeholder');
      const resolvedRg = path.resolve('/usr/bin/rg');
      const resolvedRgDir = path.dirname(resolvedRg);
      mockTrustedCommandRealpath((targetPath, originalImpl) => {
        const target = String(targetPath);
        if (target === resolvedRg || target === resolvedRgDir) {
          return '/usr/bin/rg';
        }
        return originalImpl(targetPath);
      });
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(true);
      try {
        expect(
          isKnownSafeCommand(
            ['/usr/bin/rg', '-e', '--file', '-f/etc/passwd', '.'],
            ws,
            ws,
          ),
        ).toBe(false);
        expect(
          isKnownSafeCommand(
            ['/usr/bin/rg', '-e', '--', '-f', '/etc/passwd'],
            ws,
            ws,
          ),
        ).toBe(false);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should consider rg dangerous with unsafe args', () => {
      mockTrustedCommandRealpath(() => '/usr/bin/rg');
      vi.mocked(paths.isTrustedSystemPath).mockReturnValue(true);

      expect(
        isDangerousCommand(['/usr/bin/rg', '--search-zip', 'pattern']),
      ).toBe(true);
      expect(isDangerousCommand(['/usr/bin/rg', '-z', 'pattern'])).toBe(true);
      expect(isDangerousCommand(['/usr/bin/rg', '-iz', 'pattern'])).toBe(true);
      expect(isDangerousCommand(['/usr/bin/rg', '-niz', 'pattern'])).toBe(true);
      expect(isDangerousCommand(['/usr/bin/rg', '-zi', 'pattern'])).toBe(true);
      expect(
        isDangerousCommand(['/usr/bin/rg', '-e', '--', '-iz', 'pattern']),
      ).toBe(true);
      expect(
        isDangerousCommand(['/usr/bin/rg', '-f', '--', '-z', 'pattern']),
      ).toBe(true);
      expect(
        isDangerousCommand(['/usr/bin/rg', '--regexp', '--', '-z', 'pattern']),
      ).toBe(true);
      expect(
        isDangerousCommand(['/usr/bin/rg', '--pre-glob', '--', '-z', 'pat']),
      ).toBe(true);
      expect(
        isDangerousCommand([
          '/usr/bin/rg',
          '--hyperlink-format',
          '--',
          '-z',
          'pat',
        ]),
      ).toBe(true);
      expect(
        isDangerousCommand(['/usr/bin/rg', '--maxdepth', '--', '-z', 'pat']),
      ).toBe(true);
      expect(
        isDangerousCommand(['/usr/bin/rg', '--in', '--', '--pre=sh', 'pat']),
      ).toBe(true);
      expect(
        isDangerousCommand(['/usr/bin/rg', '--in0', '--', '-z', 'pat']),
      ).toBe(true);
      expect(
        isDangerousCommand(['/usr/bin/rg', '-G', '--', '--pre=sh', 'pat']),
      ).toBe(true);
      expect(
        isDangerousCommand(['/usr/bin/rg', '-iG', '--', '-z', 'pat']),
      ).toBe(true);
      expect(
        isDangerousCommand([
          '/usr/bin/rg',
          '--glob-not',
          '--',
          '--pre=sh',
          'pat',
        ]),
      ).toBe(true);
      expect(
        isDangerousCommand(['/usr/bin/rg', '--max-bytes', '--', '-z', 'pat']),
      ).toBe(true);
      expect(isDangerousCommand(['/usr/bin/rg', '--pre=cat', 'pattern'])).toBe(
        true,
      );
      expect(
        isDangerousCommand(['/usr/bin/rg', '--hostname-bin', '/tmp/evil']),
      ).toBe(true);
      expect(isDangerousCommand(['RG', '--pre=sh', 'pattern'])).toBe(true);
      expect(isDangerousCommand(['/usr/bin/RG', '-iz', 'pattern'])).toBe(true);

      expect(isDangerousCommand(['/usr/bin/rg', '-ez', 'file.txt'])).toBe(
        false,
      );
      expect(isDangerousCommand(['/usr/bin/rg', '-g*.gz', 'pattern'])).toBe(
        false,
      );
      expect(isDangerousCommand(['/usr/bin/rg', '-Gz', 'pattern'])).toBe(false);
      expect(isDangerousCommand(['/usr/bin/rg', '-G', '-z', 'pattern'])).toBe(
        false,
      );
      expect(isDangerousCommand(['/usr/bin/rg', '-tzig', 'pattern'])).toBe(
        false,
      );
      expect(isDangerousCommand(['/usr/bin/rg', '-e', '-z', 'file.txt'])).toBe(
        false,
      );
      expect(isDangerousCommand(['/usr/bin/rg', '-f', '-z', 'file.txt'])).toBe(
        false,
      );
      expect(
        isDangerousCommand(['/usr/bin/rg', '--pre-glob', '*.pdf', 'pattern']),
      ).toBe(false);
      expect(isDangerousCommand(['/usr/bin/rg', '--', '-z', 'file.txt'])).toBe(
        false,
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

  describe('uniq command safety', () => {
    let tempDir: string;
    let workspaceDir: string;
    let outsideDir: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-uniq-safety-'));
      workspaceDir = path.join(tempDir, 'workspace');
      outsideDir = path.join(tempDir, 'outside');
      fs.mkdirSync(workspaceDir);
      fs.mkdirSync(outsideDir);
      fs.writeFileSync(path.join(workspaceDir, 'in.txt'), 'a\na\n');
      fs.writeFileSync(path.join(workspaceDir, 'out.txt'), 'original\n');
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret\n');
    });

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('should reject uniq invocations that write an output file, trail args after input, use unknown flags, or escape workspace', () => {
      const outsideFile = path.join(outsideDir, 'secret.txt');

      expect(
        isKnownSafeCommand(
          ['uniq', 'in.txt', 'out.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '-', '.gemini/settings.json'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '-c', 'in.txt', 'out.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '-f', '1', 'in.txt', 'out.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '--', 'in.txt', 'out.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(['uniq', 'in.txt', '-'], workspaceDir, workspaceDir),
      ).toBe(false);
      // BSD uniq treats trailing flags after input as an output file path
      expect(
        isKnownSafeCommand(
          ['uniq', 'in.txt', '-c'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', 'in.txt', '--'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      // Escaping input paths
      expect(
        isKnownSafeCommand(['uniq', outsideFile], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '--', outsideFile],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      // Invalid / unknown / obsolete flags fail closed
      expect(
        isKnownSafeCommand(['uniq', '-f'], workspaceDir, workspaceDir),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '-f', '-1', 'in.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '--skip-fields'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '--skip-f', '1', 'in.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '--all-repeated=bad', 'in.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '+2', 'in.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '-1', 'in.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['uniq', '-x', 'in.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(isKnownSafeCommand(['uniq', ''], workspaceDir, workspaceDir)).toBe(
        false,
      );
      // Shell-wrapped uniq writing an output file is rejected while read-only is allowed
      expect(
        isKnownSafeCommand(
          ['bash', '-lc', 'uniq in.txt out.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(false);
      expect(
        isKnownSafeCommand(
          ['bash', '-lc', 'uniq -c in.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
    });

    it('should allow read-only workspace-local uniq invocations', () => {
      expect(isKnownSafeCommand(['uniq'], workspaceDir, workspaceDir)).toBe(
        true,
      );
      expect(
        isKnownSafeCommand(['uniq', '-'], workspaceDir, workspaceDir),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['uniq', '-c'], workspaceDir, workspaceDir),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['uniq', '-ci', 'in.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['uniq', '-f', '1', '-s', '2', '-w', '10', 'in.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['uniq', '-cf1', '-s2', '-w10', 'in.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          [
            'uniq',
            '--count',
            '--ignore-case',
            '--skip-fields=1',
            '--skip-chars',
            '2',
            '--check-chars=10',
            '--all-repeated=separate',
            'in.txt',
          ],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(
          ['uniq', '--group=both', '--', 'in.txt'],
          workspaceDir,
          workspaceDir,
        ),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['uniq', '-c', '-'], workspaceDir, workspaceDir),
      ).toBe(true);
      expect(
        isKnownSafeCommand(['uniq', '--', '-'], workspaceDir, workspaceDir),
      ).toBe(true);
    });

    it('should reject uniq input symlinks escaping workspace including hyphen names after --', () => {
      const ws = fs.realpathSync(workspaceDir);
      const outsideSecret = path.join(
        fs.realpathSync(outsideDir),
        'secret.txt',
      );
      const linkPath = path.join(ws, 'escape-link');
      const dashLinkPath = path.join(ws, '-escapedFile');
      mockTrustedCommandRealpath((targetPath, originalImpl) => {
        const target = String(targetPath);
        if (target === linkPath || target === dashLinkPath) {
          return outsideSecret;
        }
        return originalImpl(targetPath);
      });
      const originalLstat = fs.lstatSync;
      const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((
        p: fs.PathLike,
        opts?: fs.StatSyncOptions,
      ) => {
        const target = String(p);
        if (target === linkPath || target === dashLinkPath) {
          return { isSymbolicLink: () => true } as fs.Stats;
        }
        return originalLstat(p, opts);
      }) as typeof fs.lstatSync);
      try {
        expect(isKnownSafeCommand(['uniq', 'in.txt'], ws, ws)).toBe(true);
        expect(isKnownSafeCommand(['uniq', 'escape-link'], ws, ws)).toBe(false);
        expect(isKnownSafeCommand(['uniq', '--', '-escapedFile'], ws, ws)).toBe(
          false,
        );
      } finally {
        lstatSpy.mockRestore();
      }
    });

    it('should flag output-writing uniq invocations as dangerous across GNU and BSD forms', () => {
      expect(isDangerousCommand(['uniq', 'in.txt', 'out.txt'])).toBe(true);
      expect(isDangerousCommand(['uniq', '-', '.gemini/settings.json'])).toBe(
        true,
      );
      expect(isDangerousCommand(['uniq', '-c', 'in.txt', 'out.txt'])).toBe(
        true,
      );
      expect(isDangerousCommand(['uniq', '-f', '1', 'in.txt', 'out.txt'])).toBe(
        true,
      );
      expect(isDangerousCommand(['uniq', '-cf1', 'in.txt', 'out.txt'])).toBe(
        true,
      );
      expect(
        isDangerousCommand(['uniq', '--skip-f', '1', 'in.txt', 'out.txt']),
      ).toBe(true);
      expect(
        isDangerousCommand(['uniq', '--skip-f', '--', 'in.txt', 'out.txt']),
      ).toBe(true);
      expect(
        isDangerousCommand(['uniq', '--skip-c', '2', 'in.txt', 'out.txt']),
      ).toBe(true);
      expect(
        isDangerousCommand(['uniq', '--ch', '5', 'in.txt', 'out.txt']),
      ).toBe(true);
      expect(
        isDangerousCommand(['uniq', '-cf', '--', 'in.txt', 'out.txt']),
      ).toBe(true);
      expect(isDangerousCommand(['uniq', '-f', '-', 'in.txt', 'out.txt'])).toBe(
        true,
      );
      expect(
        isDangerousCommand(['uniq', '--all-repeated', 'in.txt', 'out.txt']),
      ).toBe(true);
      expect(isDangerousCommand(['uniq', '+0', '.gemini/settings.json'])).toBe(
        true,
      );
      expect(isDangerousCommand(['uniq', '+2', 'in.txt', 'out.txt'])).toBe(
        true,
      );
      expect(isDangerousCommand(['uniq', '-1', 'in.txt', 'out.txt'])).toBe(
        true,
      );
      expect(isDangerousCommand(['uniq', '--', 'in.txt', 'out.txt'])).toBe(
        true,
      );
      expect(isDangerousCommand(['uniq', '--', '-', 'out.txt'])).toBe(true);
      expect(isDangerousCommand(['uniq', '-', '--', 'out.txt'])).toBe(true);
      expect(isDangerousCommand(['uniq', '', 'out.txt'])).toBe(true);
      expect(isDangerousCommand(['uniq', 'in.txt', '-'])).toBe(true);
      expect(isDangerousCommand(['uniq', '-', '-'])).toBe(true);
      expect(isDangerousCommand(['uniq', 'in.txt', '-c'])).toBe(true);
      expect(isDangerousCommand(['/usr/bin/uniq', 'in.txt', 'out.txt'])).toBe(
        true,
      );
      expect(isDangerousCommand(['UNIQ', 'in.txt', 'out.txt'])).toBe(true);

      // Single-input or stdin-only invocations are not dangerous
      expect(isDangerousCommand(['uniq'])).toBe(false);
      expect(isDangerousCommand(['uniq', '-c'])).toBe(false);
      expect(isDangerousCommand(['uniq', 'in.txt'])).toBe(false);
      expect(isDangerousCommand(['uniq', '-f', '1', 'in.txt'])).toBe(false);
      expect(isDangerousCommand(['uniq', '--skip-fields=1', 'in.txt'])).toBe(
        false,
      );
      expect(isDangerousCommand(['uniq', '--', '-c'])).toBe(false);
      expect(isDangerousCommand(['uniq', '-'])).toBe(false);
    });
  });
});
