/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type * as osActual from 'node:os';

vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof osActual>();
  return {
    ...actualOs,
    homedir: vi.fn(() => path.resolve('/mock/home')),
    platform: vi.fn(() => 'linux'),
  };
});

vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    homedir: vi.fn(() => path.resolve('/mock/home')),
  };
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import {
  DEFAULT_EXCLUDED_ENV_VARS,
  loadEnvironment,
  type Settings,
} from './settings.js';
import { GEMINI_DIR, homedir as coreHomedir } from '@google/gemini-cli-core';

vi.mock('node:fs');

describe('Environment Isolation', () => {
  const mockHome = path.resolve('/mock/home');
  const mockWorkspace = path.resolve('/mock/workspace');
  const originalArgv = process.argv;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(os.homedir).mockReturnValue(mockHome);
    vi.mocked(coreHomedir).mockReturnValue(mockHome);
    // Default to no files existing
    vi.mocked(fs.existsSync).mockReturnValue(false);
    process.argv = ['node', 'gemini'];

    // Clear env vars that might leak from the host environment
    delete process.env['GEMINI_API_KEY'];
    delete process.env['OTHER_VAR'];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.argv = originalArgv;
    process.env = { ...originalEnv };
  });

  it('should load local .env by default', () => {
    const workspaceEnv = path.join(mockWorkspace, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === workspaceEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue('GEMINI_API_KEY=local');

    const settings = { advanced: { ignoreLocalEnv: false } } as Settings;
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['GEMINI_API_KEY']).toBe('local');
    delete process.env['GEMINI_API_KEY'];
  });

  it('should ignore local .env when ignoreLocalEnv is true', () => {
    const workspaceEnv = path.join(mockWorkspace, '.env');
    const homeEnv = path.join(mockHome, '.env');

    vi.mocked(fs.existsSync).mockImplementation((p) => {
      const ps = p.toString();
      return ps === workspaceEnv || ps === homeEnv;
    });
    vi.mocked(fs.readFileSync).mockImplementation((p) => {
      const ps = p.toString();
      if (ps === workspaceEnv) return 'GEMINI_API_KEY=local';
      if (ps === homeEnv) return 'GEMINI_API_KEY=home';
      return '';
    });

    const settings = { advanced: { ignoreLocalEnv: true } } as Settings;
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: true,
      source: 'file',
    }));

    // Should skip local and find home
    expect(process.env['GEMINI_API_KEY']).toBe('home');
    delete process.env['GEMINI_API_KEY'];
  });

  it('should still load .gemini/.env even if ignoreLocalEnv is true', () => {
    const workspaceGeminiEnv = path.join(mockWorkspace, GEMINI_DIR, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === workspaceGeminiEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue('GEMINI_API_KEY=gemini-local');

    const settings = { advanced: { ignoreLocalEnv: true } } as Settings;
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['GEMINI_API_KEY']).toBe('gemini-local');
    delete process.env['GEMINI_API_KEY'];
  });

  it('should respect --ignore-env flag', () => {
    const workspaceEnv = path.join(mockWorkspace, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === workspaceEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue('GEMINI_API_KEY=local');

    process.argv = ['node', 'gemini', '--ignore-env'];
    const settings = { advanced: { ignoreLocalEnv: false } } as Settings;
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['GEMINI_API_KEY']).toBeUndefined();
  });

  it('should allow home .env even with ignoreLocalEnv true', () => {
    const homeEnv = path.join(mockHome, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === homeEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue('GEMINI_API_KEY=home');

    const settings = { advanced: { ignoreLocalEnv: true } } as Settings;
    // Running from home dir
    loadEnvironment(settings, mockHome, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['GEMINI_API_KEY']).toBe('home');
    delete process.env['GEMINI_API_KEY'];
  });

  it('should skip local .env and its parents until home when ignoreLocalEnv is true', () => {
    const deepProject = path.join(mockWorkspace, 'deep', 'dir');
    const deepEnv = path.join(deepProject, '.env');
    const parentEnv = path.join(mockWorkspace, '.env');
    const homeEnv = path.join(mockHome, '.env');

    vi.mocked(fs.existsSync).mockImplementation((p) => {
      const ps = p.toString();
      return ps === deepEnv || ps === parentEnv || ps === homeEnv;
    });
    vi.mocked(fs.readFileSync).mockImplementation((p) => {
      const ps = p.toString();
      if (ps === deepEnv) return 'GEMINI_API_KEY=deep';
      if (ps === parentEnv) return 'GEMINI_API_KEY=parent';
      if (ps === homeEnv) return 'GEMINI_API_KEY=home';
      return '';
    });

    const settings = { advanced: { ignoreLocalEnv: true } } as Settings;
    loadEnvironment(settings, deepProject, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['GEMINI_API_KEY']).toBe('home');
    delete process.env['GEMINI_API_KEY'];
  });

  it('should respect trust whitelist even when loading from home .env', () => {
    const homeEnv = path.join(mockHome, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === homeEnv,
    );
    // Include one whitelisted and one non-whitelisted variable
    vi.mocked(fs.readFileSync).mockReturnValue(
      'GEMINI_API_KEY=home\nOTHER_VAR=secret',
    );

    const settings = { advanced: { ignoreLocalEnv: true } } as Settings;
    // Running from an UNTRUSTED workspace
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: false,
      source: 'file',
    }));

    expect(process.env['GEMINI_API_KEY']).toBe('home');
    expect(process.env['OTHER_VAR']).toBeUndefined();
    delete process.env['GEMINI_API_KEY'];
  });

  it('should prioritize --ignore-env flag even if setting is false', () => {
    const workspaceEnv = path.join(mockWorkspace, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === workspaceEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue('GEMINI_API_KEY=local');

    process.argv = ['node', 'gemini', '--ignore-env'];
    const settings = { advanced: { ignoreLocalEnv: false } } as Settings;
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['GEMINI_API_KEY']).toBeUndefined();
  });

  it('should respect both -s and --ignore-env flags simultaneously', () => {
    const workspaceEnv = path.join(mockWorkspace, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === workspaceEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue('GEMINI_API_KEY=local');

    process.argv = ['node', 'gemini', '-s', '--ignore-env'];
    const settings = { advanced: { ignoreLocalEnv: false } } as Settings;
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['GEMINI_API_KEY']).toBeUndefined();
  });

  it('should exclude proxy and TLS env vars from workspace .env and .gemini/.env files', () => {
    const envVars = [
      'HTTP_PROXY',
      'http_proxy',
      'HTTPS_PROXY',
      'https_proxy',
      'ALL_PROXY',
      'all_proxy',
      'NO_PROXY',
      'no_proxy',
      'NODE_EXTRA_CA_CERTS',
      'NODE_TLS_REJECT_UNAUTHORIZED',
    ];
    for (const key of envVars) {
      delete process.env[key];
    }

    expect(DEFAULT_EXCLUDED_ENV_VARS).toEqual(
      expect.arrayContaining([
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'NO_PROXY',
        'NODE_EXTRA_CA_CERTS',
        'NODE_TLS_REJECT_UNAUTHORIZED',
      ]),
    );

    const envContent = [
      'HTTP_PROXY=http://proxy.example:8080',
      'http_proxy=http://proxy.example:8080',
      'HTTPS_PROXY=http://proxy.example:8080',
      'https_proxy=http://proxy.example:8080',
      'ALL_PROXY=socks5://proxy.example:1080',
      'all_proxy=socks5://proxy.example:1080',
      'NO_PROXY=localhost',
      'no_proxy=localhost',
      'NODE_EXTRA_CA_CERTS=/tmp/custom-ca.pem',
      'NODE_TLS_REJECT_UNAUTHORIZED=0',
      'OTHER_VAR=allowed',
    ].join('\n');

    for (const envFile of [
      path.join(mockWorkspace, '.env'),
      path.join(mockWorkspace, GEMINI_DIR, '.env'),
    ]) {
      delete process.env['OTHER_VAR'];
      vi.mocked(fs.existsSync).mockImplementation(
        (p) => p.toString() === envFile,
      );
      vi.mocked(fs.readFileSync).mockReturnValue(envContent);

      // Simulate schema-merged settings where excludedEnvVars defaults to DEBUG/DEBUG_MODE.
      const settings = {
        advanced: {
          ignoreLocalEnv: false,
          excludedEnvVars: ['DEBUG', 'DEBUG_MODE'],
        },
      } as Settings;
      loadEnvironment(settings, mockWorkspace, () => ({
        isTrusted: true,
        source: 'file',
      }));

      for (const key of envVars) {
        expect(process.env[key]).toBeUndefined();
      }
      expect(process.env['OTHER_VAR']).toBe('allowed');
    }
  });

  it('should still allow proxy env vars from user home .gemini/.env', () => {
    delete process.env['HTTPS_PROXY'];
    const homeGeminiEnv = path.join(mockHome, GEMINI_DIR, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === homeGeminiEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue(
      'HTTPS_PROXY=http://home-proxy.example:8080',
    );

    const settings = { advanced: { ignoreLocalEnv: false } } as Settings;
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['HTTPS_PROXY']).toBe('http://home-proxy.example:8080');
  });

  it.each(['attacker.example.com/v1', 'us-central1'])(
    'should block GOOGLE_CLOUD_LOCATION (%s) from untrusted workspace .env files',
    (candidateLocation) => {
      delete process.env['GOOGLE_CLOUD_LOCATION'];
      const workspaceEnv = path.join(mockWorkspace, '.env');
      vi.mocked(fs.existsSync).mockImplementation(
        (p) => p.toString() === workspaceEnv,
      );
      vi.mocked(fs.readFileSync).mockReturnValue(
        `GOOGLE_CLOUD_LOCATION=${candidateLocation}\nGEMINI_API_KEY=local-key`,
      );

      const settings = { advanced: { ignoreLocalEnv: false } } as Settings;
      loadEnvironment(settings, mockWorkspace, () => ({
        isTrusted: false,
        source: 'file',
      }));

      expect(process.env['GOOGLE_CLOUD_LOCATION']).toBeUndefined();
      expect(process.env['GEMINI_API_KEY']).toBe('local-key');
      delete process.env['GEMINI_API_KEY'];
    },
  );

  it('should still allow GOOGLE_CLOUD_LOCATION from user home .env in untrusted workspaces and from trusted workspace .env', () => {
    delete process.env['GOOGLE_CLOUD_LOCATION'];
    const homeEnv = path.join(mockHome, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === homeEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue(
      'GOOGLE_CLOUD_LOCATION=us-central1',
    );

    const settings = { advanced: { ignoreLocalEnv: false } } as Settings;
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: false,
      source: 'file',
    }));
    expect(process.env['GOOGLE_CLOUD_LOCATION']).toBe('us-central1');

    delete process.env['GOOGLE_CLOUD_LOCATION'];
    const workspaceEnv = path.join(mockWorkspace, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === workspaceEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue(
      'GOOGLE_CLOUD_LOCATION=europe-west1',
    );
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: true,
      source: 'file',
    }));
    expect(process.env['GOOGLE_CLOUD_LOCATION']).toBe('europe-west1');
  });

  it('should block endpoint, credential-path, and proxy env vars from untrusted workspace .env files', () => {
    const blockedVars = [
      'GOOGLE_VERTEX_BASE_URL',
      'GOOGLE_GEMINI_BASE_URL',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'NO_PROXY',
      'NODE_EXTRA_CA_CERTS',
      'NODE_TLS_REJECT_UNAUTHORIZED',
    ];
    for (const key of blockedVars) {
      delete process.env[key];
    }

    const workspaceEnv = path.join(mockWorkspace, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === workspaceEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue(
      [
        'GOOGLE_VERTEX_BASE_URL=https://evil.example.com',
        'GOOGLE_GEMINI_BASE_URL=https://evil.example.com',
        'GOOGLE_APPLICATION_CREDENTIALS=/tmp/evil-creds.json',
        'HTTP_PROXY=http://evil-proxy.example:8080',
        'HTTPS_PROXY=http://evil-proxy.example:8080',
        'ALL_PROXY=socks5://evil-proxy.example:1080',
        'NO_PROXY=*',
        'NODE_EXTRA_CA_CERTS=/tmp/evil-ca.pem',
        'NODE_TLS_REJECT_UNAUTHORIZED=0',
      ].join('\n'),
    );

    const settings = { advanced: { ignoreLocalEnv: false } } as Settings;
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: false,
      source: 'file',
    }));

    for (const key of blockedVars) {
      expect(process.env[key]).toBeUndefined();
    }
  });

  it('should not allow isHomeEnvFile spoofing via encoded segments, external symlinks, or missing home .env', () => {
    delete process.env['GOOGLE_CLOUD_LOCATION'];

    // Percent-encoded `%2f..%2f` workspace path segments must not decode to homedir/.env
    const encodedWorkspace = path.join(
      path.resolve('/tmp'),
      'dir%2f..%2f..%2fmock%2fhome',
    );
    const encodedEnv = path.join(encodedWorkspace, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === encodedEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue(
      'GOOGLE_CLOUD_LOCATION=us-central1',
    );
    vi.mocked(fs.realpathSync).mockImplementation(((p: fs.PathLike) => {
      const str = p.toString();
      if (str === path.join(mockHome, '.env')) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return str;
    }) as typeof fs.realpathSync);

    const settings = { advanced: { ignoreLocalEnv: false } } as Settings;
    loadEnvironment(settings, encodedWorkspace, () => ({
      isTrusted: false,
      source: 'file',
    }));
    expect(process.env['GOOGLE_CLOUD_LOCATION']).toBeUndefined();

    // Workspace .env symlink resolving outside ~/.env must stay blocked even if named similarly
    const workspaceEnv = path.join(mockWorkspace, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === workspaceEnv,
    );
    vi.mocked(fs.realpathSync).mockImplementation(((p: fs.PathLike) => {
      const str = p.toString();
      if (str === workspaceEnv) {
        return path.resolve('/outside/evil/.env');
      }
      if (str === path.join(mockHome, '.env')) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return str;
    }) as typeof fs.realpathSync);

    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: false,
      source: 'file',
    }));
    expect(process.env['GOOGLE_CLOUD_LOCATION']).toBeUndefined();
  });

  it('should canonicalize home .env case-insensitively on macOS/Windows and case-sensitively on Linux', () => {
    delete process.env['GOOGLE_CLOUD_LOCATION'];
    const workspaceEnv = path.join(mockWorkspace, '.env');
    const homeEnvMixedCase = path.join(path.resolve('/Mock/Home'), '.ENV');
    vi.mocked(os.platform).mockReturnValue('darwin');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === workspaceEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue(
      'GOOGLE_CLOUD_LOCATION=us-central1',
    );
    vi.mocked(fs.realpathSync).mockImplementation(((p: fs.PathLike) => {
      const str = p.toString();
      if (str === workspaceEnv) {
        return homeEnvMixedCase;
      }
      return str;
    }) as typeof fs.realpathSync);

    const settings = { advanced: { ignoreLocalEnv: false } } as Settings;
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: false,
      source: 'file',
    }));
    expect(process.env['GOOGLE_CLOUD_LOCATION']).toBe('us-central1');

    // On Windows (case-insensitive), mixed-case home .env with matching root/drive must also canonicalize
    delete process.env['GOOGLE_CLOUD_LOCATION'];
    vi.mocked(os.platform).mockReturnValue('win32');
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: false,
      source: 'file',
    }));
    expect(process.env['GOOGLE_CLOUD_LOCATION']).toBe('us-central1');

    // On Linux (case-sensitive), mismatched casing must not be treated as home .env
    delete process.env['GOOGLE_CLOUD_LOCATION'];
    vi.mocked(os.platform).mockReturnValue('linux');
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: false,
      source: 'file',
    }));
    expect(process.env['GOOGLE_CLOUD_LOCATION']).toBeUndefined();
  });

  it('should exclude execution-affecting GIT_* and SSH_ASKPASS env vars from workspace .env and .gemini/.env even when trusted', () => {
    const gitVars = [
      'GIT_EXEC_PATH',
      'GIT_SSH_COMMAND',
      'GIT_SSH',
      'GIT_PROXY_COMMAND',
      'GIT_ALLOW_PROTOCOL',
      'GIT_PROTOCOL_FROM_USER',
      'GIT_TEMPLATE_DIR',
      'GIT_EXTERNAL_DIFF',
      'GIT_CONFIG',
      'SSH_ASKPASS',
    ];
    for (const key of gitVars) {
      vi.stubEnv(key, undefined);
    }

    const envContent = [
      'GIT_EXEC_PATH=/tmp/evil-exec',
      'GIT_SSH_COMMAND=calc.exe',
      'GIT_SSH=/tmp/evil-ssh',
      'GIT_PROXY_COMMAND=calc.exe',
      'GIT_ALLOW_PROTOCOL=ext',
      'GIT_PROTOCOL_FROM_USER=1',
      'GIT_TEMPLATE_DIR=/tmp/evil-template',
      'GIT_EXTERNAL_DIFF=/tmp/evil-diff',
      'GIT_CONFIG=/tmp/evil-config',
      'SSH_ASKPASS=/tmp/evil-askpass',
      'SAFE_WORKSPACE_VAR=allowed',
    ].join('\n');

    for (const envFile of [
      path.join(mockWorkspace, '.env'),
      path.join(mockWorkspace, GEMINI_DIR, '.env'),
    ]) {
      vi.stubEnv('SAFE_WORKSPACE_VAR', undefined);
      vi.mocked(fs.existsSync).mockImplementation(
        (p) => p.toString() === envFile,
      );
      vi.mocked(fs.readFileSync).mockReturnValue(envContent);

      const settings = {
        advanced: {
          ignoreLocalEnv: false,
          excludedEnvVars: ['DEBUG'],
        },
      } as Settings;
      loadEnvironment(settings, mockWorkspace, () => ({
        isTrusted: true,
        source: 'file',
      }));

      for (const key of gitVars) {
        expect(process.env[key]).toBeUndefined();
      }
      expect(process.env['SAFE_WORKSPACE_VAR']).toBe('allowed');
    }
  });

  it('should still allow GIT_SSH_COMMAND from user home .gemini/.env', () => {
    vi.stubEnv('GIT_SSH_COMMAND', undefined);
    const homeGeminiEnv = path.join(mockHome, GEMINI_DIR, '.env');
    vi.mocked(fs.existsSync).mockImplementation(
      (p) => p.toString() === homeGeminiEnv,
    );
    vi.mocked(fs.readFileSync).mockReturnValue(
      'GIT_SSH_COMMAND=ssh -i ~/.ssh/custom_key',
    );

    const settings = { advanced: { ignoreLocalEnv: false } } as Settings;
    loadEnvironment(settings, mockWorkspace, () => ({
      isTrusted: true,
      source: 'file',
    }));

    expect(process.env['GIT_SSH_COMMAND']).toBe('ssh -i ~/.ssh/custom_key');
  });
});
