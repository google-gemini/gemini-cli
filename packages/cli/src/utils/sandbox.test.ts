/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, exec, execFile, execSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isPodmanRootless, start_sandbox } from './sandbox.js';
import { IdeBridge, resolveIdeBridgeUpstream } from './ideBridge.js';
import {
  IDE_BRIDGE_HELPER_FILENAME,
  IDE_BRIDGE_SOCKET_PATH,
} from './ideBridgeHelper.js';
import {
  debugLogger,
  FatalSandboxError,
  homedir,
  writeToStderr,
  type Config,
  type SandboxConfig,
} from '@google/gemini-cli-core';
import { createMockSandboxConfig } from '@google/gemini-cli-test-utils';
import { EventEmitter } from 'node:events';

const {
  mockedHomedir,
  mockedGetContainerPath,
  mockedExecCommands,
  mockedPodmanExecFile,
} = vi.hoisted(() => ({
  mockedHomedir: vi.fn().mockReturnValue('/home/user'),
  mockedGetContainerPath: vi.fn().mockImplementation((p: string) => p),
  mockedExecCommands: [] as string[],
  // Backs promisify(execFile) calls for `podman` (see the node:util mock).
  mockedPodmanExecFile: vi.fn(),
}));

vi.mock('./sandboxUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sandboxUtils.js')>();
  return {
    ...actual,
    getContainerPath: mockedGetContainerPath,
  };
});

vi.mock('node:child_process');
vi.mock('node:os');
vi.mock('node:fs');
vi.mock('./ideBridge.js');
vi.mock('node:crypto', () => ({
  randomBytes: vi.fn().mockReturnValue(Buffer.from('a1b2c3d4e5f6', 'hex')),
}));
vi.mock('node:util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:util')>();
  return {
    ...actual,
    promisify: (fn: (...args: unknown[]) => unknown) => {
      if (fn === exec) {
        return async (cmd: string) => {
          mockedExecCommands.push(cmd);
          if (cmd === 'id -u' || cmd === 'id -g') {
            return { stdout: '1000', stderr: '' };
          }
          if (cmd.includes('curl')) {
            return { stdout: '', stderr: '' };
          }
          if (cmd.includes('getconf DARWIN_USER_CACHE_DIR')) {
            return { stdout: '/tmp/cache', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        };
      }
      if (fn === execFile) {
        return async (file: string, args: string[], options?: unknown) => {
          if (file === 'podman') {
            return mockedPodmanExecFile(file, args, options);
          }
          if (file === 'lxc' && args[0] === 'list') {
            const output = process.env['TEST_LXC_LIST_OUTPUT'];
            if (output === 'throw') {
              throw new Error('lxc command not found');
            }
            return { stdout: output ?? '[]', stderr: '' };
          }
          if (
            file === 'lxc' &&
            args[0] === 'config' &&
            args[1] === 'device' &&
            args[2] === 'add'
          ) {
            return { stdout: '', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        };
      }
      return actual.promisify(fn);
    },
  };
});

vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    debugLogger: {
      log: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
    },
    coreEvents: {
      emitFeedback: vi.fn(),
    },
    FatalSandboxError: class extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'FatalSandboxError';
      }
    },
    GEMINI_DIR: '.gemini',
    homedir: mockedHomedir,
    writeToStderr: vi.fn(),
  };
});

const CLI_ARGV = ['node', 'gemini', 'arg1'];
const SKIPPED_BASHRC_NOTICE =
  "Skipping .gemini/sandbox.bashrc because this folder isn't trusted.\n";

/** Creates a CLI config that reports the given folder trust state. */
function createTrustConfig(isTrusted: boolean): Config {
  return {
    getDebugMode: vi.fn().mockReturnValue(false),
    getTargetDir: vi.fn().mockReturnValue(''),
    getWorkspaceContext: vi.fn().mockReturnValue({
      getDirectories: vi.fn().mockReturnValue([]),
    }),
    isTrustedFolder: vi.fn().mockReturnValue(isTrusted),
  } as unknown as Config;
}

/**
 * Mocks `spawn` for container sandboxes: the image check finds the image, the
 * proxy container keeps running, and every other process exits with code 0.
 */
function mockContainerSpawn() {
  vi.mocked(spawn).mockImplementation((_cmd, args) => {
    const spawnArgs = (args ?? []) as string[];
    if (spawnArgs[0] === 'images') {
      const imageCheck = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
      };
      imageCheck.stdout = new EventEmitter();
      setTimeout(() => {
        imageCheck.stdout.emit('data', Buffer.from('image-id'));
        imageCheck.emit('close', 0);
      }, 1);
      return imageCheck as unknown as ReturnType<typeof spawn>;
    }
    const child = new EventEmitter() as unknown as ReturnType<typeof spawn>;
    child.on = vi.fn().mockImplementation((event, cb) => {
      if (
        event === 'close' &&
        !spawnArgs.includes('gemini-cli-sandbox-proxy')
      ) {
        setTimeout(() => cb(0), 10);
      }
      return child;
    });
    return child;
  });
}

/** Returns the arguments of the first `spawn` call of `command firstArg`. */
function findSpawnArgs(command: string, firstArg: string): string[] {
  const call = vi
    .mocked(spawn)
    .mock.calls.find(
      ([cmd, args]) =>
        cmd === command && (args as string[] | undefined)?.[0] === firstArg,
    );
  return (call?.[1] ?? []) as string[];
}

/** Returns the values passed with `--env` in a list of arguments. */
function getEnvFlags(args: string[]): string[] {
  return args.filter((_arg, index) => args[index - 1] === '--env');
}

describe('sandbox', () => {
  const originalEnv = process.env;
  const originalArgv = process.argv;
  let mockProcessIn: {
    pause: ReturnType<typeof vi.fn>;
    resume: ReturnType<typeof vi.fn>;
    isTTY: boolean;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockedExecCommands.length = 0;
    process.env = { ...originalEnv };
    process.argv = [...originalArgv];
    mockProcessIn = {
      pause: vi.fn(),
      resume: vi.fn(),
      isTTY: true,
    };
    Object.defineProperty(process, 'stdin', {
      value: mockProcessIn,
      writable: true,
    });
    vi.mocked(os.platform).mockReturnValue('linux');
    vi.mocked(os.homedir).mockReturnValue('/home/user');
    vi.mocked(os.tmpdir).mockReturnValue('/tmp');
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.realpathSync).mockImplementation((p) => p as string);
    vi.mocked(fs.mkdtempSync).mockImplementation(
      (prefix) => `${prefix}test-tmp`,
    );
    vi.mocked(fs.chmodSync).mockImplementation(() => {});
    vi.mocked(fs.rmSync).mockImplementation(() => {});
    vi.mocked(execSync).mockReturnValue(Buffer.from(''));
    mockedHomedir.mockReturnValue('/home/user');
  });

  afterEach(() => {
    process.env = originalEnv;
    process.argv = originalArgv;
    vi.unstubAllEnvs();
  });

  describe('start_sandbox', () => {
    it('should handle macOS seatbelt (sandbox-exec)', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });

      interface MockProcess extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }
      const mockSpawnProcess = new EventEmitter() as MockProcess;
      mockSpawnProcess.stdout = new EventEmitter();
      mockSpawnProcess.stderr = new EventEmitter();
      vi.mocked(spawn).mockReturnValue(
        mockSpawnProcess as unknown as ReturnType<typeof spawn>,
      );

      const promise = start_sandbox(config, [], undefined, ['arg1']);

      setTimeout(() => {
        mockSpawnProcess.emit('close', 0);
      }, 10);

      await expect(promise).resolves.toBe(0);
      expect(spawn).toHaveBeenCalledWith(
        'sandbox-exec',
        expect.arrayContaining([
          '-f',
          expect.stringContaining('sandbox-macos-permissive-open.sb'),
        ]),
        expect.objectContaining({ stdio: 'inherit' }),
      );
    });

    it('should isolate temporary directory for macOS seatbelt (sandbox-exec)', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.mocked(os.tmpdir).mockReturnValue('/var/folders/test/T');
      vi.mocked(fs.realpathSync).mockImplementation((p) => p as string);
      vi.mocked(fs.mkdtempSync).mockReturnValue(
        '/var/folders/test/T/gemini-sandbox-tmp-123456',
      );

      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });

      interface MockProcess extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }
      const mockSpawnProcess = new EventEmitter() as MockProcess;
      mockSpawnProcess.stdout = new EventEmitter();
      mockSpawnProcess.stderr = new EventEmitter();
      vi.mocked(spawn).mockReturnValue(
        mockSpawnProcess as unknown as ReturnType<typeof spawn>,
      );

      const onSpy = vi.spyOn(process, 'on');
      const offSpy = vi.spyOn(process, 'off');

      const promise = start_sandbox(config, [], undefined, ['arg1']);

      setTimeout(() => {
        mockSpawnProcess.emit('close', 0);
      }, 10);

      await expect(promise).resolves.toBe(0);

      // Verify that an isolated temporary directory was created
      expect(fs.mkdtempSync).toHaveBeenCalledWith(
        expect.stringContaining(
          path.join('/var/folders/test/T', 'gemini-sandbox-'),
        ),
      );

      const spawnCalls = vi.mocked(spawn).mock.calls;
      const spawnArgs = spawnCalls[0]?.[1] as string[];

      // Verify that TMP_DIR argument passed to seatbelt is the isolated temp directory, NOT host tmpdir
      expect(spawnArgs).toContain(
        'TMP_DIR=/var/folders/test/T/gemini-sandbox-tmp-123456',
      );
      expect(spawnArgs).not.toContain('TMP_DIR=/var/folders/test/T');

      // Verify that TMPDIR environment variable is set in the sandboxed shell execution
      const shCommand = spawnArgs[spawnArgs.indexOf('sh') + 2];
      expect(shCommand).toContain('TMPDIR=');
      expect(shCommand).toContain(
        '/var/folders/test/T/gemini-sandbox-tmp-123456',
      );

      // Verify cleanup of the isolated temporary directory
      expect(fs.rmSync).toHaveBeenCalledWith(
        '/var/folders/test/T/gemini-sandbox-tmp-123456',
        expect.objectContaining({ recursive: true, force: true }),
      );

      // Verify that exit and signal cleanup hooks are registered and unregistered
      expect(onSpy).toHaveBeenCalledWith('exit', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));

      expect(offSpy).toHaveBeenCalledWith('exit', expect.any(Function));
      expect(offSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
      expect(offSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));

      onSpy.mockRestore();
      offSpy.mockRestore();
    });

    it('should safely swallow errors if fs.rmSync fails during cleanup', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.mocked(os.tmpdir).mockReturnValue('/var/folders/test/T');
      vi.mocked(fs.realpathSync).mockImplementation((p) => p as string);
      vi.mocked(fs.mkdtempSync).mockReturnValue(
        '/var/folders/test/T/gemini-sandbox-tmp-error',
      );
      vi.mocked(fs.rmSync).mockImplementation(() => {
        throw new Error('EPERM: operation not permitted');
      });

      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });

      interface MockProcess extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }
      const mockSpawnProcess = new EventEmitter() as MockProcess;
      mockSpawnProcess.stdout = new EventEmitter();
      mockSpawnProcess.stderr = new EventEmitter();
      vi.mocked(spawn).mockReturnValue(
        mockSpawnProcess as unknown as ReturnType<typeof spawn>,
      );

      const promise = start_sandbox(config, [], undefined, ['arg1']);

      setTimeout(() => {
        mockSpawnProcess.emit('close', 0);
      }, 10);

      // Even if fs.rmSync throws, start_sandbox should resolve successfully and not crash
      await expect(promise).resolves.toBe(0);
      expect(fs.rmSync).toHaveBeenCalled();
    });

    it('should resolve custom seatbelt profile from user home directory', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.stubEnv('SEATBELT_PROFILE', 'custom-test');
      vi.mocked(fs.existsSync).mockImplementation((p) =>
        String(p).includes(
          path.join(homedir(), '.gemini', 'sandbox-macos-custom-test.sb'),
        ),
      );
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });

      interface MockProcess extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }
      const mockSpawnProcess = new EventEmitter() as MockProcess;
      mockSpawnProcess.stdout = new EventEmitter();
      mockSpawnProcess.stderr = new EventEmitter();
      vi.mocked(spawn).mockReturnValue(
        mockSpawnProcess as unknown as ReturnType<typeof spawn>,
      );

      const promise = start_sandbox(config, [], undefined, ['arg1']);

      setTimeout(() => {
        mockSpawnProcess.emit('close', 0);
      }, 10);

      await expect(promise).resolves.toBe(0);
      expect(spawn).toHaveBeenCalledWith(
        'sandbox-exec',
        expect.any(Array),
        expect.objectContaining({ stdio: 'inherit' }),
      );
      const spawnArgs = vi.mocked(spawn).mock.calls[0]?.[1];
      expect(spawnArgs).toEqual(
        expect.arrayContaining(['-f', expect.any(String)]),
      );
      const profileArg = spawnArgs?.[spawnArgs.indexOf('-f') + 1];
      expect(profileArg).toEqual(
        expect.stringContaining(
          path.join(homedir(), '.gemini', 'sandbox-macos-custom-test.sb'),
        ),
      );
    });

    it('uses a project-level Seatbelt profile only for a trusted workspace', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.stubEnv('SEATBELT_PROFILE', 'custom-test');
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        return (
          s.includes(path.join('.gemini', 'sandbox-macos-custom-test.sb')) &&
          !s.includes(path.join(homedir(), '.gemini'))
        );
      });
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });

      interface MockProcess extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }
      const mockSpawnProcess = new EventEmitter() as MockProcess;
      mockSpawnProcess.stdout = new EventEmitter();
      mockSpawnProcess.stderr = new EventEmitter();
      vi.mocked(spawn).mockReturnValue(
        mockSpawnProcess as unknown as ReturnType<typeof spawn>,
      );

      const promise = start_sandbox(config, [], createTrustConfig(true), [
        'arg1',
      ]);

      setTimeout(() => {
        mockSpawnProcess.emit('close', 0);
      }, 10);

      await expect(promise).resolves.toBe(0);
      expect(spawn).toHaveBeenCalledWith(
        'sandbox-exec',
        expect.any(Array),
        expect.objectContaining({ stdio: 'inherit' }),
      );
      const spawnArgs = vi.mocked(spawn).mock.calls[0]?.[1];
      expect(spawnArgs).toEqual(
        expect.arrayContaining(['-f', expect.any(String)]),
      );
      const profileArg = spawnArgs?.[spawnArgs.indexOf('-f') + 1];
      expect(profileArg).toEqual(
        expect.stringContaining(
          path.join('.gemini', 'sandbox-macos-custom-test.sb'),
        ),
      );
      expect(profileArg).not.toContain(homedir());
    });

    it("stops with an error when only a project-level Seatbelt profile exists for a workspace that isn't trusted", async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.stubEnv('SEATBELT_PROFILE', 'custom-test');
      vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        return (
          s.includes(path.join('.gemini', 'sandbox-macos-custom-test.sb')) &&
          !s.includes(path.join(homedir(), '.gemini'))
        );
      });
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });
      const mockSpawnProcess = new EventEmitter();
      vi.mocked(spawn).mockReturnValue(
        mockSpawnProcess as unknown as ReturnType<typeof spawn>,
      );

      const promise = start_sandbox(config, [], createTrustConfig(false), [
        'arg1',
      ]);
      setTimeout(() => mockSpawnProcess.emit('close', 0), 10);

      await expect(promise).rejects.toBeInstanceOf(FatalSandboxError);
      await expect(promise).rejects.toThrow(
        "Seatbelt profile 'custom-test' wasn't found in ~/.gemini. Project-level profiles load only in trusted folders.",
      );
      expect(spawn).not.toHaveBeenCalledWith(
        'sandbox-exec',
        expect.anything(),
        expect.anything(),
      );
    });

    it('sets npm_config_cache to a sandbox-owned directory under Seatbelt', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.stubEnv('npm_config_cache', path.join('/home/user', '.npm'));
      vi.stubEnv('NPM_CONFIG_CACHE', path.join('/home/user', '.npm'));
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });
      const mockSpawnProcess = new EventEmitter();
      vi.mocked(spawn).mockReturnValue(
        mockSpawnProcess as unknown as ReturnType<typeof spawn>,
      );

      const promise = start_sandbox(config, [], undefined, ['arg1']);
      setTimeout(() => mockSpawnProcess.emit('close', 0), 10);
      await expect(promise).resolves.toBe(0);

      const npmCacheDir = path.join('/home/user', '.cache', '.gemini', 'npm');
      expect(fs.mkdirSync).toHaveBeenCalledWith(npmCacheDir, {
        recursive: true,
      });
      const seatbeltCall = vi
        .mocked(spawn)
        .mock.calls.find(([cmd]) => cmd === 'sandbox-exec');
      const { env } = seatbeltCall?.[2] as { env: NodeJS.ProcessEnv };
      expect(env['npm_config_cache']).toBe(npmCacheDir);
      expect(env['NPM_CONFIG_CACHE']).toBe(npmCacheDir);
    });

    it('should throw FatalSandboxError if seatbelt profile is missing', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });

      await expect(start_sandbox(config)).rejects.toThrow(FatalSandboxError);
    });

    it('should fall back to embedded profile if the .sb file is missing on disk', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.mocked(fs.existsSync).mockImplementation((p) =>
        String(p).includes(
          'gemini-sandbox-macos-permissive-open-a1b2c3d4e5f6.sb',
        ),
      );

      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });

      const onSpy = vi.spyOn(process, 'on');
      const offSpy = vi.spyOn(process, 'off');

      interface MockProcess extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }
      const mockSpawnProcess = new EventEmitter() as MockProcess;
      mockSpawnProcess.stdout = new EventEmitter();
      mockSpawnProcess.stderr = new EventEmitter();
      vi.mocked(spawn).mockReturnValue(
        mockSpawnProcess as unknown as ReturnType<typeof spawn>,
      );

      const promise = start_sandbox(config, [], undefined, ['arg1']);

      setTimeout(() => {
        mockSpawnProcess.emit('close', 0);
      }, 10);

      await expect(promise).resolves.toBe(0);

      // Verify fs.writeFileSync was called with the temp profile file, content, and 0o600 permissions
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringContaining(
          'gemini-sandbox-macos-permissive-open-a1b2c3d4e5f6.sb',
        ),
        expect.stringContaining('deny default'),
        expect.objectContaining({
          encoding: 'utf8',
          mode: 0o600,
        }),
      );

      // Verify spawn was called with the temp profile file
      expect(spawn).toHaveBeenCalledWith(
        'sandbox-exec',
        expect.arrayContaining([
          '-f',
          expect.stringContaining(
            'gemini-sandbox-macos-permissive-open-a1b2c3d4e5f6.sb',
          ),
        ]),
        expect.objectContaining({ stdio: 'inherit' }),
      );

      // Verify process on/off hooks were called for exit, SIGINT, and SIGTERM cleanups
      expect(onSpy).toHaveBeenCalledWith('exit', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));

      expect(offSpy).toHaveBeenCalledWith('exit', expect.any(Function));
      expect(offSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
      expect(offSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));

      // Verify fs.unlinkSync was called to clean up the temp file
      expect(fs.unlinkSync).toHaveBeenCalledWith(
        expect.stringContaining(
          'gemini-sandbox-macos-permissive-open-a1b2c3d4e5f6.sb',
        ),
      );
    });

    it.each([
      'permissive-open',
      'permissive-closed',
      'permissive-proxied',
      'restrictive-open',
      'restrictive-closed',
      'restrictive-proxied',
      'strict-open',
      'strict-proxied',
    ])(
      'should fall back to embedded content successfully for profile "%s"',
      async (profile) => {
        vi.mocked(os.platform).mockReturnValue('darwin');
        // Mock existsSync to return false for the profile file but true for temp directories
        vi.mocked(fs.existsSync).mockImplementation((p) =>
          String(p).includes('gemini-sandbox-macos-'),
        );

        vi.stubEnv('SEATBELT_PROFILE', profile);

        const config: SandboxConfig = createMockSandboxConfig({
          command: 'sandbox-exec',
          image: 'some-image',
        });

        interface MockProcess extends EventEmitter {
          stdout: EventEmitter;
          stderr: EventEmitter;
        }
        const mockSpawnProcess = new EventEmitter() as MockProcess;
        mockSpawnProcess.stdout = new EventEmitter();
        mockSpawnProcess.stderr = new EventEmitter();
        vi.mocked(spawn).mockReturnValue(
          mockSpawnProcess as unknown as ReturnType<typeof spawn>,
        );

        const promise = start_sandbox(config, [], undefined, ['arg1']);

        setTimeout(() => {
          mockSpawnProcess.emit('close', 0);
        }, 10);

        await expect(promise).resolves.toBe(0);

        // Verify fs.writeFileSync was called with the correct file mode and content for the profile
        expect(fs.writeFileSync).toHaveBeenCalledWith(
          expect.stringContaining(`gemini-sandbox-macos-${profile}-`),
          expect.stringContaining('deny default'),
          expect.objectContaining({
            encoding: 'utf8',
            mode: 0o600,
          }),
        );

        vi.unstubAllEnvs();
      },
    );

    it('should handle Docker execution', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });

      // Mock image check to return true (image exists)
      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce((_cmd, args) => {
        if (args && args[0] === 'images') {
          setTimeout(() => {
            mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
            mockImageCheckProcess.emit('close', 0);
          }, 1);
          return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
        }
        return new EventEmitter() as unknown as ReturnType<typeof spawn>; // fallback
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce((cmd, args) => {
        if (cmd === 'docker' && args && args[0] === 'run') {
          return mockSpawnProcess;
        }
        return new EventEmitter() as unknown as ReturnType<typeof spawn>;
      });

      const promise = start_sandbox(config, [], undefined, ['arg1']);

      await expect(promise).resolves.toBe(0);
      expect(spawn).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining([
          'run',
          '-i',
          '--rm',
          '--init',
          '--entrypoint',
          '',
        ]),
        expect.objectContaining({ stdio: 'inherit' }),
      );

      const containerName = 'gemini-cli-sandbox-a1b2c3d4e5f6';
      expect(randomBytes).toHaveBeenCalledWith(6);
      expect(mockedExecCommands).not.toEqual(
        expect.arrayContaining([expect.stringContaining('ps -a --format')]),
      );
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        'docker',
        expect.arrayContaining([
          '--name',
          containerName,
          '--hostname',
          containerName,
          '--env',
          `SANDBOX=${containerName}`,
        ]),
        expect.objectContaining({ stdio: 'inherit' }),
      );
    });

    it('should derive the container name from the image name and tag when the registry has a port', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'localhost:5000/my-image:v1',
      });

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await expect(
        start_sandbox(config, [], undefined, ['arg1']),
      ).resolves.toBe(0);

      const containerName = 'my-image-v1-a1b2c3d4e5f6';
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        'docker',
        expect.arrayContaining([
          '--name',
          containerName,
          '--hostname',
          containerName,
          'localhost:5000/my-image:v1',
        ]),
        expect.objectContaining({ stdio: 'inherit' }),
      );
    });

    it('should not attempt to create a temporary settings directory when homedir is empty', async () => {
      mockedHomedir.mockReturnValue('');
      vi.mocked(os.tmpdir).mockReturnValue('/mock/tmp');

      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await expect(
        start_sandbox(config, [], undefined, ['arg1']),
      ).resolves.toBe(0);

      // Should only create the sandbox temp directory, not the settings fallback directory
      expect(fs.mkdtempSync).toHaveBeenCalledTimes(1);
      expect(fs.mkdtempSync).toHaveBeenCalledWith(
        path.join('/mock/tmp', 'gemini-sandbox-'),
      );
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringMatching(/settings\.json$/),
        expect.any(String),
        { mode: 0o600 },
      );

      const dockerCall = vi.mocked(spawn).mock.calls.find((call) => {
        const args = call[1] as string[];
        return args && args.includes('run');
      });
      expect(dockerCall).toBeDefined();
      const dockerArgs = dockerCall![1] as string[];
      expect(dockerArgs.some((arg) => arg.includes('.config/gcloud'))).toBe(
        false,
      );
    });

    it('should not mount gcloud config directory when homedir is empty even if relative path exists', async () => {
      mockedHomedir.mockReturnValue('');
      vi.mocked(os.tmpdir).mockReturnValue('/mock/tmp');

      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        if (typeof p === 'string' && p.includes('.config')) {
          return true;
        }
        return false;
      });

      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await expect(
        start_sandbox(config, [], undefined, ['arg1']),
      ).resolves.toBe(0);

      const dockerCall = vi.mocked(spawn).mock.calls.find((call) => {
        const args = call[1] as string[];
        return args && args.includes('run');
      });
      expect(dockerCall).toBeDefined();
      const dockerArgs = dockerCall![1] as string[];
      expect(dockerArgs.some((arg) => arg.includes('.config/gcloud'))).toBe(
        false,
      );
    });

    it('should mount gcloud config directory when homedir is defined and config exists', async () => {
      mockedHomedir.mockReturnValue('/home/user');
      vi.mocked(os.tmpdir).mockReturnValue('/mock/tmp');

      const expectedConfigDir = path.join('/home/user', '.config', 'gcloud');
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        if (typeof p === 'string' && p === expectedConfigDir) {
          return true;
        }
        return false;
      });

      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await expect(
        start_sandbox(config, [], undefined, ['arg1']),
      ).resolves.toBe(0);

      const dockerCall = vi.mocked(spawn).mock.calls.find((call) => {
        const args = call[1] as string[];
        return args && args.includes('run');
      });
      expect(dockerCall).toBeDefined();
      const dockerArgs = dockerCall![1] as string[];
      expect(
        dockerArgs.some(
          (arg) => arg.includes(expectedConfigDir) && arg.endsWith(':ro'),
        ),
      ).toBe(true);
    });

    it('should preserve the integration-test prefix for random container names', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      process.env['GEMINI_CLI_INTEGRATION_TEST'] = 'true';

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await expect(
        start_sandbox(config, [], undefined, ['arg1']),
      ).resolves.toBe(0);

      const containerName = 'gemini-cli-integration-test-a1b2c3d4e5f6';
      expect(randomBytes).toHaveBeenCalledWith(6);
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        'docker',
        expect.arrayContaining([
          '--name',
          containerName,
          '--hostname',
          containerName,
          '--env',
          `SANDBOX=${containerName}`,
        ]),
        expect.objectContaining({ stdio: 'inherit' }),
      );
    });

    it('should pull image if missing', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'missing-image',
      });

      // 1. Image check fails
      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess1 =
        new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess1.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess1.emit('close', 0);
        }, 1);
        return mockImageCheckProcess1 as unknown as ReturnType<typeof spawn>;
      });

      // 2. Pull image succeeds
      interface MockProcessWithStdoutStderr extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }
      const mockPullProcess = new EventEmitter() as MockProcessWithStdoutStderr;
      mockPullProcess.stdout = new EventEmitter();
      mockPullProcess.stderr = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockPullProcess.emit('close', 0);
        }, 1);
        return mockPullProcess as unknown as ReturnType<typeof spawn>;
      });

      // 3. Image check succeeds
      const mockImageCheckProcess2 =
        new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess2.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess2.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess2.emit('close', 0);
        }, 1);
        return mockImageCheckProcess2 as unknown as ReturnType<typeof spawn>;
      });

      // 4. Docker run
      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      const promise = start_sandbox(config, [], undefined, ['arg1']);

      await expect(promise).resolves.toBe(0);
      expect(spawn).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining(['pull', 'missing-image']),
        expect.any(Object),
      );
    });

    it('should throw if image pull fails', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'missing-image',
      });

      // 1. Image check fails
      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess1 =
        new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess1.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess1.emit('close', 0);
        }, 1);
        return mockImageCheckProcess1 as unknown as ReturnType<typeof spawn>;
      });

      // 2. Pull image fails
      interface MockProcessWithStdoutStderr extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }
      const mockPullProcess = new EventEmitter() as MockProcessWithStdoutStderr;
      mockPullProcess.stdout = new EventEmitter();
      mockPullProcess.stderr = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockPullProcess.emit('close', 1);
        }, 1);
        return mockPullProcess as unknown as ReturnType<typeof spawn>;
      });

      await expect(start_sandbox(config)).rejects.toThrow(FatalSandboxError);
    });

    it('should mount volumes correctly', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      process.env['SANDBOX_MOUNTS'] = '/host/path:/container/path:ro';
      vi.mocked(fs.existsSync).mockReturnValue(true); // For mount path check

      // Mock image check to return true
      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await start_sandbox(config);

      // The first call is 'docker images -q ...'
      expect(spawn).toHaveBeenNthCalledWith(
        1,
        'docker',
        expect.arrayContaining(['images', '-q']),
      );

      // The second call is 'docker run ...'
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        'docker',
        expect.arrayContaining([
          'run',
          '--env',
          'HOME=/home/node',
          '--volume',
          '/host/path:/container/path:ro',
          '--volume',
          expect.stringMatching(/[\\/]home[\\/]node[\\/]\.gemini:rw$/),
        ]),
        expect.any(Object),
      );
    });

    it('should mount an isolated settings directory rather than exposing host credentials', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      vi.mocked(fs.existsSync).mockReturnValue(true);

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await start_sandbox(config);

      // Verify that docker run does NOT mount the raw host settings directory directly
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        'docker',
        expect.not.arrayContaining(['/home/user/.gemini:/home/node/.gemini']),
        expect.any(Object),
      );

      // Verify that docker run mounts the isolated sanitized settings directory
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        'docker',
        expect.arrayContaining([
          '--volume',
          expect.stringMatching(
            /gemini-sandbox.*:[\\/]home[\\/]node[\\/]\.gemini:rw$/,
          ),
        ]),
        expect.any(Object),
      );

      // Verify that ephemeral sandbox directory permissions are restricted to owner (0o700)
      expect(fs.chmodSync).toHaveBeenCalledWith(
        expect.stringContaining('gemini-sandbox-'),
        0o700,
      );
    });

    it('should tolerate chmod errors on non-POSIX filesystems without crashing', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.chmodSync).mockImplementationOnce(() => {
        throw new Error('EPERM: operation not permitted');
      });

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await expect(start_sandbox(config)).resolves.toBe(0);
    });

    it('should handle allowedPaths in Docker', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
        allowedPaths: ['/extra/path'],
      });
      vi.mocked(fs.existsSync).mockReturnValue(true);

      // Mock image check to return true
      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await start_sandbox(config);

      expect(spawn).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining(['--volume', '/extra/path:/extra/path:ro']),
        expect.any(Object),
      );
    });

    it('should reject sensitive host mounts in SANDBOX_MOUNTS with FatalSandboxError', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      vi.stubEnv('SANDBOX_MOUNTS', '/home/user/.gemini:/mnt:rw');

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      await expect(start_sandbox(config)).rejects.toThrow(FatalSandboxError);
    });

    it('should reject running container sandbox from a sensitive working directory with FatalSandboxError', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/home/user');

      try {
        interface MockProcessWithStdout extends EventEmitter {
          stdout: EventEmitter;
        }
        const mockImageCheckProcess =
          new EventEmitter() as MockProcessWithStdout;
        mockImageCheckProcess.stdout = new EventEmitter();
        vi.mocked(spawn).mockImplementationOnce(() => {
          setTimeout(() => {
            mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
            mockImageCheckProcess.emit('close', 0);
          }, 1);
          return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
        });

        const targetWorkdir = path.resolve('/home/user');
        await expect(start_sandbox(config)).rejects.toThrow(
          new RegExp(
            `Running sandbox from a sensitive host directory '${targetWorkdir.replace(/\\/g, '\\\\')}' is strictly prohibited`,
          ),
        );
      } finally {
        cwdSpy.mockRestore();
      }
    });

    it('should reject running container sandbox when cliConfig targetDir is sensitive with FatalSandboxError', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      const targetDir = path.resolve('/home/user/.gemini');
      const mockCliConfig = {
        getTargetDir: vi.fn().mockReturnValue(targetDir),
        getDebugMode: vi.fn().mockReturnValue(false),
      } as unknown as Config;

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      await expect(start_sandbox(config, [], mockCliConfig)).rejects.toThrow(
        new RegExp(
          `Running sandbox from a sensitive host directory '${targetDir.replace(/\\/g, '\\\\')}' is strictly prohibited`,
        ),
      );
    });

    it('should reject running macOS seatbelt sandbox from a sensitive working directory with FatalSandboxError', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });
      const targetDir = path.resolve('/home/user');
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(targetDir);

      try {
        await expect(start_sandbox(config)).rejects.toThrow(
          new RegExp(
            `Running sandbox from a sensitive host directory '${targetDir.replace(/\\/g, '\\\\')}' is strictly prohibited`,
          ),
        );
      } finally {
        cwdSpy.mockRestore();
      }
    });

    it('should reject running LXC sandbox from a sensitive working directory with FatalSandboxError', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'lxc',
        image: 'gemini-sandbox',
      });
      const targetDir = path.resolve('/home/user');
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(targetDir);

      try {
        await expect(start_sandbox(config)).rejects.toThrow(
          new RegExp(
            `Running sandbox from a sensitive host directory '${targetDir.replace(/\\/g, '\\\\')}' is strictly prohibited`,
          ),
        );
      } finally {
        cwdSpy.mockRestore();
      }
    });

    it('should skip sensitive workspace directory in macOS seatbelt includedDirs', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });
      const safeWorkspace = path.resolve('/safe/workspace');
      const safeOther = path.resolve('/safe/other');
      const sensitiveUser = path.resolve('/home/user');
      const mockCliConfig = {
        getTargetDir: vi.fn().mockReturnValue(safeWorkspace),
        getDebugMode: vi.fn().mockReturnValue(false),
        getWorkspaceContext: vi.fn().mockReturnValue({
          getDirectories: vi
            .fn()
            .mockReturnValue([safeWorkspace, sensitiveUser, safeOther]),
        }),
      } as unknown as Config;

      interface MockProcess extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }
      const mockSpawnProcess = new EventEmitter() as MockProcess;
      mockSpawnProcess.stdout = new EventEmitter();
      mockSpawnProcess.stderr = new EventEmitter();
      vi.mocked(spawn).mockReturnValue(
        mockSpawnProcess as unknown as ReturnType<typeof spawn>,
      );

      const promise = start_sandbox(config, [], mockCliConfig);
      setTimeout(() => mockSpawnProcess.emit('close', 0), 10);
      await promise;

      const spawnArgs = vi.mocked(spawn).mock.calls[0][1] as string[];
      expect(spawnArgs).toContain(`INCLUDE_DIR_0=${safeOther}`);
      const includeDirs = spawnArgs.filter((arg) =>
        arg.startsWith('INCLUDE_DIR_'),
      );
      expect(includeDirs.some((arg) => arg.includes(sensitiveUser))).toBe(
        false,
      );
    });

    it('should ignore sensitive paths in allowedPaths', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
        allowedPaths: ['/home/user/.gemini', '/safe/extra/path'],
      });
      vi.mocked(fs.existsSync).mockReturnValue(true);

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await start_sandbox(config);

      const runCalls = vi
        .mocked(spawn)
        .mock.calls.filter(
          (call) =>
            call[0] === 'docker' &&
            Array.isArray(call[1]) &&
            call[1].includes('run'),
        );
      expect(runCalls.length).toBe(1);
      const runArgs = runCalls[0][1] as string[];
      expect(runArgs).toContain('/safe/extra/path:/safe/extra/path:ro');
      expect(
        runArgs.some(
          (arg) =>
            typeof arg === 'string' && arg.includes('/home/user/.gemini:'),
        ),
      ).toBe(false);
    });

    it('should handle networkAccess: false in Docker', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
        networkAccess: false,
      });

      // Mock image check
      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await start_sandbox(config);

      expect(execSync).toHaveBeenCalledWith(
        expect.stringContaining('network create --internal gemini-cli-sandbox'),
        expect.any(Object),
      );
      expect(spawn).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining(['--network', 'gemini-cli-sandbox']),
        expect.any(Object),
      );
    });

    it('should handle allowedPaths in macOS seatbelt', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
        allowedPaths: ['/Users/user/extra'],
      });
      vi.mocked(fs.existsSync).mockReturnValue(true);

      interface MockProcess extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }
      const mockSpawnProcess = new EventEmitter() as MockProcess;
      mockSpawnProcess.stdout = new EventEmitter();
      mockSpawnProcess.stderr = new EventEmitter();
      vi.mocked(spawn).mockReturnValue(
        mockSpawnProcess as unknown as ReturnType<typeof spawn>,
      );

      const promise = start_sandbox(config);
      setTimeout(() => mockSpawnProcess.emit('close', 0), 10);
      await promise;

      // Check that the extra path is passed as an INCLUDE_DIR_X argument
      expect(spawn).toHaveBeenCalledWith(
        'sandbox-exec',
        expect.arrayContaining(['INCLUDE_DIR_0=/Users/user/extra']),
        expect.any(Object),
      );
    });

    it('should pass through GOOGLE_GEMINI_BASE_URL and GOOGLE_VERTEX_BASE_URL', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      process.env['GOOGLE_GEMINI_BASE_URL'] = 'http://gemini.proxy';
      process.env['GOOGLE_VERTEX_BASE_URL'] = 'http://vertex.proxy';

      // Mock image check to return true
      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await start_sandbox(config);

      expect(spawn).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining([
          '--env',
          'GOOGLE_GEMINI_BASE_URL=http://gemini.proxy',
          '--env',
          'GOOGLE_VERTEX_BASE_URL=http://vertex.proxy',
        ]),
        expect.any(Object),
      );
    });

    it('should pass through GOOGLE_CLOUD_PROJECT_ID', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      vi.stubEnv('GOOGLE_CLOUD_PROJECT_ID', 'my-sandbox-project-id');

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await start_sandbox(config);

      expect(spawn).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining([
          '--env',
          'GOOGLE_CLOUD_PROJECT_ID=my-sandbox-project-id',
        ]),
        expect.any(Object),
      );
    });

    it('should handle user creation on Linux if needed', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      process.env['SANDBOX_SET_UID_GID'] = 'true';
      vi.mocked(os.platform).mockReturnValue('linux');
      vi.mocked(execSync).mockImplementation((cmd) => {
        if (cmd === 'id -u') return Buffer.from('1000');
        if (cmd === 'id -g') return Buffer.from('1000');
        return Buffer.from('');
      });

      // Mock image check to return true
      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await start_sandbox(config);

      expect(spawn).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining(['--user', 'root', '--env', 'HOME=/home/node']),
        expect.any(Object),
      );
      // Check that the entrypoint command includes the defensive useradd check
      const args = vi.mocked(spawn).mock.calls[1][1] as string[];
      const entrypointCmd = args[args.length - 1];
      expect(entrypointCmd).toContain('if command -v useradd');
      expect(entrypointCmd).toContain('groupadd -g 1000 -o gemini');
      expect(entrypointCmd).toContain('id 1000');
      expect(entrypointCmd).toContain('useradd -o -u 1000');
      expect(entrypointCmd).toContain('USER_NAME=$(id -nu 1000 2>/dev/null);');
      expect(entrypointCmd).toContain('if [ -n "$USER_NAME" ]; then');
      expect(entrypointCmd).toContain('su -p "$USER_NAME"');
      expect(entrypointCmd).toContain('else');
      expect(entrypointCmd).toContain('Error: Failed to map host UID 1000');
      expect(entrypointCmd).toContain('exit 1');
      expect(entrypointCmd).toContain("Error: 'useradd' not found");
    });

    it('should correctly escape home directory with spaces and special characters', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      process.env['SANDBOX_SET_UID_GID'] = 'true';
      vi.mocked(os.platform).mockReturnValue('linux');

      const specialHome = '/home/user name `$(id)`';
      mockedHomedir.mockReturnValue(specialHome);
      mockedGetContainerPath.mockImplementation((p: string) => p);

      // Mock image check to return true
      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await start_sandbox(config);

      const args = vi.mocked(spawn).mock.calls[1][1] as string[];
      const entrypointCmd = args[args.length - 1];

      // Verify that the special home directory is properly quoted/escaped
      // The quote tool should handle spaces and backticks
      expect(entrypointCmd).toContain("'/home/user name `$(id)`'");
    });

    it('should register and unregister proxy exit handlers', async () => {
      vi.stubEnv('GEMINI_SANDBOX_PROXY_COMMAND', 'some-proxy-cmd');
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });

      const onSpy = vi.spyOn(process, 'on');
      const offSpy = vi.spyOn(process, 'off');

      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }

      vi.mocked(spawn).mockImplementation((cmd, args) => {
        const a = args as string[];
        if (cmd === 'docker' && a && a[0] === 'images') {
          const mockImageCheckProcess =
            new EventEmitter() as MockProcessWithStdout;
          mockImageCheckProcess.stdout = new EventEmitter();
          setTimeout(() => {
            mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
            mockImageCheckProcess.emit('close', 0);
          }, 1);
          return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
        }
        if (cmd === 'docker' && a && a[0] === 'run') {
          const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
            typeof spawn
          >;
          mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
            if (event === 'close') {
              if (a.includes('gemini-cli-sandbox-proxy')) {
                // Proxy container shouldn't exit during the test
              } else {
                setTimeout(() => cb(0), 10);
              }
            }
            return mockSpawnProcess;
          });
          return mockSpawnProcess;
        }
        return new EventEmitter() as unknown as ReturnType<typeof spawn>;
      });

      await start_sandbox(config);

      expect(onSpy).toHaveBeenCalledWith('exit', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));

      expect(offSpy).toHaveBeenCalledWith('exit', expect.any(Function));
      expect(offSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
      expect(offSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));

      onSpy.mockRestore();
      offSpy.mockRestore();
    });

    it('passes the workspace trust state to the container entrypoint', async () => {
      vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
      mockContainerSpawn();
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });

      await expect(
        start_sandbox(config, [], createTrustConfig(true), CLI_ARGV),
      ).resolves.toBe(0);

      const command = findSpawnArgs('docker', 'run').at(-1);
      expect(command).toContain('source .gemini/sandbox.bashrc;');
      expect(command).toContain('arg1');
    });

    it("omits the project sandbox.bashrc from the container command for a workspace that isn't trusted", async () => {
      vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
      mockContainerSpawn();
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });

      await expect(
        start_sandbox(config, [], createTrustConfig(false), CLI_ARGV),
      ).resolves.toBe(0);

      const command = findSpawnArgs('docker', 'run').at(-1);
      expect(command).not.toContain('sandbox.bashrc');
      expect(command).toContain('arg1');
    });

    it('prints a notice when the project sandbox.bashrc is skipped', async () => {
      vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
      mockContainerSpawn();
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });

      await start_sandbox(config, [], createTrustConfig(false), CLI_ARGV);
      expect(writeToStderr).toHaveBeenCalledTimes(1);
      expect(writeToStderr).toHaveBeenCalledWith(SKIPPED_BASHRC_NOTICE);

      // No notice when the script is sourced.
      vi.mocked(writeToStderr).mockClear();
      await start_sandbox(config, [], createTrustConfig(true), CLI_ARGV);
      expect(writeToStderr).not.toHaveBeenCalled();

      // No notice when the project has no script.
      vi.mocked(fs.existsSync).mockImplementation(
        (p) => !String(p).endsWith('sandbox.bashrc'),
      );
      await start_sandbox(config, [], createTrustConfig(false), CLI_ARGV);
      expect(writeToStderr).not.toHaveBeenCalled();
    });

    it('passes the folder trust decision to the container', async () => {
      vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
      mockContainerSpawn();
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });

      vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', 'false');
      await start_sandbox(config, [], undefined, CLI_ARGV);
      expect(getEnvFlags(findSpawnArgs('docker', 'run'))).toContain(
        'GEMINI_CLI_TRUST_WORKSPACE=false',
      );

      vi.mocked(spawn).mockClear();
      vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', '');
      await start_sandbox(config, [], undefined, CLI_ARGV);
      const envFlags = getEnvFlags(findSpawnArgs('docker', 'run'));
      expect(envFlags).toContain('SANDBOX=gemini-cli-sandbox-a1b2c3d4e5f6');
      expect(
        envFlags.filter((env) => env.startsWith('GEMINI_CLI_TRUST_WORKSPACE')),
      ).toEqual([]);
    });

    it('passes GEMINI_RESTRICTED_MODE to the container', async () => {
      vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
      mockContainerSpawn();
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });

      // Set on its own.
      vi.stubEnv('GEMINI_RESTRICTED_MODE', 'true');
      vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', '');
      await start_sandbox(config, [], undefined, CLI_ARGV);
      let envFlags = getEnvFlags(findSpawnArgs('docker', 'run'));
      expect(envFlags).toContain('GEMINI_RESTRICTED_MODE=true');
      expect(
        envFlags.filter((env) => env.startsWith('GEMINI_CLI_TRUST_WORKSPACE')),
      ).toEqual([]);

      // Set together with a trust decision from the environment.
      vi.mocked(spawn).mockClear();
      vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', 'true');
      await start_sandbox(config, [], undefined, CLI_ARGV);
      envFlags = getEnvFlags(findSpawnArgs('docker', 'run'));
      expect(envFlags).toContain('GEMINI_RESTRICTED_MODE=true');
      expect(envFlags).toContain('GEMINI_CLI_TRUST_WORKSPACE=true');

      // Not set.
      vi.mocked(spawn).mockClear();
      vi.stubEnv('GEMINI_RESTRICTED_MODE', '');
      await start_sandbox(config, [], undefined, CLI_ARGV);
      envFlags = getEnvFlags(findSpawnArgs('docker', 'run'));
      expect(
        envFlags.filter((env) => env.startsWith('GEMINI_RESTRICTED_MODE')),
      ).toEqual([]);
    });

    it('adds the host gateway entry on the default network', async () => {
      vi.stubEnv('GEMINI_SANDBOX_PROXY_COMMAND', '');
      mockContainerSpawn();
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
        networkAccess: true,
      });

      await expect(
        start_sandbox(config, [], undefined, CLI_ARGV),
      ).resolves.toBe(0);

      const runArgs = findSpawnArgs('docker', 'run');
      expect(runArgs[runArgs.indexOf('--add-host') + 1]).toBe(
        'host.docker.internal:host-gateway',
      );
      expect(runArgs).not.toContain('--network');
    });

    it('omits the host gateway entry when network access is disabled', async () => {
      vi.stubEnv('GEMINI_SANDBOX_PROXY_COMMAND', '');
      mockContainerSpawn();
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
        networkAccess: false,
      });

      await expect(
        start_sandbox(config, [], undefined, CLI_ARGV),
      ).resolves.toBe(0);

      const runArgs = findSpawnArgs('docker', 'run');
      expect(runArgs).not.toContain('--add-host');
      expect(runArgs).not.toContain('host.docker.internal:host-gateway');
      expect(runArgs[runArgs.indexOf('--network') + 1]).toBe(
        'gemini-cli-sandbox',
      );
      expect(execSync).toHaveBeenCalledWith(
        expect.stringContaining('network create --internal gemini-cli-sandbox'),
        expect.any(Object),
      );
    });

    it('omits the host gateway entry when a proxy command is set', async () => {
      vi.stubEnv('GEMINI_SANDBOX_PROXY_COMMAND', 'some-proxy-cmd');
      mockContainerSpawn();
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
        networkAccess: true,
      });

      await expect(
        start_sandbox(config, [], undefined, CLI_ARGV),
      ).resolves.toBe(0);

      const runArgs = vi
        .mocked(spawn)
        .mock.calls.map(([, args]) => args as string[])
        .find(
          (args) =>
            args?.[0] === 'run' && !args.includes('gemini-cli-sandbox-proxy'),
        );
      expect(runArgs).toBeDefined();
      expect(runArgs).not.toContain('--add-host');
      expect(runArgs).not.toContain('host.docker.internal:host-gateway');
      expect(runArgs![runArgs!.indexOf('--network') + 1]).toBe(
        'gemini-cli-sandbox',
      );
    });

    describe('LXC sandbox', () => {
      const LXC_RUNNING = JSON.stringify([
        { name: 'gemini-sandbox', status: 'Running' },
      ]);
      const LXC_STOPPED = JSON.stringify([
        { name: 'gemini-sandbox', status: 'Stopped' },
      ]);

      beforeEach(() => {
        delete process.env['TEST_LXC_LIST_OUTPUT'];
      });

      it('should run lxc exec with correct args for a running container', async () => {
        process.env['TEST_LXC_LIST_OUTPUT'] = LXC_RUNNING;
        const config: SandboxConfig = createMockSandboxConfig({
          command: 'lxc',
          image: 'gemini-sandbox',
        });

        const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
          typeof spawn
        >;
        mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
          if (event === 'close') {
            setTimeout(() => cb(0), 10);
          }
          return mockSpawnProcess;
        });

        vi.mocked(spawn).mockImplementation((cmd) => {
          if (cmd === 'lxc') {
            return mockSpawnProcess;
          }
          return new EventEmitter() as unknown as ReturnType<typeof spawn>;
        });

        const promise = start_sandbox(config, [], undefined, ['arg1']);
        await expect(promise).resolves.toBe(0);

        expect(spawn).toHaveBeenCalledWith(
          'lxc',
          expect.arrayContaining(['exec', 'gemini-sandbox', '--cwd']),
          expect.objectContaining({ stdio: 'inherit' }),
        );
      });

      it("omits the project sandbox.bashrc from the LXC command for a workspace that isn't trusted", async () => {
        vi.stubEnv('TEST_LXC_LIST_OUTPUT', LXC_RUNNING);
        mockContainerSpawn();
        const config: SandboxConfig = createMockSandboxConfig({
          command: 'lxc',
          image: 'gemini-sandbox',
        });

        await expect(
          start_sandbox(config, [], createTrustConfig(false), CLI_ARGV),
        ).resolves.toBe(0);

        const command = findSpawnArgs('lxc', 'exec').at(-1);
        expect(command).not.toContain('sandbox.bashrc');
        expect(command).toContain('arg1');
        expect(writeToStderr).toHaveBeenCalledWith(SKIPPED_BASHRC_NOTICE);
      });

      it('passes the folder trust decision to the container', async () => {
        vi.stubEnv('TEST_LXC_LIST_OUTPUT', LXC_RUNNING);
        mockContainerSpawn();
        const config: SandboxConfig = createMockSandboxConfig({
          command: 'lxc',
          image: 'gemini-sandbox',
        });

        vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', 'true');
        await start_sandbox(config, [], undefined, CLI_ARGV);
        expect(getEnvFlags(findSpawnArgs('lxc', 'exec'))).toContain(
          'GEMINI_CLI_TRUST_WORKSPACE=true',
        );

        vi.mocked(spawn).mockClear();
        vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', '');
        await start_sandbox(config, [], undefined, CLI_ARGV);
        const envFlags = getEnvFlags(findSpawnArgs('lxc', 'exec'));
        expect(envFlags).toContain('SANDBOX=gemini-sandbox');
        expect(
          envFlags.filter((env) =>
            env.startsWith('GEMINI_CLI_TRUST_WORKSPACE'),
          ),
        ).toEqual([]);
      });

      it('passes GEMINI_RESTRICTED_MODE to the container', async () => {
        vi.stubEnv('TEST_LXC_LIST_OUTPUT', LXC_RUNNING);
        mockContainerSpawn();
        const config: SandboxConfig = createMockSandboxConfig({
          command: 'lxc',
          image: 'gemini-sandbox',
        });

        // Set on its own.
        vi.stubEnv('GEMINI_RESTRICTED_MODE', 'true');
        vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', '');
        await start_sandbox(config, [], undefined, CLI_ARGV);
        let envFlags = getEnvFlags(findSpawnArgs('lxc', 'exec'));
        expect(envFlags).toContain('GEMINI_RESTRICTED_MODE=true');
        expect(
          envFlags.filter((env) =>
            env.startsWith('GEMINI_CLI_TRUST_WORKSPACE'),
          ),
        ).toEqual([]);

        // Set together with a trust decision from the environment.
        vi.mocked(spawn).mockClear();
        vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', 'true');
        await start_sandbox(config, [], undefined, CLI_ARGV);
        envFlags = getEnvFlags(findSpawnArgs('lxc', 'exec'));
        expect(envFlags).toContain('GEMINI_RESTRICTED_MODE=true');
        expect(envFlags).toContain('GEMINI_CLI_TRUST_WORKSPACE=true');

        // Not set.
        vi.mocked(spawn).mockClear();
        vi.stubEnv('GEMINI_RESTRICTED_MODE', '');
        await start_sandbox(config, [], undefined, CLI_ARGV);
        envFlags = getEnvFlags(findSpawnArgs('lxc', 'exec'));
        expect(
          envFlags.filter((env) => env.startsWith('GEMINI_RESTRICTED_MODE')),
        ).toEqual([]);
      });

      it('should throw FatalSandboxError if lxc list fails', async () => {
        process.env['TEST_LXC_LIST_OUTPUT'] = 'throw';
        const config: SandboxConfig = createMockSandboxConfig({
          command: 'lxc',
          image: 'gemini-sandbox',
        });

        await expect(start_sandbox(config)).rejects.toThrow(
          /Failed to query LXC container/,
        );
      });

      it('should throw FatalSandboxError if container is not running', async () => {
        process.env['TEST_LXC_LIST_OUTPUT'] = LXC_STOPPED;
        const config: SandboxConfig = createMockSandboxConfig({
          command: 'lxc',
          image: 'gemini-sandbox',
        });

        await expect(start_sandbox(config)).rejects.toThrow(/is not running/);
      });

      it('should throw FatalSandboxError if container is not found in list', async () => {
        process.env['TEST_LXC_LIST_OUTPUT'] = '[]';
        const config: SandboxConfig = createMockSandboxConfig({
          command: 'lxc',
          image: 'gemini-sandbox',
        });

        await expect(start_sandbox(config)).rejects.toThrow(/not found/);
      });
    });
  });

  describe('gVisor (runsc)', () => {
    it('should use docker with --runtime=runsc on Linux', async () => {
      vi.mocked(os.platform).mockReturnValue('linux');
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'runsc',
        image: 'gemini-cli-sandbox',
      });

      // Mock image check
      interface MockProcessWithStdout extends EventEmitter {
        stdout: EventEmitter;
      }
      const mockImageCheckProcess = new EventEmitter() as MockProcessWithStdout;
      mockImageCheckProcess.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          mockImageCheckProcess.stdout.emit('data', Buffer.from('image-id'));
          mockImageCheckProcess.emit('close', 0);
        }, 1);
        return mockImageCheckProcess as unknown as ReturnType<typeof spawn>;
      });

      // Mock docker run
      const mockSpawnProcess = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      >;
      mockSpawnProcess.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return mockSpawnProcess;
      });
      vi.mocked(spawn).mockImplementationOnce(() => mockSpawnProcess);

      await start_sandbox(config, [], undefined, ['arg1']);

      // Verify docker (not runsc) is called for image check
      expect(spawn).toHaveBeenNthCalledWith(
        1,
        'docker',
        expect.arrayContaining(['images', '-q', 'gemini-cli-sandbox']),
      );

      // Verify docker run includes --runtime=runsc
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        'docker',
        expect.arrayContaining(['run', '--runtime=runsc']),
        expect.objectContaining({ stdio: 'inherit' }),
      );
    });
  });

  describe('IDE bridge', () => {
    const upstream = {
      port: '45678',
      authToken: 'host-only-token',
      workspacePaths: ['/test/project'],
    };

    interface MockProcessWithStdout extends EventEmitter {
      stdout: EventEmitter;
    }

    /** Mocks the image check and the container run, like the other tests. */
    function mockContainerRun() {
      const imageCheck = new EventEmitter() as MockProcessWithStdout;
      imageCheck.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          imageCheck.stdout.emit('data', Buffer.from('image-id'));
          imageCheck.emit('close', 0);
        }, 1);
        return imageCheck as unknown as ReturnType<typeof spawn>;
      });
      const container = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      > & { exitCode: number | null; signalCode: string | null };
      container.exitCode = null;
      container.signalCode = null;
      container.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return container;
      });
      vi.mocked(spawn).mockImplementationOnce(() => container);
      return container;
    }

    function containerArgs(): string[] {
      const call = vi
        .mocked(spawn)
        .mock.calls.find((c) => Array.isArray(c[1]) && c[1][0] === 'run');
      return (call?.[1] as string[]) ?? [];
    }

    beforeEach(() => {
      process.env['GEMINI_CLI_IDE_SERVER_PORT'] = '45678';
      process.env['GEMINI_CLI_IDE_AUTH_TOKEN'] = 'host-only-token';
      process.env['GEMINI_CLI_IDE_WORKSPACE_PATH'] = '/test/project';
      process.env['TERM_PROGRAM'] = 'vscode';
      vi.mocked(resolveIdeBridgeUpstream).mockResolvedValue(upstream);
      vi.mocked(IdeBridge.prototype.connectUpstream).mockResolvedValue(
        undefined,
      );
      vi.mocked(IdeBridge.prototype.attach).mockResolvedValue(undefined);
      vi.mocked(IdeBridge.prototype.stop).mockResolvedValue(undefined);
    });

    it('bridges the IDE connection over exec instead of forwarding the port or token', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      mockContainerRun();

      await start_sandbox(config);

      const args = containerArgs();
      const envs = args.filter((_, i) => args[i - 1] === '--env');
      // The companion's port and token stay on the host.
      expect(
        envs.some((e) => e.startsWith('GEMINI_CLI_IDE_SERVER_PORT=')),
      ).toBe(false);
      expect(envs.some((e) => e.startsWith('GEMINI_CLI_IDE_AUTH_TOKEN='))).toBe(
        false,
      );
      // The CLI inside reaches the bridge through its stdio transport.
      expect(envs).toContain('GEMINI_CLI_IDE_SERVER_STDIO_COMMAND=node');
      expect(envs).toContain(
        `GEMINI_CLI_IDE_SERVER_STDIO_ARGS=${JSON.stringify([
          `/home/node/.gemini/${IDE_BRIDGE_HELPER_FILENAME}`,
          'connect',
          IDE_BRIDGE_SOCKET_PATH,
        ])}`,
      );
      expect(envs).toContain('GEMINI_CLI_IDE_WORKSPACE_PATH=/test/project');
      expect(envs).toContain('TERM_PROGRAM=vscode');
      // The helper is delivered through the mounted sandbox temp directory.
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`${IDE_BRIDGE_HELPER_FILENAME}$`)),
        expect.stringContaining('gemini-ide-bridge'),
        { mode: 0o600 },
      );
      expect(IdeBridge).toHaveBeenCalledWith({
        upstream,
        helperPathInContainer: `/home/node/.gemini/${IDE_BRIDGE_HELPER_FILENAME}`,
        socketPathInContainer: IDE_BRIDGE_SOCKET_PATH,
      });
      expect(IdeBridge.prototype.connectUpstream).toHaveBeenCalled();
      const containerName = args[args.indexOf('--name') + 1];
      const attachOptions = vi.mocked(IdeBridge.prototype.attach).mock
        .calls[0]?.[0];
      // `<command> exec -i [--user uid:gid] <container>`; the bridge appends
      // the helper invocation itself.
      expect(attachOptions?.execCommand.slice(0, 3)).toEqual([
        'docker',
        'exec',
        '-i',
      ]);
      expect(attachOptions?.execCommand.at(-1)).toBe(containerName);
      expect(attachOptions?.isSandboxAlive()).toBe(true);
      expect(IdeBridge.prototype.stop).toHaveBeenCalled();
    });

    it('passes the mapped uid/gid to exec when the sandbox runs as the current user', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      process.env['SANDBOX_SET_UID_GID'] = 'true';
      mockedExecCommands.length = 0;
      mockContainerRun();

      await start_sandbox(config);

      const attachOptions = vi.mocked(IdeBridge.prototype.attach).mock
        .calls[0]?.[0];
      expect(attachOptions?.execCommand.slice(0, 5)).toEqual([
        'docker',
        'exec',
        '-i',
        '--user',
        '1000:1000',
      ]);
    });

    it('does not set the bridge up when the companion is unreachable from the host', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      vi.mocked(IdeBridge.prototype.connectUpstream).mockRejectedValue(
        new Error('ECONNREFUSED'),
      );
      mockContainerRun();

      await start_sandbox(config);

      const envs = containerArgs().filter(
        (a, i, all) => all[i - 1] === '--env',
      );
      expect(
        envs.some((e) => e.startsWith('GEMINI_CLI_IDE_SERVER_STDIO')),
      ).toBe(false);
      expect(
        envs.some((e) => e.startsWith('GEMINI_CLI_IDE_SERVER_PORT=')),
      ).toBe(false);
      expect(envs).toContain('TERM_PROGRAM=vscode');
      expect(IdeBridge.prototype.attach).not.toHaveBeenCalled();
    });

    it('does nothing IDE-specific when no companion is advertised', async () => {
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      vi.mocked(resolveIdeBridgeUpstream).mockResolvedValue(undefined);
      mockContainerRun();

      await start_sandbox(config);

      expect(IdeBridge).not.toHaveBeenCalled();
      const envs = containerArgs().filter(
        (a, i, all) => all[i - 1] === '--env',
      );
      expect(envs.some((e) => e.startsWith('GEMINI_CLI_IDE_SERVER_'))).toBe(
        false,
      );
    });
  });

  describe('Podman rootless user namespace mapping', () => {
    interface MockProcessWithStdout extends EventEmitter {
      stdout: EventEmitter;
    }

    function mockContainerRun() {
      const imageCheck = new EventEmitter() as MockProcessWithStdout;
      imageCheck.stdout = new EventEmitter();
      vi.mocked(spawn).mockImplementationOnce(() => {
        setTimeout(() => {
          imageCheck.stdout.emit('data', Buffer.from('image-id'));
          imageCheck.emit('close', 0);
        }, 1);
        return imageCheck as unknown as ReturnType<typeof spawn>;
      });
      const container = new EventEmitter() as unknown as ReturnType<
        typeof spawn
      > & { exitCode: number | null; signalCode: string | null };
      container.exitCode = null;
      container.signalCode = null;
      container.on = vi.fn().mockImplementation((event, cb) => {
        if (event === 'close') {
          setTimeout(() => cb(0), 10);
        }
        return container;
      });
      vi.mocked(spawn).mockImplementationOnce(() => container);
      return container;
    }

    function containerArgs(cmd = 'podman'): string[] {
      const call = vi
        .mocked(spawn)
        .mock.calls.find(
          (c) => c[0] === cmd && Array.isArray(c[1]) && c[1][0] === 'run',
        );
      return (call?.[1] as string[]) ?? [];
    }

    function podmanInfoResult(stdout: string) {
      return { stdout, stderr: '' };
    }

    /** Mirrors the error execFile reports when podman exits non-zero. */
    function podmanExitError(exitCode: number) {
      return Object.assign(new Error('Command failed: podman info'), {
        code: exitCode,
        killed: false,
        signal: null,
      });
    }

    beforeEach(() => {
      vi.stubEnv('SANDBOX_FLAGS', '');
      // Exercise the path where the sandbox runs as the host UID/GID.
      vi.stubEnv('SANDBOX_SET_UID_GID', 'true');
      vi.stubEnv('GEMINI_CLI_INTEGRATION_TEST', '');
      mockedPodmanExecFile.mockReset();
    });

    describe('isPodmanRootless', () => {
      it('returns true when Host.Security.Rootless is true', async () => {
        mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('true\n'));

        await expect(isPodmanRootless()).resolves.toBe(true);
        expect(mockedPodmanExecFile).toHaveBeenCalledTimes(1);
        expect(mockedPodmanExecFile).toHaveBeenCalledWith(
          'podman',
          ['info', '--format', '{{.Host.Security.Rootless}}'],
          expect.objectContaining({ encoding: 'utf-8' }),
        );
      });

      it('bounds podman info with a timeout', async () => {
        mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('true\n'));

        await isPodmanRootless();

        expect(mockedPodmanExecFile).toHaveBeenCalledWith(
          'podman',
          ['info', '--format', '{{.Host.Security.Rootless}}'],
          expect.objectContaining({
            timeout: expect.any(Number),
            killSignal: 'SIGKILL',
          }),
        );
      });

      it('returns false when Host.Security.Rootless is false without calling fallback', async () => {
        mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('false\n'));

        await expect(isPodmanRootless()).resolves.toBe(false);
        expect(mockedPodmanExecFile).toHaveBeenCalledTimes(1);
      });

      it('falls back to Host.ServiceIsRootless when Host.Security.Rootless is empty', async () => {
        mockedPodmanExecFile
          .mockResolvedValueOnce(podmanInfoResult('\n'))
          .mockResolvedValueOnce(podmanInfoResult('true\n'));

        await expect(isPodmanRootless()).resolves.toBe(true);
        expect(mockedPodmanExecFile).toHaveBeenNthCalledWith(
          1,
          'podman',
          ['info', '--format', '{{.Host.Security.Rootless}}'],
          expect.objectContaining({ encoding: 'utf-8' }),
        );
        expect(mockedPodmanExecFile).toHaveBeenNthCalledWith(
          2,
          'podman',
          ['info', '--format', '{{.Host.ServiceIsRootless}}'],
          expect.objectContaining({ encoding: 'utf-8' }),
        );
      });

      it('falls back to Host.ServiceIsRootless when Host.Security.Rootless is unsupported and fails', async () => {
        mockedPodmanExecFile
          .mockRejectedValueOnce(podmanExitError(125))
          .mockResolvedValueOnce(podmanInfoResult('true\n'));

        await expect(isPodmanRootless()).resolves.toBe(true);
        expect(mockedPodmanExecFile).toHaveBeenCalledTimes(2);
      });

      it('returns false when podman info fails with an error', async () => {
        mockedPodmanExecFile.mockRejectedValue(podmanExitError(125));

        await expect(isPodmanRootless()).resolves.toBe(false);
        // A generic failure may mean the property is unsupported, so the
        // fallback query is still attempted.
        expect(mockedPodmanExecFile).toHaveBeenCalledTimes(2);
      });

      it('stops without running the fallback query when podman is not installed', async () => {
        mockedPodmanExecFile.mockRejectedValue(
          Object.assign(new Error('spawn podman ENOENT'), { code: 'ENOENT' }),
        );

        await expect(isPodmanRootless()).resolves.toBe(false);
        expect(mockedPodmanExecFile).toHaveBeenCalledTimes(1);
      });

      it('stops without running the fallback query when podman info times out', async () => {
        // execFile reports a timeout by killing the process, so the error has
        // `killed: true` and no ETIMEDOUT code.
        mockedPodmanExecFile.mockRejectedValue(
          Object.assign(new Error('Command failed: podman info'), {
            code: null,
            killed: true,
            signal: 'SIGKILL',
          }),
        );

        await expect(isPodmanRootless()).resolves.toBe(false);
        expect(mockedPodmanExecFile).toHaveBeenCalledTimes(1);
      });
    });

    it('adds --userns=keep-id for rootless Podman when the sandbox runs as the host user', async () => {
      mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('true\n'));
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'podman',
        image: 'gemini-cli-sandbox',
      });
      mockContainerRun();

      await start_sandbox(config);

      const args = containerArgs('podman');
      expect(args).toEqual(
        expect.arrayContaining(['--user', 'root', '--userns=keep-id']),
      );
      // The flag must precede the image name to be parsed as a podman option.
      expect(args.indexOf('--userns=keep-id')).toBeLessThan(
        args.lastIndexOf('gemini-cli-sandbox'),
      );
      expect(mockedPodmanExecFile).toHaveBeenCalledWith(
        'podman',
        ['info', '--format', '{{.Host.Security.Rootless}}'],
        expect.objectContaining({ encoding: 'utf-8' }),
      );
    });

    it('does not add --userns=keep-id for integration test runs that stay as container root', async () => {
      vi.stubEnv('GEMINI_CLI_INTEGRATION_TEST', 'true');
      mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('true\n'));
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'podman',
        image: 'gemini-cli-sandbox',
      });
      mockContainerRun();

      await start_sandbox(config);

      const args = containerArgs('podman');
      expect(args).toEqual(expect.arrayContaining(['--user', 'root']));
      expect(args).not.toContain('--userns=keep-id');
      expect(mockedPodmanExecFile).not.toHaveBeenCalled();
    });

    it('does not add --userns=keep-id when host UID/GID mapping is disabled', async () => {
      vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
      mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('true\n'));
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'podman',
        image: 'gemini-cli-sandbox',
      });
      mockContainerRun();

      await start_sandbox(config);

      const args = containerArgs('podman');
      expect(args).not.toContain('--userns=keep-id');
      expect(mockedPodmanExecFile).not.toHaveBeenCalled();
    });

    it('does not add --userns=keep-id when running rootful Podman', async () => {
      mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('false\n'));
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'podman',
        image: 'gemini-cli-sandbox',
      });
      mockContainerRun();

      await start_sandbox(config);

      const args = containerArgs('podman');
      expect(args).not.toContain('--userns=keep-id');
    });

    it('preserves user-supplied --userns=host in SANDBOX_FLAGS without adding --userns=keep-id', async () => {
      vi.stubEnv('SANDBOX_FLAGS', '--userns=host');
      mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('true\n'));
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'podman',
        image: 'gemini-cli-sandbox',
      });
      mockContainerRun();

      await start_sandbox(config);

      const args = containerArgs('podman');
      expect(args).toContain('--userns=host');
      expect(args).not.toContain('--userns=keep-id');
      expect(mockedPodmanExecFile).not.toHaveBeenCalled();
    });

    it('preserves space-separated --userns keep-id in SANDBOX_FLAGS without duplicating --userns=keep-id', async () => {
      vi.stubEnv('SANDBOX_FLAGS', '--userns keep-id');
      mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('true\n'));
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'podman',
        image: 'gemini-cli-sandbox',
      });
      mockContainerRun();

      await start_sandbox(config);

      const args = containerArgs('podman');
      const usernsIdx = args.indexOf('--userns');
      expect(usernsIdx).toBeGreaterThan(-1);
      expect(args[usernsIdx + 1]).toBe('keep-id');
      expect(args).not.toContain('--userns=keep-id');
    });

    it('still adds --userns=keep-id for rootless Podman when SANDBOX_FLAGS has unrelated flags', async () => {
      vi.stubEnv('SANDBOX_FLAGS', '--security-opt label=disable');
      mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('true\n'));
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'podman',
        image: 'gemini-cli-sandbox',
      });
      mockContainerRun();

      await start_sandbox(config);

      const args = containerArgs('podman');
      expect(args).toEqual(
        expect.arrayContaining([
          '--security-opt',
          'label=disable',
          '--userns=keep-id',
        ]),
      );
    });

    it('does not invoke rootless check or add --userns=keep-id when runtime is docker', async () => {
      mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('true\n'));
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });
      mockContainerRun();

      await start_sandbox(config);

      const args = containerArgs('docker');
      expect(mockedPodmanExecFile).not.toHaveBeenCalled();
      expect(args).not.toContain('--userns=keep-id');
    });

    it('does not invoke rootless check or add --userns=keep-id when runtime is macOS seatbelt', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      mockedPodmanExecFile.mockResolvedValue(podmanInfoResult('true\n'));
      const config: SandboxConfig = createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });

      interface MockProcess extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }
      const mockSpawnProcess = new EventEmitter() as MockProcess;
      mockSpawnProcess.stdout = new EventEmitter();
      mockSpawnProcess.stderr = new EventEmitter();
      vi.mocked(spawn).mockReturnValue(
        mockSpawnProcess as unknown as ReturnType<typeof spawn>,
      );

      const promise = start_sandbox(config, [], undefined, ['arg1']);
      setTimeout(() => mockSpawnProcess.emit('close', 0), 10);
      await expect(promise).resolves.toBe(0);

      const spawnArgs = vi.mocked(spawn).mock.calls[0]?.[1] as string[];
      expect(mockedPodmanExecFile).not.toHaveBeenCalled();
      expect(spawnArgs).not.toContain('--userns=keep-id');
    });
  });

  describe('DEBUG environment variable handling', () => {
    const dockerConfig = (): SandboxConfig =>
      createMockSandboxConfig({
        command: 'docker',
        image: 'gemini-cli-sandbox',
      });

    const seatbeltConfig = (): SandboxConfig =>
      createMockSandboxConfig({
        command: 'sandbox-exec',
        image: 'some-image',
      });

    function createDebugConfig(debugMode: boolean): Config {
      return {
        getDebugMode: vi.fn().mockReturnValue(debugMode),
        getTargetDir: vi.fn().mockReturnValue(''),
        getWorkspaceContext: vi.fn().mockReturnValue({
          getDirectories: vi.fn().mockReturnValue([]),
        }),
        isTrustedFolder: vi.fn().mockReturnValue(false),
      } as unknown as Config;
    }

    function mockSeatbeltSpawn(onSpawn?: () => void) {
      vi.mocked(os.platform).mockReturnValue('darwin');
      vi.mocked(spawn).mockImplementationOnce(() => {
        onSpawn?.();
        const proc = new EventEmitter() as EventEmitter & {
          stdout: EventEmitter;
          stderr: EventEmitter;
        };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setTimeout(() => proc.emit('close', 0), 10);
        return proc as unknown as ReturnType<typeof spawn>;
      });
    }

    function mockDockerPullAndRun(pullStdout: string, onRunSpawn?: () => void) {
      interface MockProcessWithStreams extends EventEmitter {
        stdout: EventEmitter;
        stderr: EventEmitter;
      }

      // 1. Initial image check returns empty (missing locally)
      vi.mocked(spawn).mockImplementationOnce(() => {
        const proc = new EventEmitter() as MockProcessWithStreams;
        proc.stdout = new EventEmitter();
        setTimeout(() => proc.emit('close', 0), 1);
        return proc as unknown as ReturnType<typeof spawn>;
      });

      // 2. Pull emits stdout progress and succeeds
      vi.mocked(spawn).mockImplementationOnce(() => {
        const proc = new EventEmitter() as MockProcessWithStreams;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setTimeout(() => {
          proc.stdout.emit('data', Buffer.from(pullStdout));
          proc.emit('close', 0);
        }, 1);
        return proc as unknown as ReturnType<typeof spawn>;
      });

      // 3. Second image check finds pulled image
      vi.mocked(spawn).mockImplementationOnce(() => {
        const proc = new EventEmitter() as MockProcessWithStreams;
        proc.stdout = new EventEmitter();
        setTimeout(() => {
          proc.stdout.emit('data', Buffer.from('pulled-image-id'));
          proc.emit('close', 0);
        }, 1);
        return proc as unknown as ReturnType<typeof spawn>;
      });

      // 4. Container run
      vi.mocked(spawn).mockImplementationOnce(() => {
        onRunSpawn?.();
        const child = new EventEmitter() as unknown as ReturnType<typeof spawn>;
        child.on = vi.fn().mockImplementation((event, cb) => {
          if (event === 'close') {
            setTimeout(() => cb(0), 10);
          }
          return child;
        });
        return child;
      });
    }

    beforeEach(() => {
      vi.stubEnv('DEBUG', undefined);
      vi.stubEnv('DEBUG_PORT', undefined);
      vi.stubEnv('SANDBOX_PORTS', undefined);
    });

    it.each(['false', '0', '', 'no', 'express:*'])(
      'does not publish the debug port for Docker when DEBUG=%s',
      async (debugValue) => {
        vi.stubEnv('DEBUG', debugValue);
        mockContainerSpawn();

        await expect(
          start_sandbox(dockerConfig(), [], createDebugConfig(false), CLI_ARGV),
        ).resolves.toBe(0);

        const args = findSpawnArgs('docker', 'run');
        expect(args).not.toContain('--publish');
        expect(args).not.toContain('9229:9229');
      },
    );

    it('does not publish the debug port for Docker when DEBUG is unset', async () => {
      mockContainerSpawn();

      await expect(
        start_sandbox(dockerConfig(), [], createDebugConfig(false), CLI_ARGV),
      ).resolves.toBe(0);

      const args = findSpawnArgs('docker', 'run');
      expect(args).not.toContain('--publish');
      expect(args).not.toContain('9229:9229');
    });

    it.each(['true', '1'])(
      'publishes the debug port for Docker when DEBUG=%s',
      async (debugValue) => {
        vi.stubEnv('DEBUG', debugValue);
        mockContainerSpawn();

        await expect(
          start_sandbox(dockerConfig(), [], createDebugConfig(false), CLI_ARGV),
        ).resolves.toBe(0);

        const args = findSpawnArgs('docker', 'run');
        const publishIndex = args.indexOf('--publish');
        expect(publishIndex).toBeGreaterThan(-1);
        expect(args[publishIndex + 1]).toBe('9229:9229');
      },
    );

    it.each(['false', '0', '', 'no', 'express:*'])(
      'does not inject --inspect-brk for macOS Seatbelt when DEBUG=%s',
      async (debugValue) => {
        vi.stubEnv('DEBUG', debugValue);
        mockSeatbeltSpawn();

        await expect(
          start_sandbox(
            seatbeltConfig(),
            [],
            createDebugConfig(false),
            CLI_ARGV,
          ),
        ).resolves.toBe(0);

        const spawnArgs = vi.mocked(spawn).mock.calls[0]?.[1] as string[];
        const shCommand = spawnArgs[spawnArgs.indexOf('sh') + 2];
        expect(shCommand).not.toContain('--inspect-brk');
      },
    );

    it.each(['true', '1'])(
      'injects --inspect-brk for macOS Seatbelt when DEBUG=%s',
      async (debugValue) => {
        vi.stubEnv('DEBUG', debugValue);
        mockSeatbeltSpawn();

        await expect(
          start_sandbox(
            seatbeltConfig(),
            [],
            createDebugConfig(false),
            CLI_ARGV,
          ),
        ).resolves.toBe(0);

        const spawnArgs = vi.mocked(spawn).mock.calls[0]?.[1] as string[];
        const shCommand = spawnArgs[spawnArgs.indexOf('sh') + 2];
        expect(shCommand).toContain('--inspect-brk');
      },
    );

    it.each(['false', '0', ''])(
      'suppresses console.debug in ConsolePatcher when DEBUG=%s and cliConfig debugMode is false',
      async (debugValue) => {
        vi.stubEnv('DEBUG', debugValue);
        const consoleErrorSpy = vi
          .spyOn(console, 'error')
          .mockImplementation(() => {});
        try {
          mockSeatbeltSpawn(() => {
            // eslint-disable-next-line no-console
            console.debug('sandbox-debug-probe');
          });

          await expect(
            start_sandbox(
              seatbeltConfig(),
              [],
              createDebugConfig(false),
              CLI_ARGV,
            ),
          ).resolves.toBe(0);

          expect(consoleErrorSpy).not.toHaveBeenCalledWith(
            'sandbox-debug-probe',
          );
        } finally {
          consoleErrorSpy.mockRestore();
        }
      },
    );

    it.each(['true', '1'])(
      'forwards console.debug in ConsolePatcher when DEBUG=%s',
      async (debugValue) => {
        vi.stubEnv('DEBUG', debugValue);
        const consoleErrorSpy = vi
          .spyOn(console, 'error')
          .mockImplementation(() => {});
        try {
          mockSeatbeltSpawn(() => {
            // eslint-disable-next-line no-console
            console.debug('sandbox-debug-probe');
          });

          await expect(
            start_sandbox(
              seatbeltConfig(),
              [],
              createDebugConfig(false),
              CLI_ARGV,
            ),
          ).resolves.toBe(0);

          expect(consoleErrorSpy).toHaveBeenCalledWith('sandbox-debug-probe');
        } finally {
          consoleErrorSpy.mockRestore();
        }
      },
    );

    it.each(['false', '0', ''])(
      'does not log image pull stdout when DEBUG=%s and cliConfig debugMode is false',
      async (debugValue) => {
        vi.stubEnv('DEBUG', debugValue);
        const pullConfig = createMockSandboxConfig({
          command: 'docker',
          image: 'missing-image',
        });
        mockDockerPullAndRun('Status: Downloaded newer image\n');

        await expect(
          start_sandbox(pullConfig, [], createDebugConfig(false), CLI_ARGV),
        ).resolves.toBe(0);

        expect(debugLogger.log).not.toHaveBeenCalledWith(
          'Status: Downloaded newer image',
        );
      },
    );

    it.each(['true', '1'])(
      'logs image pull stdout when DEBUG=%s',
      async (debugValue) => {
        vi.stubEnv('DEBUG', debugValue);
        const pullConfig = createMockSandboxConfig({
          command: 'docker',
          image: 'missing-image',
        });
        mockDockerPullAndRun('Status: Downloaded newer image\n');

        await expect(
          start_sandbox(pullConfig, [], createDebugConfig(false), CLI_ARGV),
        ).resolves.toBe(0);

        expect(debugLogger.log).toHaveBeenCalledWith(
          'Status: Downloaded newer image',
        );
      },
    );

    it('keeps ConsolePatcher and pull logging enabled without publishing debug port when cliConfig.getDebugMode() is true and DEBUG=false', async () => {
      vi.stubEnv('DEBUG', 'false');
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      try {
        const pullConfig = createMockSandboxConfig({
          command: 'docker',
          image: 'missing-image',
        });
        mockDockerPullAndRun('Status: Downloaded newer image\n', () => {
          // eslint-disable-next-line no-console
          console.debug('sandbox-debug-probe');
        });

        await expect(
          start_sandbox(pullConfig, [], createDebugConfig(true), CLI_ARGV),
        ).resolves.toBe(0);

        expect(consoleErrorSpy).toHaveBeenCalledWith('sandbox-debug-probe');
        expect(debugLogger.log).toHaveBeenCalledWith(
          'Status: Downloaded newer image',
        );
        const args = findSpawnArgs('docker', 'run');
        expect(args).not.toContain('--publish');
        expect(args).not.toContain('9229:9229');
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });
  });
});
