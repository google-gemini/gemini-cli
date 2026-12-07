/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getUserStartupWarnings } from './userStartupWarnings.js';
import * as os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  isFolderTrustEnabled,
  isWorkspaceTrusted,
} from '../config/trustedFolders.js';
import {
  getCompatibilityWarnings,
  WarningPriority,
} from '@google/gemini-cli-core';

// Mock os.homedir to control the home directory in tests
vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof os>();
  return {
    ...actualOs,
    homedir: vi.fn(() => actualOs.homedir()),
  };
});

vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    getCompatibilityWarnings: vi.fn().mockReturnValue([]),
    isHeadlessMode: vi.fn().mockReturnValue(false),
    WarningPriority: {
      Low: 'low',
      High: 'high',
    },
  };
});

vi.mock('../config/trustedFolders.js', () => ({
  isFolderTrustEnabled: vi.fn(),
  isWorkspaceTrusted: vi.fn(),
}));

describe('getUserStartupWarnings', () => {
  let testRootDir: string;
  let homeDir: string;

  beforeEach(async () => {
    testRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'warnings-test-'));
    homeDir = path.join(testRootDir, 'home');
    await fs.mkdir(homeDir, { recursive: true });
    vi.mocked(os.homedir).mockReturnValue(homeDir);
    vi.mocked(isFolderTrustEnabled).mockReturnValue(false);
    vi.mocked(isWorkspaceTrusted).mockReturnValue({
      isTrusted: false,
      source: undefined,
    });
    vi.mocked(getCompatibilityWarnings).mockReturnValue([]);
  });

  afterEach(async () => {
    await fs.rm(testRootDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('home directory check', () => {
    it('should return a warning when running in home directory', async () => {
      const warnings = await getUserStartupWarnings({}, homeDir);
      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: 'home-directory',
          message: expect.stringContaining(
            'Warning you are running Gemini CLI in your home directory',
          ),
          priority: WarningPriority.Low,
        }),
      );
    });

    it('should not return a warning when running in a project directory', async () => {
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir);
      const warnings = await getUserStartupWarnings({}, projectDir);
      expect(warnings.find((w) => w.id === 'home-directory')).toBeUndefined();
    });

    it('should not return a warning when showHomeDirectoryWarning is false', async () => {
      const warnings = await getUserStartupWarnings(
        { ui: { showHomeDirectoryWarning: false } },
        homeDir,
      );
      expect(warnings.find((w) => w.id === 'home-directory')).toBeUndefined();
    });

    it('should not return a warning when running in a subdirectory of home', async () => {
      const subDir = path.join(homeDir, 'projects', 'my-app');
      await fs.mkdir(subDir, { recursive: true });
      const warnings = await getUserStartupWarnings({}, subDir);
      expect(warnings.find((w) => w.id === 'home-directory')).toBeUndefined();
    });

    it('should not return a warning when home directory is a symlink and running in a subdirectory', async () => {
      const realHome = path.join(testRootDir, 'real-home');
      await fs.mkdir(realHome, { recursive: true });
      const symlinkedHome = path.join(testRootDir, 'symlinked-home');
      await fs.symlink(realHome, symlinkedHome);
      vi.mocked(os.homedir).mockReturnValue(symlinkedHome);

      const subDir = path.join(symlinkedHome, 'projects');
      await fs.mkdir(subDir, { recursive: true });
      const warnings = await getUserStartupWarnings({}, subDir);
      expect(warnings.find((w) => w.id === 'home-directory')).toBeUndefined();
    });

    it('should return a warning when home directory is a symlink and running in it', async () => {
      const realHome = path.join(testRootDir, 'real-home2');
      await fs.mkdir(realHome, { recursive: true });
      const symlinkedHome = path.join(testRootDir, 'symlinked-home2');
      await fs.symlink(realHome, symlinkedHome);
      vi.mocked(os.homedir).mockReturnValue(symlinkedHome);

      const warnings = await getUserStartupWarnings({}, symlinkedHome);
      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: 'home-directory',
          message: expect.stringContaining(
            'Warning you are running Gemini CLI in your home directory',
          ),
          priority: WarningPriority.Low,
        }),
      );
    });

    it('should not return a warning when GEMINI_CLI_HOME differs from os.homedir', async () => {
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir, { recursive: true });
      vi.stubEnv('GEMINI_CLI_HOME', projectDir);

      const warnings = await getUserStartupWarnings({}, projectDir);
      expect(warnings.find((w) => w.id === 'home-directory')).toBeUndefined();
    });

    it('should not return a warning when folder trust is enabled and workspace is trusted', async () => {
      vi.mocked(isFolderTrustEnabled).mockReturnValue(true);
      vi.mocked(isWorkspaceTrusted).mockReturnValue({
        isTrusted: true,
        source: 'file',
      });

      const warnings = await getUserStartupWarnings({}, homeDir);
      expect(warnings.find((w) => w.id === 'home-directory')).toBeUndefined();
    });
  });

  describe('root directory check', () => {
    it('should return a warning when running in a root directory', async () => {
      const rootDir = path.parse(testRootDir).root;
      const warnings = await getUserStartupWarnings({}, rootDir);
      expect(warnings).toContainEqual(
        expect.objectContaining({
          id: 'root-directory',
          message: expect.stringContaining('root directory'),
          priority: WarningPriority.High,
        }),
      );
    });

    it('should not return a warning when running in a non-root directory', async () => {
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir);
      const warnings = await getUserStartupWarnings({}, projectDir);
      expect(warnings.find((w) => w.id === 'root-directory')).toBeUndefined();
    });
  });

  describe('error handling', () => {
    it('should handle errors when checking directory', async () => {
      const nonExistentPath = path.join(testRootDir, 'non-existent');
      const warnings = await getUserStartupWarnings({}, nonExistentPath);
      const expectedMessage =
        'Could not verify the current directory due to a file system error.';
      expect(warnings).toEqual([
        expect.objectContaining({ message: expectedMessage }),
        expect.objectContaining({ message: expectedMessage }),
      ]);
    });
  });

  describe('folder trust check', () => {
    it('should throw FatalUntrustedWorkspaceError when untrusted in headless mode', async () => {
      const { isHeadlessMode, FatalUntrustedWorkspaceError } = await import(
        '@google/gemini-cli-core'
      );
      vi.mocked(isFolderTrustEnabled).mockReturnValue(true);
      vi.mocked(isWorkspaceTrusted).mockImplementation(() => {
        throw new FatalUntrustedWorkspaceError(
          'Gemini CLI is not running in a trusted directory',
        );
      });
      vi.mocked(isHeadlessMode).mockReturnValue(true);

      await expect(
        getUserStartupWarnings({}, testRootDir),
      ).rejects.toThrowError(FatalUntrustedWorkspaceError);
    });

    it('should not return a warning when trusted in headless mode', async () => {
      const { isHeadlessMode } = await import('@google/gemini-cli-core');
      vi.mocked(isFolderTrustEnabled).mockReturnValue(true);
      vi.mocked(isWorkspaceTrusted).mockReturnValue({
        isTrusted: true,
        source: 'file',
      });
      vi.mocked(isHeadlessMode).mockReturnValue(true);

      const warnings = await getUserStartupWarnings({}, testRootDir);
      expect(warnings.find((w) => w.id === 'folder-trust')).toBeUndefined();
    });

    it('should not return a warning when untrusted in interactive mode', async () => {
      const { isHeadlessMode } = await import('@google/gemini-cli-core');
      vi.mocked(isFolderTrustEnabled).mockReturnValue(true);
      vi.mocked(isWorkspaceTrusted).mockReturnValue({
        isTrusted: false,
        source: undefined,
      });
      vi.mocked(isHeadlessMode).mockReturnValue(false);

      const warnings = await getUserStartupWarnings({}, testRootDir);
      expect(warnings.find((w) => w.id === 'folder-trust')).toBeUndefined();
    });
  });

  describe('compatibility warnings', () => {
    it('should include compatibility warnings by default', async () => {
      const compWarning = {
        id: 'comp-1',
        message: 'Comp warning 1',
        priority: WarningPriority.High,
      };
      vi.mocked(getCompatibilityWarnings).mockReturnValue([compWarning]);
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir);

      const warnings = await getUserStartupWarnings({}, projectDir);
      expect(warnings).toContainEqual(compWarning);
    });

    it('should not include compatibility warnings when showCompatibilityWarnings is false', async () => {
      const compWarning = {
        id: 'comp-1',
        message: 'Comp warning 1',
        priority: WarningPriority.High,
      };
      vi.mocked(getCompatibilityWarnings).mockReturnValue([compWarning]);
      const projectDir = path.join(testRootDir, 'project');
      await fs.mkdir(projectDir);

      const warnings = await getUserStartupWarnings(
        { ui: { showCompatibilityWarnings: false } },
        projectDir,
      );
      expect(warnings).not.toContainEqual(compWarning);
    });

    it('should correctly pass isAlternateBuffer option to getCompatibilityWarnings', async () => {
      const projectDir = path.join(testRootDir, 'project-alt');
      await fs.mkdir(projectDir);

      await getUserStartupWarnings({}, projectDir, { isAlternateBuffer: true });
      expect(getCompatibilityWarnings).toHaveBeenCalledWith({
        isAlternateBuffer: true,
      });

      await getUserStartupWarnings({}, projectDir, {
        isAlternateBuffer: false,
      });
      expect(getCompatibilityWarnings).toHaveBeenCalledWith({
        isAlternateBuffer: false,
      });
    });

    it('should skip compatibility warnings when isInteractive is false while keeping non-UI warnings', async () => {
      const compWarning = {
        id: '256-color',
        message: 'Warning: 256-color support not detected.',
        priority: WarningPriority.High,
      };
      vi.mocked(getCompatibilityWarnings).mockReturnValue([compWarning]);
      const rootDir = path.parse(testRootDir).root;

      const warnings = await getUserStartupWarnings({}, rootDir, {
        isInteractive: false,
      });

      expect(getCompatibilityWarnings).not.toHaveBeenCalled();
      expect(warnings).not.toContainEqual(compWarning);
      expect(warnings.some((w) => w.id === 'root-directory')).toBe(true);
    });

    it('should include compatibility warnings when isInteractive is true', async () => {
      const compWarning = {
        id: '256-color',
        message: 'Warning: 256-color support not detected.',
        priority: WarningPriority.High,
      };
      vi.mocked(getCompatibilityWarnings).mockReturnValue([compWarning]);
      const projectDir = path.join(testRootDir, 'project-interactive');
      await fs.mkdir(projectDir);

      const warnings = await getUserStartupWarnings({}, projectDir, {
        isInteractive: true,
      });

      expect(getCompatibilityWarnings).toHaveBeenCalledTimes(1);
      expect(warnings).toContainEqual(compWarning);
    });
  });
});
