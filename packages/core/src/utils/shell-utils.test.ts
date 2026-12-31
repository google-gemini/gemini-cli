/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  expect,
  describe,
  it,
  beforeEach,
  beforeAll,
  vi,
  afterEach,
} from 'vitest';
import {
  escapeShellArg,
  getCommandRoots,
  getShellConfiguration,
  initializeShellParsers,
  parseCommandDetails,
  splitCommands,
  stripShellWrapper,
  extractWrappedShellCommands,
  commandInvokesExecutable,
  normalizeCommand,
  hasRedirection,
  hasUnresolvedShellExpansion,
  detectCommandSubstitution,
  hasParsedCommandSubstitution,
  resolveExecutable,
  isInteractiveGeminiCommand,
} from './shell-utils.js';
import path from 'node:path';

const mockPlatform = vi.hoisted(() => vi.fn());
const mockHomedir = vi.hoisted(() => vi.fn());
vi.mock('os', () => ({
  default: {
    platform: mockPlatform,
    homedir: mockHomedir,
  },
  platform: mockPlatform,
  homedir: mockHomedir,
}));

const mockAccessSync = vi.hoisted(() => vi.fn());
vi.mock('node:fs', () => ({
  default: {
    accessSync: mockAccessSync,
    constants: { X_OK: 1 },
  },
  accessSync: mockAccessSync,
  constants: { X_OK: 1 },
}));

const mockSpawnSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({
  spawnSync: mockSpawnSync,
  spawn: vi.fn(),
}));

const mockQuote = vi.hoisted(() => vi.fn());
vi.mock('shell-quote', async (importOriginal) => {
  const actual = await importOriginal<typeof import('shell-quote')>();
  return {
    ...actual,
    quote: mockQuote,
  };
});

const mockDebugLogger = vi.hoisted(() => ({
  error: vi.fn(),
  debug: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('./debugLogger.js', () => ({
  debugLogger: mockDebugLogger,
}));

const isWindowsRuntime = process.platform === 'win32';
const describeWindowsOnly = isWindowsRuntime ? describe : describe.skip;

beforeAll(async () => {
  mockPlatform.mockReturnValue('linux');
  await initializeShellParsers();
});

beforeEach(() => {
  mockPlatform.mockReturnValue('linux');
  mockQuote.mockImplementation((args: string[]) =>
    args.map((arg) => `'${arg}'`).join(' '),
  );
  mockSpawnSync.mockReturnValue({
    stdout: Buffer.from(''),
    stderr: Buffer.from(''),
    status: 0,
    error: undefined,
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

const mockPowerShellResult = (
  commands: Array<{ name: string; text: string }>,
  hasRedirection: boolean,
) => {
  mockSpawnSync.mockReturnValue({
    stdout: Buffer.from(
      JSON.stringify({
        success: true,
        commands,
        hasRedirection,
      }),
    ),
    stderr: Buffer.from(''),
    status: 0,
    error: undefined,
  });
};

describe('normalizeCommand', () => {
  it('should lowercase the command', () => {
    expect(normalizeCommand('NPM')).toBe('npm');
  });

  it('should remove .exe extension', () => {
    expect(normalizeCommand('node.exe')).toBe('node');
  });

  it('should handle absolute paths', () => {
    expect(normalizeCommand('/usr/bin/npm')).toBe('npm');
    expect(normalizeCommand('C:\\Program Files\\nodejs\\node.exe')).toBe(
      'node',
    );
  });
});

describe('getCommandRoots', () => {
  it('should return a single command', () => {
    expect(getCommandRoots('ls -l')).toEqual(['ls']);
  });

  it('should handle paths and return the full path', () => {
    expect(getCommandRoots('/usr/local/bin/node script.js')).toEqual([
      '/usr/local/bin/node',
    ]);
  });

  it('should return an empty array for an empty string', () => {
    expect(getCommandRoots('')).toEqual([]);
  });

  it('should handle a mix of operators', () => {
    const result = getCommandRoots('a;b|c&&d||e&f');
    expect(result).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('should correctly parse a chained command with quotes', () => {
    const result = getCommandRoots('echo "hello" && git commit -m "feat"');
    expect(result).toEqual(['echo', 'git']);
  });

  it('should include nested command substitutions', () => {
    const result = getCommandRoots('echo $(badCommand --danger)');
    expect(result).toEqual(['echo', 'badCommand']);
  });

  it('should include process substitutions', () => {
    const result = getCommandRoots('diff <(ls) <(ls -a)');
    expect(result).toEqual(['diff', 'ls', 'ls']);
  });

  it('should include backtick substitutions', () => {
    const result = getCommandRoots('echo `badCommand --danger`');
    expect(result).toEqual(['echo', 'badCommand']);
  });

  it('should treat parameter expansions with prompt transformations as unsafe', () => {
    const roots = getCommandRoots(
      'echo "${var1=aa\\140 env| ls -l\\140}${var1@P}"',
    );
    expect(roots).toEqual([]);
  });

  it('should not return roots for prompt transformation expansions', () => {
    const roots = getCommandRoots('echo ${foo@P}');
    expect(roots).toEqual([]);
  });

  it('should include nested command substitutions in redirected statements', () => {
    const result = getCommandRoots('echo $(cat secret) > output.txt');
    expect(result).toEqual(['echo', 'cat']);
  });

  it('should correctly identify input redirection with explicit file descriptor', () => {
    const result = parseCommandDetails('ls 2< input.txt');
    const redirection = result?.details.find((d) =>
      d.name.startsWith('redirection'),
    );
    expect(redirection?.name).toBe('redirection (<)');
  });

  it('should filter out all redirections from getCommandRoots', () => {
    expect(getCommandRoots('cat < input.txt')).toEqual(['cat']);
    expect(getCommandRoots('ls 2> error.log')).toEqual(['ls']);
    expect(getCommandRoots('exec 3<&0')).toEqual(['exec']);
  });

  it('should handle parser initialization failures gracefully', async () => {
    // Reset modules to clear singleton state
    vi.resetModules();

    // Mock fileUtils to fail Wasm loading
    vi.doMock('./fileUtils.js', () => ({
      loadWasmBinary: vi.fn().mockRejectedValue(new Error('Wasm load failed')),
    }));

    // Re-import shell-utils with mocked dependencies
    const shellUtils = await import('./shell-utils.js');

    // Should catch the error and not throw
    await expect(shellUtils.initializeShellParsers()).resolves.not.toThrow();

    // Fallback: splitting commands depends on parser, so if parser fails, it returns empty
    const roots = shellUtils.getCommandRoots('ls -la');
    expect(roots).toEqual([]);
  });

  it('should handle bash parser timeouts', () => {
    const nowSpy = vi.spyOn(performance, 'now');
    // Mock performance.now() to trigger timeout:
    // 1st call: start time = 0. deadline = 0 + 1000ms.
    // 2nd call (and onwards): inside progressCallback, return 2000ms.
    nowSpy.mockReturnValueOnce(0).mockReturnValue(2000);

    // Use a very complex command to ensure progressCallback is triggered at least once
    const complexCommand =
      'ls -la && ' + Array(100).fill('echo "hello"').join(' && ');
    const roots = getCommandRoots(complexCommand);
    expect(roots).toEqual([]);
    expect(nowSpy).toHaveBeenCalled();

    expect(mockDebugLogger.error).toHaveBeenCalledWith(
      'Bash command parsing timed out for command:',
      complexCommand,
    );

    nowSpy.mockRestore();
  });
});

describe('hasRedirection', () => {
  it('should detect output redirection', () => {
    expect(hasRedirection('echo hello > world')).toBe(true);
  });

  it('should detect input redirection', () => {
    expect(hasRedirection('cat < input')).toBe(true);
  });

  it('should detect redirection with explicit file descriptor', () => {
    expect(hasRedirection('ls 2> error.log')).toBe(true);
    expect(hasRedirection('exec 3<&0')).toBe(true);
  });

  it('should detect append redirection', () => {
    expect(hasRedirection('echo hello >> world')).toBe(true);
  });

  it('should detect heredoc', () => {
    expect(hasRedirection('cat <<EOF\nhello\nEOF')).toBe(true);
  });

  it('should detect herestring', () => {
    expect(hasRedirection('cat <<< "hello"')).toBe(true);
  });

  it('should return false for simple commands', () => {
    expect(hasRedirection('ls -la')).toBe(false);
  });

  it('should return false for pipes (pipes are not redirections in this context)', () => {
    // Note: pipes are often handled separately by splitCommands, but checking here confirms they don't trigger "redirection" flag if we don't want them to.
    // However, the current implementation checks for 'redirected_statement' nodes.
    // A pipe is a 'pipeline' node.
    expect(hasRedirection('echo hello | cat')).toBe(false);
  });

  it('should return false when redirection characters are inside quotes in bash', () => {
    mockPlatform.mockReturnValue('linux');
    expect(hasRedirection('echo "a > b"')).toBe(false);
  });
});

describe('hasUnresolvedShellExpansion', () => {
  // Test titles use template literals because `it.each` title formatting
  // treats `$1` in a command as a placeholder.
  for (const command of [
    'find . {-exec,sh,marker.sh,\\;}',
    'echo {1..3}',
    'echo a{b,c}d',
    'echo $HOME',
    'echo ${HOME}',
    'ls ${d:-/etc}',
    'ls "$HOME"',
    'echo $1',
    'echo $@',
    "echo $'x'",
    'echo $"x"',
    'echo $((1+2))',
    'echo $(pwd)',
    'echo `pwd`',
    'cat <(ls)',
    'ls *.md',
    'ls ?.md',
    'ls [ab].md',
    'find . -exe[c]',
    'ls && echo {a,b}',
    'find . -maxdepth 0 -ex\\\nec',
    'find . -maxdepth 0 -ex\\\r\nec',
    'find . -maxdepth 0 "-ex\\\nec"',
    'find . -name a#',
    "echo 'a'#b",
  ]) {
    it(`returns true when arguments change after shell expansion: ${command}`, () => {
      expect(hasUnresolvedShellExpansion(command)).toBe(true);
    });
  }

  for (const command of [
    'ls -la',
    "echo '{a,b}'",
    'echo "{a,b}"',
    "grep -E 'a{1,3}' f.txt",
    "cat 'file{1,2}.txt'",
    'echo {}',
    'echo {id}',
    "awk '{print $1}' f.txt",
    "echo '$HOME'",
    "ls '*.md'",
    'ls "*.md"',
    'ls \\*.md',
    'cat ~/notes.txt',
    "find . -name '*.md'",
    'ls \\\n  -la',
    'ls -la \\\n  src',
    "echo 'a\\\nb'",
    'echo "a\\\\\nb"',
    'ls -la # list files',
    'echo \'a#b\' "c#d"',
  ]) {
    it(`returns false when arguments are literal: ${command}`, () => {
      expect(hasUnresolvedShellExpansion(command)).toBe(false);
    });
  }

  it('returns true when the command has a syntax error', () => {
    expect(hasUnresolvedShellExpansion('echo "unterminated')).toBe(true);
  });

  it('returns true when parsing times out', () => {
    const nowSpy = vi.spyOn(performance, 'now');
    nowSpy.mockReturnValueOnce(0).mockReturnValue(2000);
    try {
      const complexCommand =
        'ls -la && ' + Array(100).fill('echo "hello"').join(' && ');
      expect(hasUnresolvedShellExpansion(complexCommand)).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('returns true when the bash parser is unavailable', async () => {
    vi.resetModules();
    vi.doMock('./fileUtils.js', () => ({
      loadWasmBinary: vi.fn().mockRejectedValue(new Error('Wasm load failed')),
    }));
    try {
      const shellUtils = await import('./shell-utils.js');
      await shellUtils.initializeShellParsers();
      expect(shellUtils.hasUnresolvedShellExpansion('ls -la')).toBe(true);
    } finally {
      vi.doUnmock('./fileUtils.js');
    }
  });

  describe('when the shell is PowerShell', () => {
    beforeEach(() => {
      mockPlatform.mockReturnValue('win32');
      vi.stubEnv('ComSpec', 'powershell.exe');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each(['echo $HOME', 'ls *.md', 'find . {-exec,sh,marker.sh,\\;}'])(
      'returns false for any command: %s',
      (command) => {
        expect(hasUnresolvedShellExpansion(command)).toBe(false);
      },
    );
  });
});

describeWindowsOnly('PowerShell integration', () => {
  const originalComSpec = process.env['ComSpec'];

  beforeEach(() => {
    mockPlatform.mockReturnValue('win32');
    const systemRoot = process.env['SystemRoot'] || 'C:\\\\Windows';
    process.env['ComSpec'] =
      `${systemRoot}\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe`;
  });

  afterEach(() => {
    if (originalComSpec === undefined) {
      delete process.env['ComSpec'];
    } else {
      process.env['ComSpec'] = originalComSpec;
    }
  });

  it('should return command roots using PowerShell AST output', () => {
    mockPowerShellResult(
      [
        { name: 'Get-ChildItem', text: 'Get-ChildItem' },
        { name: 'Select-Object', text: 'Select-Object Name' },
      ],
      false,
    );

    const roots = getCommandRoots('Get-ChildItem | Select-Object Name');
    expect(roots.length).toBeGreaterThan(0);
    expect(roots).toContain('Get-ChildItem');
  });
});

describe('splitCommands', () => {
  it('should split chained commands', () => {
    expect(splitCommands('ls -l && git status')).toEqual([
      'ls -l',
      'git status',
    ]);
  });

  it('should filter out redirection tokens but keep command parts', () => {
    // Standard redirection
    expect(splitCommands('echo "hello" > file.txt')).toEqual(['echo "hello"']);
    expect(splitCommands('printf "test" >> log.txt')).toEqual([
      'printf "test"',
    ]);
    expect(splitCommands('cat < input.txt')).toEqual(['cat']);

    // Heredoc/Herestring
    expect(splitCommands('cat << EOF\nhello\nEOF')).toEqual(['cat']);
    // Note: The Tree-sitter bash parser includes the herestring in the main
    // command node's text, unlike standard redirections which are siblings.
    expect(splitCommands('grep "foo" <<< "foobar"')).toEqual([
      'grep "foo" <<< "foobar"',
    ]);
  });

  it('should extract nested commands from process substitution while filtering the redirection operator', () => {
    // This is the key security test: we want cat to be checked, but not the > >(...) wrapper part
    const parts = splitCommands('echo "foo" > >(cat)');
    expect(parts).toContain('echo "foo"');
    expect(parts).toContain('cat');
    expect(parts.some((p) => p.includes('>'))).toBe(false);
  });
});

describe('stripShellWrapper', () => {
  it('should strip sh -c with quotes', () => {
    expect(stripShellWrapper('sh -c "ls -l"')).toEqual('ls -l');
  });

  it('should strip bash -c with extra whitespace', () => {
    expect(stripShellWrapper('  bash  -c  "ls -l"  ')).toEqual('ls -l');
  });

  it('should strip zsh -c without quotes', () => {
    expect(stripShellWrapper('zsh -c ls -l')).toEqual('ls -l');
  });

  it('should strip login shell -lc and -l -c wrappers for sh, bash, and zsh', () => {
    expect(stripShellWrapper('bash -lc "git diff"')).toEqual('git diff');
    expect(stripShellWrapper("zsh -lc 'ls -la'")).toEqual('ls -la');
    expect(stripShellWrapper('sh -lc "echo hi"')).toEqual('echo hi');
    expect(stripShellWrapper('bash -cl "git status"')).toEqual('git status');
    expect(stripShellWrapper('bash -l -c "git diff"')).toEqual('git diff');
    expect(stripShellWrapper('bash --login -c "git diff"')).toEqual('git diff');
  });

  it('should NOT strip case-mismatched POSIX flags such as -C, -lC, or -Cl', () => {
    expect(stripShellWrapper('bash -C "ls"')).toEqual('bash -C "ls"');
    expect(stripShellWrapper('bash -lC ls')).toEqual('bash -lC ls');
    expect(stripShellWrapper('bash -Cl ls')).toEqual('bash -Cl ls');
    expect(stripShellWrapper('sh -LC "ls"')).toEqual('sh -LC "ls"');
  });

  it('should strip cmd.exe /c', () => {
    expect(stripShellWrapper('cmd.exe /c "dir"')).toEqual('dir');
  });

  it('should strip powershell.exe -Command with optional -NoProfile', () => {
    expect(
      stripShellWrapper('powershell.exe -NoProfile -Command "Get-ChildItem"'),
    ).toEqual('Get-ChildItem');
    expect(
      stripShellWrapper('powershell.exe -Command "Get-ChildItem"'),
    ).toEqual('Get-ChildItem');
  });

  it('should strip pwsh -Command wrapper', () => {
    expect(
      stripShellWrapper('pwsh -NoProfile -Command "Get-ChildItem"'),
    ).toEqual('Get-ChildItem');
  });

  it('should strip PowerShell wrappers with -NonInteractive, -NoLogo, and Windows paths', () => {
    expect(
      stripShellWrapper(
        'powershell.exe -NoProfile -NonInteractive -Command "git log -n 10 --oneline"',
      ),
    ).toEqual('git log -n 10 --oneline');
    expect(
      stripShellWrapper(
        'pwsh.exe -NonInteractive -NoProfile -NoLogo -c "Get-ChildItem"',
      ),
    ).toEqual('Get-ChildItem');
    expect(
      stripShellWrapper(
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -NonInteractive -Command "git diff main...HEAD --stat"',
      ),
    ).toEqual('git diff main...HEAD --stat');
    expect(
      stripShellWrapper(
        '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -NonInteractive -Command "Get-Location"',
      ),
    ).toEqual('Get-Location');
  });

  it('should unescape C-argv escaped quotes inside outer PowerShell -Command "..." without corrupting compound commands', () => {
    expect(
      stripShellWrapper('powershell -Command "node -e \\"console.log(1)\\""'),
    ).toEqual('node -e "console.log(1)"');
    expect(
      stripShellWrapper(
        'powershell.exe -NoProfile -NonInteractive -Command "node -e \\"console.log(\\\\\\"hello (world)\\\\\\")\\""',
      ),
    ).toEqual('node -e "console.log(\\"hello (world)\\")"');
    expect(stripShellWrapper('powershell -Command "echo a"; whoami')).toEqual(
      '"echo a"; whoami',
    );
    expect(stripShellWrapper('powershell -Command "echo a"; echo "b"')).toEqual(
      'powershell -Command "echo a"; echo "b"',
    );
    expect(
      stripShellWrapper('cmd.exe /c "echo a" & whoami & echo "b"'),
    ).toEqual('cmd.exe /c "echo a" & whoami & echo "b"');
    expect(
      stripShellWrapper(
        'cmd.exe /c "powershell.exe -NoProfile -NonInteractive -Command \\"echo $(whoami)\\""',
      ),
    ).toEqual('echo $(whoami)');
    expect(stripShellWrapper('powershell -Command "echo `$(whoami)"')).toEqual(
      'echo $(whoami)',
    );
    // Refuse to unwrap when unwrapping would hide outer-shell substitution inside single quotes or escaped backticks
    expect(
      stripShellWrapper('powershell -Command "echo \'$(whoami)\'"'),
    ).toEqual('powershell -Command "echo \'$(whoami)\'"');
    expect(
      stripShellWrapper('powershell -Command "echo \'``$(whoami)\'"'),
    ).toEqual('powershell -Command "echo \'``$(whoami)\'"');
    expect(stripShellWrapper('powershell -Command "echo ``$(whoami)"')).toEqual(
      'echo `$(whoami)',
    );
    expect(stripShellWrapper('bash -c "echo \'$(whoami)\'"')).toEqual(
      'bash -c "echo \'$(whoami)\'"',
    );
    expect(stripShellWrapper('bash -c "echo \\\\$(whoami)"')).toEqual(
      'bash -c "echo \\\\$(whoami)"',
    );
    // Even backslashes before quote in cmd.exe /c close the quote rather than escaping it
    expect(
      stripShellWrapper('cmd.exe /c "echo \\\\"& whoami & echo \\""'),
    ).toEqual('cmd.exe /c "echo \\\\"& whoami & echo \\""');
    // Even backslashes before doubled quotes ("") or closing quote in cmd.exe /c and PowerShell are halved
    expect(stripShellWrapper('cmd.exe /c "echo foo\\\\""bar"')).toEqual(
      'echo foo\\"bar',
    );
    expect(stripShellWrapper('cmd.exe /c "echo C:\\\\"')).toEqual('echo C:\\');
    expect(stripShellWrapper('powershell -Command "echo C:\\\\"')).toEqual(
      'echo C:\\',
    );
  });

  it('should not strip anything if no wrapper is present', () => {
    expect(stripShellWrapper('ls -l')).toEqual('ls -l');
  });

  it('should handle multi-line escaped double quotes correctly', () => {
    const multiLine = 'bash -c "hg commit -m \\"title\n\nbody\\""';
    const expected = 'hg commit -m "title\n\nbody"';
    expect(stripShellWrapper(multiLine)).toEqual(expected);
  });
});

describe('escapeShellArg', () => {
  describe('POSIX (bash)', () => {
    it('should use shell-quote for escaping', () => {
      mockQuote.mockReturnValueOnce("'escaped value'");
      const result = escapeShellArg('raw value', 'bash');
      expect(mockQuote).toHaveBeenCalledWith(['raw value']);
      expect(result).toBe("'escaped value'");
    });

    it('should handle empty strings', () => {
      const result = escapeShellArg('', 'bash');
      expect(result).toBe('');
      expect(mockQuote).not.toHaveBeenCalled();
    });
  });

  describe('Windows', () => {
    describe('when shell is cmd.exe', () => {
      it('should wrap simple arguments in double quotes', () => {
        const result = escapeShellArg('search term', 'cmd');
        expect(result).toBe('"search term"');
      });

      it('should escape internal double quotes by doubling them', () => {
        const result = escapeShellArg('hello "world"', 'cmd');
        expect(result).toBe('"hello ""world"""');
      });

      it('should handle empty strings', () => {
        const result = escapeShellArg('', 'cmd');
        expect(result).toBe('');
      });
    });

    describe('when shell is PowerShell', () => {
      it('should return simple alphanumeric arguments without quotes', () => {
        const result = escapeShellArg('my-argument-123.txt', 'powershell');
        expect(result).toBe('my-argument-123.txt');
      });

      it('should wrap arguments with spaces in single quotes', () => {
        const result = escapeShellArg('search term', 'powershell');
        expect(result).toBe("'search term'");
      });

      it('should escape internal single quotes by doubling them', () => {
        const result = escapeShellArg("It's a test", 'powershell');
        expect(result).toBe("'It''s a test'");
      });

      it('should handle double quotes without escaping them', () => {
        const result = escapeShellArg('He said "Hello"', 'powershell');
        expect(result).toBe('\'He said "Hello"\'');
      });

      it('should handle empty strings', () => {
        const result = escapeShellArg('', 'powershell');
        expect(result).toBe('');
      });
    });
  });
});

describe('getShellConfiguration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should return bash configuration on Linux', () => {
    mockPlatform.mockReturnValue('linux');
    const config = getShellConfiguration();
    expect(config.executable).toBe('bash');
    expect(config.argsPrefix).toEqual(['-c']);
    expect(config.shell).toBe('bash');
  });

  it('should return bash configuration on macOS (darwin)', () => {
    mockPlatform.mockReturnValue('darwin');
    const config = getShellConfiguration();
    expect(config.executable).toBe('bash');
    expect(config.argsPrefix).toEqual(['-c']);
    expect(config.shell).toBe('bash');
  });

  describe('on Windows', () => {
    beforeEach(() => {
      mockPlatform.mockReturnValue('win32');
      vi.stubEnv('ComSpec', '');
      mockAccessSync.mockImplementation(() => {
        throw new Error('ENOENT');
      });
    });

    it('should return PowerShell configuration by default', () => {
      const config = getShellConfiguration();
      expect(config.executable).toBe('powershell.exe');
      expect(config.argsPrefix).toEqual([
        '-NoProfile',
        '-NonInteractive',
        '-Command',
      ]);
      expect(config.shell).toBe('powershell');
    });

    it.skipIf(!isWindowsRuntime)(
      'should prefer pwsh.exe over powershell.exe when pwsh is available in PATH',
      () => {
        const pwshDir = path.resolve('C:\\Program Files\\PowerShell\\7');
        const pwshPath = path.join(pwshDir, 'pwsh.exe');
        vi.stubEnv('PATH', pwshDir);
        mockAccessSync.mockImplementation((p: string) => {
          if (p === pwshPath) return;
          throw new Error('ENOENT');
        });
        const config = getShellConfiguration();
        expect(config.executable).toBe(pwshPath);
        expect(config.argsPrefix).toEqual([
          '-NoProfile',
          '-NonInteractive',
          '-Command',
        ]);
        expect(config.shell).toBe('powershell');
      },
    );

    it('should ignore ComSpec when pointing to cmd.exe', () => {
      vi.stubEnv('ComSpec', 'C:\\WINDOWS\\system32\\cmd.exe');
      const config = getShellConfiguration();
      expect(config.executable).toBe('powershell.exe');
      expect(config.argsPrefix).toEqual([
        '-NoProfile',
        '-NonInteractive',
        '-Command',
      ]);
      expect(config.shell).toBe('powershell');
    });

    it('should return PowerShell configuration if ComSpec points to powershell.exe', () => {
      const psPath =
        'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
      vi.stubEnv('ComSpec', psPath);
      const config = getShellConfiguration();
      expect(config.executable).toBe(psPath);
      expect(config.argsPrefix).toEqual([
        '-NoProfile',
        '-NonInteractive',
        '-Command',
      ]);
      expect(config.shell).toBe('powershell');
    });

    it('should return PowerShell configuration if ComSpec points to pwsh.exe', () => {
      const pwshPath = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
      vi.stubEnv('ComSpec', pwshPath);
      const config = getShellConfiguration();
      expect(config.executable).toBe(pwshPath);
      expect(config.argsPrefix).toEqual([
        '-NoProfile',
        '-NonInteractive',
        '-Command',
      ]);
      expect(config.shell).toBe('powershell');
    });

    it('should be case-insensitive when checking ComSpec', () => {
      vi.stubEnv('ComSpec', 'C:\\Path\\To\\POWERSHELL.EXE');
      const config = getShellConfiguration();
      expect(config.executable).toBe('C:\\Path\\To\\POWERSHELL.EXE');
      expect(config.argsPrefix).toEqual([
        '-NoProfile',
        '-NonInteractive',
        '-Command',
      ]);
      expect(config.shell).toBe('powershell');
    });
  });
});

describe('hasRedirection (PowerShell via mock)', () => {
  beforeEach(() => {
    mockPlatform.mockReturnValue('win32');
    process.env['ComSpec'] = 'powershell.exe';
  });

  it('should return true when PowerShell parser detects redirection', () => {
    mockPowerShellResult([{ name: 'echo', text: 'echo hello' }], true);
    expect(hasRedirection('echo hello > file.txt')).toBe(true);
  });

  it('should return false when PowerShell parser does not detect redirection', () => {
    mockPowerShellResult([{ name: 'echo', text: 'echo hello' }], false);
    expect(hasRedirection('echo hello')).toBe(false);
  });

  it('should return false when quoted redirection chars are used but not actual redirection', () => {
    mockPowerShellResult(
      [{ name: 'echo', text: 'echo "-> arrow"' }],
      false, // Parser says NO redirection
    );
    expect(hasRedirection('echo "-> arrow"')).toBe(false);
  });

  it('should fallback to regex if parsing fails (simulating safety)', () => {
    mockSpawnSync.mockReturnValue({
      stdout: Buffer.from('invalid json'),
      status: 0,
    });
    // Fallback regex sees '>' in arrow
    expect(hasRedirection('echo "-> arrow"')).toBe(true);
  });
});

describe('resolveExecutable', () => {
  beforeEach(() => {
    mockAccessSync.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should return the absolute path if it exists and is executable', () => {
    const absPath = path.resolve('/usr/bin/git');
    mockAccessSync.mockImplementation(() => undefined);
    expect(resolveExecutable(absPath)).toBe(absPath);
    expect(mockAccessSync).toHaveBeenCalledWith(absPath, 1);
  });

  it('should return undefined for absolute path if it does not exist', () => {
    const absPath = path.resolve('/usr/bin/nonexistent');
    mockAccessSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(resolveExecutable(absPath)).toBeUndefined();
  });

  it('should resolve executable in PATH', () => {
    const binDir = path.resolve('/bin');
    const usrBinDir = path.resolve('/usr/bin');
    vi.stubEnv('PATH', `${binDir}${path.delimiter}${usrBinDir}`);
    mockPlatform.mockReturnValue('linux');

    const targetPath = path.join(usrBinDir, 'ls');
    mockAccessSync.mockImplementation((p: string) => {
      if (p === targetPath) return undefined;
      throw new Error('ENOENT');
    });

    expect(resolveExecutable('ls')).toBe(targetPath);
  });

  it('should try extensions on Windows', () => {
    const sys32 = path.resolve('C:\\Windows\\System32');
    vi.stubEnv('PATH', sys32);
    mockPlatform.mockReturnValue('win32');
    mockAccessSync.mockImplementation((p: string) => {
      if (p.includes('cmd.exe')) return undefined;
      throw new Error('ENOENT');
    });

    expect(resolveExecutable('cmd')).toContain('cmd.exe');
  });

  it('should return undefined if not found in PATH', () => {
    vi.stubEnv('PATH', path.resolve('/bin'));
    mockPlatform.mockReturnValue('linux');
    mockAccessSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });

    expect(resolveExecutable('unknown')).toBeUndefined();
  });

  it('should return undefined if PATH is unset', () => {
    vi.stubEnv('PATH', '');
    mockPlatform.mockReturnValue('linux');

    expect(resolveExecutable('anything')).toBeUndefined();
  });
});

describe('detectCommandSubstitution (PowerShell)', () => {
  beforeEach(() => {
    mockPlatform.mockReturnValue('win32');
    vi.stubEnv('ComSpec', 'powershell.exe');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should allow PowerShell instance and static method calls', () => {
    expect(detectCommandSubstitution('$str.Trim()')).toBe(false);
    expect(
      detectCommandSubstitution("[System.IO.Path]::GetFullPath('foo')"),
    ).toBe(false);
    expect(
      detectCommandSubstitution(
        "Get-ChildItem | Where-Object { $_.Name.EndsWith('.ts') }",
      ),
    ).toBe(false);
    expect(detectCommandSubstitution('$arr[0].ToString()')).toBe(false);
  });

  it('should allow PowerShell conditionals, compound boolean parens, and param blocks', () => {
    expect(
      detectCommandSubstitution(
        'if (($a -eq 1) -and ($b -eq 2)) { Write-Host ok }',
      ),
    ).toBe(false);
    expect(detectCommandSubstitution('if (-not ($x)) { Write-Host ok }')).toBe(
      false,
    );
    expect(detectCommandSubstitution('while (($i -lt 10)) { $i++ }')).toBe(
      false,
    );
    expect(
      detectCommandSubstitution('for ($i = 0; $i -lt 10; $i++) { $i }'),
    ).toBe(false);
    expect(
      detectCommandSubstitution('& { param($x, [string]$y) Write-Host $x }'),
    ).toBe(false);
    expect(
      detectCommandSubstitution(
        'function Test-Helper($x, [int]$y) { $x + $y }',
      ),
    ).toBe(false);
  });

  it('should allow Windows paths with parens, braced variables, comments, and here-strings without substitution', () => {
    expect(
      detectCommandSubstitution('dir "C:\\Program Files (x86)\\Git"'),
    ).toBe(false);
    expect(
      detectCommandSubstitution("dir 'C:\\Program Files (x86)\\Git'"),
    ).toBe(false);
    expect(detectCommandSubstitution('echo ${env:ProgramFiles(x86)}')).toBe(
      false,
    );
    expect(detectCommandSubstitution("git status # don't fail (check)")).toBe(
      false,
    );
    expect(
      detectCommandSubstitution('git status <# block (comment) $(safe) #>'),
    ).toBe(false);
    expect(detectCommandSubstitution('echo "hello ""(world)"""')).toBe(false);
    expect(detectCommandSubstitution("echo 'hello ''$(safe)'''")).toBe(false);
    expect(detectCommandSubstitution("@'\n$(not_expanded)\n(safe)\n'@")).toBe(
      false,
    );
    expect(detectCommandSubstitution('@"\nplain (parens) text\n"@')).toBe(
      false,
    );
    expect(detectCommandSubstitution('$sum = ($a + $b) * 2')).toBe(false);
  });

  it('should detect genuine PowerShell command substitutions and security edge cases', () => {
    expect(detectCommandSubstitution('echo $(whoami)')).toBe(true);
    expect(detectCommandSubstitution('echo "$(whoami)"')).toBe(true);
    expect(detectCommandSubstitution('@"\n$(whoami)\n"@')).toBe(true);
    expect(detectCommandSubstitution('echo @(whoami)')).toBe(true);
    expect(detectCommandSubstitution('echo (whoami)')).toBe(true);
    expect(detectCommandSubstitution('cmd.exe(whoami)')).toBe(true);
    expect(detectCommandSubstitution("$str.Replace((whoami), 'a')")).toBe(true);
    expect(detectCommandSubstitution('echo ($a | Invoke-Expression)')).toBe(
      true,
    );
    // In PowerShell, backslash does not escape quotes, so \" closes the string!
    expect(detectCommandSubstitution('echo "foo\\" @(whoami)"')).toBe(true);
    expect(detectCommandSubstitution('echo "foo\\" (whoami)"')).toBe(true);
    expect(detectCommandSubstitution('echo "\\$(whoami)"')).toBe(true);
    expect(detectCommandSubstitution("# don't\necho $(whoami)")).toBe(true);
    // Security hardening: assignments in parens, scriptblock .Invoke(), mid-token here-strings/comments, CR newlines, Unicode quotes
    expect(detectCommandSubstitution('echo ($x = whoami)')).toBe(true);
    expect(detectCommandSubstitution('if ($x = (whoami)) { }')).toBe(true);
    expect(detectCommandSubstitution('echo ((whoami))')).toBe(true);
    expect(detectCommandSubstitution('{ whoami }.Invoke()')).toBe(true);
    expect(detectCommandSubstitution('echo foo@"\n$(whoami)\n"@')).toBe(true);
    expect(detectCommandSubstitution("echo foo@'\n'$(whoami)\n'@")).toBe(true);
    expect(detectCommandSubstitution('echo foo<# $(whoami) #>')).toBe(true);
    expect(detectCommandSubstitution("@'\n'@; $(whoami)")).toBe(true);
    expect(detectCommandSubstitution("@'\n\r'@; $(whoami)")).toBe(true);
    expect(detectCommandSubstitution("echo 'hello\u2019 $(whoami) '")).toBe(
      true,
    );
    expect(detectCommandSubstitution('echo \u201c$(whoami)\u201d')).toBe(true);
    // Parameter defaults, assignments in conditions, pipelines in conditions, and comment-spoofed parens executing commands
    expect(detectCommandSubstitution('if ($a | (whoami)) { }')).toBe(true);
    expect(
      detectCommandSubstitution('for ($i = (whoami); $i -lt 1; $i++) { }'),
    ).toBe(true);
    expect(detectCommandSubstitution('& { param($x = (whoami)) }')).toBe(true);
    expect(detectCommandSubstitution('echo ($a <# ) #> ; whoami)')).toBe(true);
    expect(detectCommandSubstitution('if foo (whoami) { }')).toBe(true);
    expect(
      detectCommandSubstitution(
        stripShellWrapper('powershell -Command "echo \'$(whoami)\'"'),
      ),
    ).toBe(true);
    expect(
      detectCommandSubstitution(
        stripShellWrapper('powershell -Command "echo `$(whoami)"'),
      ),
    ).toBe(true);
    expect(
      detectCommandSubstitution(
        stripShellWrapper('powershell -Command "echo ``$(whoami)"'),
      ),
    ).toBe(true);
  });

  it('should run in linear time without ReDoS on large adversarial inputs', () => {
    const start = performance.now();
    expect(
      detectCommandSubstitution('('.repeat(25_000) + '$a' + ')'.repeat(25_000)),
    ).toBe(false);
    expect(
      detectCommandSubstitution(
        '($a + '.repeat(10_000) + '$b' + ')'.repeat(10_000),
      ),
    ).toBe(false);
    expect(detectCommandSubstitution(';if a'.repeat(10_000) + '(')).toBe(true);
    expect(detectCommandSubstitution('$a.b'.repeat(10_000) + '()')).toBe(false);
    expect(
      stripShellWrapper(
        'powershell.exe ' + '-NoProfile '.repeat(5_000) + 'git status',
      ),
    ).toContain('git status');
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('isInteractiveGeminiCommand', () => {
  it('should detect bare interactive gemini and gemini config commands', () => {
    expect(isInteractiveGeminiCommand('gemini')).toBe(true);
    expect(
      isInteractiveGeminiCommand(
        'gemini config set default-model gemini-2.5 -y',
      ),
    ).toBe(true);
    expect(isInteractiveGeminiCommand('gemini -m gemini-2.5-pro')).toBe(true);
    expect(isInteractiveGeminiCommand('gemini -i "hello"')).toBe(true);
    expect(isInteractiveGeminiCommand('echo hi && gemini config list')).toBe(
      true,
    );
    expect(isInteractiveGeminiCommand('bash -c "gemini"')).toBe(true);
    expect(isInteractiveGeminiCommand('sudo -u root gemini')).toBe(true);
    expect(isInteractiveGeminiCommand('sudo -E gemini')).toBe(true);
    expect(isInteractiveGeminiCommand('env -i FOO=1 gemini')).toBe(true);
    expect(isInteractiveGeminiCommand('env -u HOME gemini')).toBe(true);
    expect(isInteractiveGeminiCommand('command -p gemini')).toBe(true);
    expect(isInteractiveGeminiCommand('exec -a custom gemini')).toBe(true);
    expect(isInteractiveGeminiCommand('\\gemini')).toBe(true);
    expect(isInteractiveGeminiCommand('/path/with\\ space/gemini')).toBe(true);
    expect(isInteractiveGeminiCommand('C:\\Users\\dev\\gemini.cmd')).toBe(true);
    expect(isInteractiveGeminiCommand('node_modules\\.bin\\gemini')).toBe(true);
  });

  it('should allow non-interactive flags and subcommands', () => {
    expect(isInteractiveGeminiCommand('gemini --version')).toBe(false);
    expect(isInteractiveGeminiCommand('gemini -v')).toBe(false);
    expect(isInteractiveGeminiCommand('gemini --help')).toBe(false);
    expect(isInteractiveGeminiCommand('gemini -h')).toBe(false);
    expect(isInteractiveGeminiCommand('gemini -p "summarize file"')).toBe(
      false,
    );
    expect(isInteractiveGeminiCommand('gemini --prompt="summarize file"')).toBe(
      false,
    );
    expect(isInteractiveGeminiCommand('gemini --list-models')).toBe(false);
    expect(isInteractiveGeminiCommand('gemini skills list')).toBe(false);
    expect(isInteractiveGeminiCommand('gemini models list')).toBe(false);
    expect(isInteractiveGeminiCommand('gemini mcp list')).toBe(false);
    expect(isInteractiveGeminiCommand('command -v gemini')).toBe(false);
    expect(isInteractiveGeminiCommand('command -V gemini')).toBe(false);
    expect(isInteractiveGeminiCommand('gemini\\ config')).toBe(false);
    expect(isInteractiveGeminiCommand('git status')).toBe(false);
  });
});

describe('detectCommandSubstitution & extractWrappedShellCommands (wrapper bypass hardening)', () => {
  beforeEach(() => {
    mockPlatform.mockReturnValue('linux');
  });

  it('should detect command substitution behind prefix utilities and chained wrappers', () => {
    const wrappedPayloads = [
      "env sh -c '$(whoami > ./bypass-proof)'",
      "/usr/bin/env sh -c '$(whoami)'",
      "env -i FOO=bar sh -c '$(whoami)'",
      "env - sh -c '$(whoami)'",
      "env -u HOME -C /tmp /bin/sh -c '$(whoami)'",
      'env -S "sh -c \'\\$(whoami)\'"',
      "env -S 'sh -c' '$(whoami)'",
      "nice sh -c '$(whoami)'",
      "nice -n 10 sh -c '$(whoami)'",
      "nice -10 sh -c '$(whoami)'",
      "timeout 10 sh -c '$(whoami)'",
      "timeout -s KILL 5s sh -c '$(whoami)'",
      "nohup sh -c '$(whoami)'",
      "setsid sh -c '$(whoami)'",
      "setsid -f sh -c '$(whoami)'",
      "sudo -u root sh -c '$(whoami)'",
      "command sh -c '$(whoami)'",
      "exec -a custom sh -c '$(whoami)'",
      "busybox sh -c '$(whoami)'",
      "FOO=1 env BAR=2 nice -n 5 timeout 10 nohup setsid /bin/sh -e -c '$(whoami)'",
      "env sh -c '`whoami`'",
      "env sh -c 'cat <(whoami)'",
      "env sh -c 'tee >(whoami)'",
      "eval '$(whoami)'",
    ];

    for (const cmd of wrappedPayloads) {
      expect(
        detectCommandSubstitution(cmd),
        `detectCommandSubstitution(${cmd})`,
      ).toBe(true);
      expect(
        detectCommandSubstitution(stripShellWrapper(cmd)),
        `detectCommandSubstitution(stripShellWrapper(${cmd}))`,
      ).toBe(true);
    }
  });

  it('should detect command substitution behind POSIX shell flags, quoting tricks, and trailing characters', () => {
    const shapedPayloads = [
      "sh -e -c '$(whoami)'",
      "bash -lc '$(whoami)'",
      "bash -ce '$(whoami)'",
      "bash -c -e '$(whoami)'",
      "bash -o pipefail -c '$(whoami)'",
      "bash +xc '$(whoami)'",
      "bash -c -- '$(whoami)'",
      "bash -c -o pipefail '$(whoami)'",
      "sh -c >/tmp/x '$(whoami)'",
      "sh -c 2>/dev/null '$(whoami)'",
      'sh -c >"/tmp/a b" \'$(whoami)\'',
      "env >/tmp/x sh -c '$(whoami)' | cat",
      "sh -c echo\\ '$(whoami)'",
      "sh -c a'$(whoami)'",
      "'sh' -c '$(whoami)'",
      "\\sh -c '$(whoami)'",
      "bash -c $'$(whoami)'",
      "bash -c $'\\x24(whoami)'",
      'env sh -c "echo \\$(whoami)"',
      "sh -c '$(whoami)' &",
      "sh -c '$(whoami)' ;",
      "sh -c '$(whoami)' >/tmp/x",
      "sh -c '$(whoami)' # comment",
      "sh -c '$(whoami)' ''",
      "sh -c '$(whoami)' _ 'arg1'",
      "sh -c '$(whoami)' && true",
      "echo hi && env sh -c '$(whoami)'",
      "env sh -c '$(whoami)' | cat",
      "(env sh -c '$(whoami)')",
      ">/tmp/x sh -c '$(whoami)'",
      "sh >/tmp/x -c '$(whoami)'",
      "env sh -c 'bash -c '\\''$(whoami)'\\'''",
    ];

    for (const cmd of shapedPayloads) {
      expect(
        detectCommandSubstitution(cmd),
        `detectCommandSubstitution(${cmd})`,
      ).toBe(true);
      expect(
        detectCommandSubstitution(stripShellWrapper(cmd)),
        `detectCommandSubstitution(stripShellWrapper(${cmd}))`,
      ).toBe(true);
    }

    // stripShellWrapper should preserve trailing operators/redirections rather
    // than stripping `sh -c` and leaving a broken quoted string.
    expect(stripShellWrapper("sh -c 'echo ok' &")).toBe("sh -c 'echo ok' &");
    expect(stripShellWrapper("sh -c 'echo ok' >/tmp/x")).toBe(
      "sh -c 'echo ok' >/tmp/x",
    );
    expect(stripShellWrapper("sh -c 'echo ok' # comment")).toBe(
      "sh -c 'echo ok' # comment",
    );
    // Unquoted argv-joined `sh -c` commands without hidden substitution (e.g.
    // from sandbox managers) should still strip cleanly.
    expect(stripShellWrapper('sh -c echo test > "/tmp/x"')).toBe(
      'echo test > "/tmp/x"',
    );
  });

  it('should detect command substitution behind Windows PowerShell and cmd.exe wrapper variants', () => {
    const winWrappedPayloads = [
      "pwsh -c '$(Get-Process)'",
      "powershell -c '$(Get-Process)'",
      "pwsh -com '$(Get-Process)'",
      "pwsh -ExecutionPolicy Bypass -Command '$(Get-Process)'",
      "pwsh -NoLogo -ep Bypass -c '@(Get-Process)'",
      "pwsh -c '$(Get-Process)' ;",
      "env pwsh -c '$(Get-Process)'",
      // UTF-16LE base64 of `$(whoami)`
      'pwsh -enc JAAoAHcAaABvAGEAbQBpACkA',
      "cmd.exe /k '$(whoami)'",
      'cmd.exe /k "$(whoami)"',
      "cmd.exe /q /c '$(whoami)'",
      "cmd.exe /r '$(whoami)'",
      'cmd.exe /k "echo ok & powershell -c \'@(whoami)\'"',
    ];

    for (const cmd of winWrappedPayloads) {
      expect(
        detectCommandSubstitution(cmd),
        `detectCommandSubstitution(${cmd})`,
      ).toBe(true);
      expect(
        detectCommandSubstitution(stripShellWrapper(cmd)),
        `detectCommandSubstitution(stripShellWrapper(${cmd}))`,
      ).toBe(true);
    }
  });

  it('should fail closed when nested shell wrappers exceed the max recursion depth', () => {
    const deepNested =
      'env sh -c "bash -c \\"sh -c \\\\\\"bash -c \\\\\\\\\\\\\\"sh -c \\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"bash -c \\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"echo safe\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"\\\\\\\\\\\\\\"\\\\\\"\\""';
    expect(detectCommandSubstitution(deepNested)).toBe(true);
  });

  it('should not falsely flag safe wrapped commands or literal single-quoted text', () => {
    const safeCommands = [
      "env sh -c 'echo hello'",
      "nice -n 10 bash -lc 'npm run build'",
      "timeout 30 sh -c 'pytest tests/'",
      "env FOO=bar echo 'literal $(text)'",
      'command -v sh',
      "sh script.sh '$(literal)'",
      "bash -c 'echo '\\''$(literal)'\\'''",
      'env sh -c "echo \\\\\\$(literal)"',
      "pwsh -ExecutionPolicy Bypass -c 'Write-Host ok'",
      'cmd.exe /c "dir C:\\Program Files (x86)\\Git"',
      "git commit -m 'fix $(foo)'",
      "sh -c 'echo ok' &",
      "sh -c 'echo ok' ''",
    ];

    for (const cmd of safeCommands) {
      expect(
        detectCommandSubstitution(cmd),
        `detectCommandSubstitution(${cmd})`,
      ).toBe(false);
      expect(
        detectCommandSubstitution(stripShellWrapper(cmd)),
        `detectCommandSubstitution(stripShellWrapper(${cmd}))`,
      ).toBe(false);
    }
  });

  it('should extract inner payloads via extractWrappedShellCommands', () => {
    expect(extractWrappedShellCommands("env sh -c 'echo $(whoami)'")).toEqual([
      { command: 'echo $(whoami)', shell: 'bash' },
    ]);
    expect(extractWrappedShellCommands("timeout 10 sh -e -c 'id' ''")).toEqual([
      { command: 'id', shell: 'bash' },
    ]);
    expect(extractWrappedShellCommands("pwsh -com '$(Get-Process)'")).toEqual([
      { command: '$(Get-Process)', shell: 'powershell' },
    ]);
    expect(extractWrappedShellCommands("cmd.exe /k 'dir'")).toEqual([
      { command: 'dir', shell: 'cmd' },
    ]);
  });

  it('should detect command substitution behind quoted env assignments, multi-o flags, escaped backslashes, locale quotes, prefix-flag clusters, xargs, env -S escapes, clobber redirects, and Windows/PowerShell edge cases', () => {
    const hardenedPayloads = [
      // Quoted env assignments & +=
      `FOO="bar" sh -c '$(whoami)'`,
      `FOO='' sh -c '$(whoami)'`,
      `env FOO="bar" sh -c '$(whoami)'`,
      `env "FOO=bar" sh -c '$(whoami)'`,
      `sudo FOO="bar" sh -c '$(whoami)'`,
      `FOO+=bar bash -c '$(whoami)'`,
      // Multiple / non-final -o/-O flags
      `bash -oc pipefail '$(whoami)'`,
      `bash -oo pipefail noglob -c '$(whoami)'`,
      // POSIX unquoted escaped literal backslash followed by shell metacharacters
      'sh -e -c true\\ a\\\\b\\;\\$\\(whoami\\)',
      // Bash locale-translated double quotes ($"...")
      `sh -$"c" '$(whoami)'`,
      `$"sh" -c '$(whoami)'`,
      // Prefix utility edge cases
      `env --default-signal sh -c '$(whoami)'`,
      `env --block-signal=PIPE sh -c '$(whoami)'`,
      `timeout -fs KILL 5 sh -c '$(whoami)'`,
      `sudo -Eu root sh -c '$(whoami)'`,
      `watch -xn 1 sh -c '$(whoami)'`,
      `echo x | xargs sh -c '$(whoami)'`,
      `echo x | xargs -0 -I {} sh -c '$(whoami)'`,
      'env -S "sh\\_-c\\_\'\\$(whoami)\'"',
      // Clobber redirection >|
      `sh -c >| /dev/null '$(whoami)'`,
      `sh -c >|/dev/null '$(whoami)'`,
      // Windows / PowerShell / .exe / fish edge cases
      `pwsh -c 'Write-Host' '$(Get-Process)'`,
      `pwsh -c '' '$(Get-Process)'`,
      `pwsh -c \u2018$(Get-Process)\u2019`,
      `powershell.exe /c '$(Get-Process)'`,
      `powershell.exe '$(Get-Process)'`,
      `powershell.exe -NoProfile '$(Get-Process)'`,
      'pwsh -enc "JAAoAHcA\n aABvAGEAbQBpACkA"',
      `pwsh -enc ${'A'.repeat(70_000)}`,
      `bash.exe -c '$(whoami)'`,
      `sh.exe -c '$(whoami)'`,
      `fish -c '$(whoami)'`,
      `fish -C '$(whoami)'`,
    ];

    for (const cmd of hardenedPayloads) {
      expect(
        detectCommandSubstitution(cmd),
        `detectCommandSubstitution(${cmd.slice(0, 80)})`,
      ).toBe(true);
      expect(
        detectCommandSubstitution(stripShellWrapper(cmd)),
        `detectCommandSubstitution(stripShellWrapper(${cmd.slice(0, 80)}))`,
      ).toBe(true);
    }

    // PowerShell -File and single .ps1 path should not be flagged as substitution.
    expect(detectCommandSubstitution('powershell.exe -File ./script.ps1')).toBe(
      false,
    );
    expect(detectCommandSubstitution('powershell.exe ./script.ps1')).toBe(
      false,
    );
  });

  describe('commandInvokesExecutable', () => {
    const gitTargets = new Set(['git']);

    it('fails closed when wrapper nesting exceeds max depth or payload is uninspectable', () => {
      const deepNested =
        'env sh -c "bash -c \\"sh -c \\\\\\"bash -c \\\\\\\\\\\\\\"sh -c \\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"bash -c \\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"echo safe\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"\\\\\\\\\\\\\\"\\\\\\"\\""';
      expect(commandInvokesExecutable(deepNested, gitTargets)).toBe(true);
      expect(
        commandInvokesExecutable(`pwsh -enc ${'A'.repeat(70_000)}`, gitTargets),
      ).toBe(true);
    });

    it('detects Windows relative/root backslash paths, .cmd/.bat, and PowerShell embedded blocks', () => {
      mockPlatform.mockReturnValue('win32');
      for (const cmd of [
        '.\\git.exe diff',
        '..\\Git\\bin\\git.exe diff',
        '\\Git\\bin\\git.exe diff',
        'bin\\git.exe diff',
        'git.cmd diff',
        'git.bat diff',
        'C:\\Git\\cmd\\git.cmd diff',
        'if ($true) { git diff }',
        'echo $(git diff)',
        'echo @(git diff)',
        'echo "hello $(git diff)"',
      ]) {
        expect(
          commandInvokesExecutable(cmd, gitTargets),
          `Expected true for: ${cmd}`,
        ).toBe(true);
      }

      for (const safeCmd of [
        "echo 'literal $(git diff)'",
        'echo "literal { git diff }"',
        'echo "${git}"',
        'echo git',
      ]) {
        expect(
          commandInvokesExecutable(safeCmd, gitTargets),
          `Expected false for: ${safeCmd}`,
        ).toBe(false);
      }
    });

    it('detects embedded PowerShell/cmd blocks even when invoked from a POSIX host', () => {
      mockPlatform.mockReturnValue('linux');
      expect(
        commandInvokesExecutable(
          "pwsh -c 'if ($true) { git diff }'",
          gitTargets,
        ),
      ).toBe(true);
      expect(
        commandInvokesExecutable("pwsh -c 'echo $(git diff)'", gitTargets),
      ).toBe(true);
      expect(
        commandInvokesExecutable("pwsh -c 'echo @(git diff)'", gitTargets),
      ).toBe(true);
      expect(
        commandInvokesExecutable('cmd /c ".\\git.exe diff"', gitTargets),
      ).toBe(true);
      expect(
        commandInvokesExecutable('cmd /c "git.cmd diff"', gitTargets),
      ).toBe(true);
      expect(
        commandInvokesExecutable(
          'pwsh -c "echo \'literal $(git diff)\'"',
          gitTargets,
        ),
      ).toBe(true);
      expect(
        commandInvokesExecutable(
          'pwsh -c "echo \'literal \\$(git diff)\'"',
          gitTargets,
        ),
      ).toBe(false);
      // Smart quotes are ordinary characters in bash (even on AST parse fallback)
      expect(
        commandInvokesExecutable(
          "bash -c 'echo don’t $(git diff) |'",
          gitTargets,
        ),
      ).toBe(true);
      expect(
        commandInvokesExecutable("bash -c 'echo ‘$(git diff)’ |'", gitTargets),
      ).toBe(true);
      // PowerShell lone smart apostrophe does not swallow $(...), smart double quotes expand, paired smart single quotes are literal
      expect(
        commandInvokesExecutable(
          "pwsh -c 'echo don’t $(git diff)'",
          gitTargets,
        ),
      ).toBe(true);
      expect(
        commandInvokesExecutable("pwsh -c 'echo “$(git diff)”'", gitTargets),
      ).toBe(true);
      expect(
        commandInvokesExecutable("pwsh -c 'echo ‘$(git diff)’'", gitTargets),
      ).toBe(false);
    });
  });
});

describe('detectCommandSubstitution with ANSI-C quoted strings', () => {
  beforeEach(() => {
    mockPlatform.mockReturnValue('linux');
  });

  const substitutionCases: Array<[string, string]> = [
    ['R1', "echo $'\\'' ${__unset_var:-`id -un`}"],
    ['R3', "echo $'\\'' \"${__unset_var:-`id -un`}\""],
    ['D1', "echo $'\\'' $(cat f.txt)"],
    ['D2', "echo $'\\'' <(cat f.txt)"],
    ['D3', "echo $'\\'' `cat f.txt`"],
    ['D4', "echo $'a' $'b\\'' $(cat f.txt)"],
    ['K1', "echo $'\\\\' $(id)"],
    ['K2', 'echo "$\'" $(id)'],
    ['K3', "echo \\$'x' $(id)"],
    ['C0s', 'echo $(id)'],
  ];

  const literalCases: Array<[string, string]> = [
    ['F1', "echo $'it\\'s' '$(cat f.txt)'"],
    ['F2', "printf $'a\\'b'"],
    ['F3', "echo $'`date`'"],
  ];

  it('detects a command substitution that follows an ANSI-C quoted string', () => {
    for (const [id, command] of substitutionCases) {
      expect(detectCommandSubstitution(command), `${id}: ${command}`).toBe(
        true,
      );
    }
  });

  it('treats text inside an ANSI-C quoted string as literal', () => {
    for (const [id, command] of literalCases) {
      expect(detectCommandSubstitution(command), `${id}: ${command}`).toBe(
        false,
      );
    }
  });
});

describe('hasParsedCommandSubstitution', () => {
  beforeAll(async () => {
    await initializeShellParsers();
  });

  beforeEach(() => {
    mockPlatform.mockReturnValue('linux');
  });

  const cases: Array<[string, boolean, string]> = [
    ['single-quoted heredoc', false, "cat <<'EOF'\n$(id)\nEOF"],
    ['unquoted heredoc', true, 'cat <<EOF\n$(id)\nEOF'],
    ['double-quoted substitution', true, 'echo "$(id)"'],
    ['single-quoted text', false, "echo '$(id)'"],
    ['ANSI-C quoted text', false, "echo $'$(id)'"],
    [
      'single-quoted literal after ANSI-C quote',
      false,
      "echo $'it\\'s' '$(cat f.txt)'",
    ],
    ['substitution after ANSI-C escaped quote', true, "echo $'\\'' $(id)"],
    [
      'substitution after apostrophe in unquoted heredoc',
      true,
      "cat <<EOF\n'\n$(cat f.txt)\nEOF",
    ],
    [
      'substitution after nested double quotes in expansion',
      true,
      'echo "${x:-"\'"}" $(cat f.txt)',
    ],
    ['arithmetic expansion', false, 'echo $((1+2))'],
    ['subshell', false, '(cd /tmp && ls)'],
    [
      'backtick in a parameter expansion after nested double quotes',
      true,
      'echo "${x:-"\'"}" ${__unset_var:-`id`}',
    ],
    [
      'backtick in a parameter expansion in an unquoted heredoc',
      true,
      "cat <<EOF\n'\n${__unset_var:-`id`}\nEOF",
    ],
    [
      'command substitution split by a line continuation in double quotes',
      true,
      'echo "$\\\n(id)"',
    ],
    [
      'prompt string transformation without substitution syntax',
      true,
      'x=\\$\\(id\\); echo ${x@P}',
    ],
    ['syntax error without substitution syntax', false, 'echo "unterminated'],
    [
      '`$`, a backslash, and a CRLF line ending before `(`',
      true,
      'echo $\\\r\n(id)',
    ],
    [
      'ANSI-C quoted text with a line continuation',
      false,
      "echo $'a\\\nb' '$(id)'",
    ],
  ];

  it.each(cases)('reports %s as %s', (_label, expected, command) => {
    expect(hasParsedCommandSubstitution(command)).toBe(expected);
  });
});

describe('detectCommandSubstitution with text the scanner does not model', () => {
  beforeEach(() => {
    mockPlatform.mockReturnValue('linux');
  });

  const substitutionCases: Array<[string, string]> = [
    [
      'a backtick in a parameter expansion after nested double quotes',
      'echo "${x:-"\'"}" ${__unset_var:-`id`}',
    ],
    [
      'a backtick in a parameter expansion after a comment with an apostrophe',
      "echo hi # '\necho ${__unset_var:-`id`}",
    ],
    [
      'a backtick in a parameter expansion in a heredoc with an apostrophe',
      "cat <<EOF\n'\n${__unset_var:-`id`}\nEOF",
    ],
    [
      'a command substitution after an ANSI-C quote split by a line continuation',
      "echo $\\\n'\\'' $(id)",
    ],
    ['a command substitution split by a line continuation', 'echo $\\\n(id)'],
    [
      'an input process substitution split by a line continuation',
      'echo <\\\n(id)',
    ],
    [
      'an output process substitution split by a line continuation',
      'echo >\\\n(id)',
    ],
    [
      'a command substitution split by a line continuation in double quotes',
      'echo "$\\\n(id)"',
    ],
    [
      'a command substitution split by a line continuation in a heredoc with an apostrophe',
      "cat <<EOF\n'\n$\\\n(id)\nEOF",
    ],
    ['a prompt string transformation', 'x=\'$(id)\'; echo "${x@P}"'],
    [
      'a split command substitution in a command wrapped by bash -c after &&',
      "true && bash -c 'echo $\\\n(id)'",
    ],
    [
      'a split command substitution in a command wrapped by env bash -c',
      "env bash -c 'echo $\\\n(id)'",
    ],
    ['`$`, a backslash, and a CRLF line ending before `(`', 'echo $\\\r\n(id)'],
    ['`<`, a backslash, and a CRLF line ending before `(`', 'echo <\\\r\n(id)'],
    ['`>`, a backslash, and a CRLF line ending before `(`', 'echo >\\\r\n(id)'],
    [
      'a command substitution after a backslash and a CRLF line ending',
      "echo $\\\r\n'a\\' $(id) #'",
    ],
  ];

  const literalCases: Array<[string, string]> = [
    ['single-quoted text', "echo '$(id)'"],
    [
      'an ANSI-C quoted string with a line continuation',
      "echo $'a\\\nb' '$(id)'",
    ],
    ['an escaped dollar sign and parenthesis', 'echo \\$\\(id\\)'],
    ['a syntax error without substitution syntax', 'echo "unterminated'],
  ];

  it.each(substitutionCases)('reports %s', (_label, command) => {
    expect(detectCommandSubstitution(command)).toBe(true);
  });

  it.each(literalCases)('does not report %s', (_label, command) => {
    expect(detectCommandSubstitution(command)).toBe(false);
  });

  it('reads a backslash before a CRLF line ending as a quoted carriage return when the Bash parser is unavailable', async () => {
    vi.resetModules();
    vi.doMock('./fileUtils.js', () => ({
      loadWasmBinary: vi.fn().mockRejectedValue(new Error('Wasm load failed')),
    }));
    try {
      const shellUtils = await import('./shell-utils.js');
      await shellUtils.initializeShellParsers();
      // Bash ends the command at the newline, so the next line starts outside
      // quotes: `'a\'` is single-quoted text, and `$(id)` runs.
      expect(
        shellUtils.detectCommandSubstitution("echo $\\\r\n'a\\' $(id) #'"),
      ).toBe(true);
    } finally {
      vi.doUnmock('./fileUtils.js');
    }
  });
});

describe('detectCommandSubstitutionAsync', () => {
  beforeEach(() => {
    mockPlatform.mockReturnValue('linux');
  });

  it('waits for the Bash parser before it checks the command', async () => {
    vi.doUnmock('./fileUtils.js');
    vi.resetModules();
    const shellUtils = await import('./shell-utils.js');

    // Only the parser reports this command: it has no substitution syntax.
    await expect(
      shellUtils.detectCommandSubstitutionAsync('x=\\$\\(id\\); echo ${x@P}'),
    ).resolves.toBe(true);
  });

  it('reports substitution syntax when the Bash parser is unavailable', async () => {
    vi.resetModules();
    vi.doMock('./fileUtils.js', () => ({
      loadWasmBinary: vi.fn().mockRejectedValue(new Error('Wasm load failed')),
    }));
    try {
      const shellUtils = await import('./shell-utils.js');
      await expect(
        shellUtils.detectCommandSubstitutionAsync(
          'echo "${x:-"\'"}" ${__unset_var:-`id`}',
        ),
      ).resolves.toBe(true);
      await expect(
        shellUtils.detectCommandSubstitutionAsync('echo hello'),
      ).resolves.toBe(false);
    } finally {
      vi.doUnmock('./fileUtils.js');
    }
  });

  it('does not load the Bash parser for PowerShell commands', async () => {
    mockPlatform.mockReturnValue('win32');
    vi.stubEnv('ComSpec', 'powershell.exe');
    const loadWasmBinary = vi
      .fn()
      .mockRejectedValue(new Error('Bash parser not expected'));
    vi.resetModules();
    vi.doMock('./fileUtils.js', () => ({ loadWasmBinary }));
    try {
      const shellUtils = await import('./shell-utils.js');
      await expect(
        shellUtils.detectCommandSubstitutionAsync('Write-Host $(whoami)'),
      ).resolves.toBe(true);
      await expect(
        shellUtils.detectCommandSubstitutionAsync('Write-Host ok'),
      ).resolves.toBe(false);
      expect(loadWasmBinary).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('./fileUtils.js');
      vi.unstubAllEnvs();
    }
  });
});
