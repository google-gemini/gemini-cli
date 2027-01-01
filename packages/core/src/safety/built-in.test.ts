/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { AllowedPathChecker } from './built-in.js';
import { SafetyCheckDecision, type SafetyCheckInput } from './protocol.js';
import type { FunctionCall } from '@google/genai';

describe('AllowedPathChecker', () => {
  let checker: AllowedPathChecker;
  let testRootDir: string;
  let mockCwd: string;
  let mockWorkspaces: string[];

  beforeEach(async () => {
    checker = new AllowedPathChecker();
    testRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'safety-test-'));
    mockCwd = path.join(testRootDir, 'home', 'user', 'project');
    await fs.mkdir(mockCwd, { recursive: true });
    mockWorkspaces = [
      mockCwd,
      path.join(testRootDir, 'home', 'user', 'other-project'),
    ];
    await fs.mkdir(mockWorkspaces[1], { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(testRootDir, { recursive: true, force: true });
  });

  const createInput = (
    toolArgs: Record<string, unknown>,
    config?: Record<string, unknown>,
  ): SafetyCheckInput => ({
    protocolVersion: '1.0.0',
    toolCall: {
      name: 'test_tool',
      args: toolArgs,
    } as unknown as FunctionCall,
    context: {
      environment: {
        cwd: mockCwd,
        workspaces: mockWorkspaces,
      },
    },
    config,
  });

  it('should allow paths within CWD', async () => {
    const filePath = path.join(mockCwd, 'file.txt');
    await fs.writeFile(filePath, 'test content');
    const input = createInput({
      path: filePath,
    });
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.ALLOW);
  });

  it('should allow paths within workspace roots', async () => {
    const filePath = path.join(mockWorkspaces[1], 'data.json');
    await fs.writeFile(filePath, 'test content');
    const input = createInput({
      path: filePath,
    });
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.ALLOW);
  });

  it('should deny paths outside allowed areas', async () => {
    const outsidePath = path.join(testRootDir, 'etc', 'passwd');
    await fs.mkdir(path.dirname(outsidePath), { recursive: true });
    await fs.writeFile(outsidePath, 'secret');
    const input = createInput({ path: outsidePath });
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.DENY);
    expect(result.reason).toContain('outside of the allowed workspace');
  });

  it('should deny paths using ../ to escape', async () => {
    const secretPath = path.join(testRootDir, 'home', 'user', 'secret.txt');
    await fs.writeFile(secretPath, 'secret');
    const input = createInput({
      path: path.join(mockCwd, '..', 'secret.txt'),
    });
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.DENY);
  });

  it('should check multiple path arguments', async () => {
    const passwdPath = path.join(testRootDir, 'etc', 'passwd');
    await fs.mkdir(path.dirname(passwdPath), { recursive: true });
    await fs.writeFile(passwdPath, 'secret');
    const srcPath = path.join(mockCwd, 'src.txt');
    await fs.writeFile(srcPath, 'source content');

    const input = createInput({
      source: srcPath,
      destination: passwdPath,
    });
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.DENY);
    expect(result.reason).toContain(passwdPath);
  });

  it('should handle non-existent paths gracefully if they are inside allowed dir', async () => {
    const input = createInput({
      path: path.join(mockCwd, 'new-file.txt'),
    });
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.ALLOW);
  });

  it('should deny access if path contains a symlink pointing outside allowed directories', async () => {
    const symlinkPath = path.join(mockCwd, 'symlink');
    const targetPath = path.join(testRootDir, 'etc', 'passwd');
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, 'secret');

    // Create symlink: mockCwd/symlink -> targetPath
    await fs.symlink(targetPath, symlinkPath);

    const input = createInput({ path: symlinkPath });
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.DENY);
    expect(result.reason).toContain(
      'outside of the allowed workspace directories',
    );
  });

  it('should allow access if path contains a symlink pointing INSIDE allowed directories', async () => {
    const symlinkPath = path.join(mockCwd, 'symlink-inside');
    const realFilePath = path.join(mockCwd, 'real-file');
    await fs.writeFile(realFilePath, 'real content');

    // Create symlink: mockCwd/symlink-inside -> mockCwd/real-file
    await fs.symlink(realFilePath, symlinkPath);

    const input = createInput({ path: symlinkPath });
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.ALLOW);
  });

  it('should check explicitly included arguments', async () => {
    const outsidePath = path.join(testRootDir, 'etc', 'passwd');
    await fs.mkdir(path.dirname(outsidePath), { recursive: true });
    await fs.writeFile(outsidePath, 'secret');
    const input = createInput(
      { custom_arg: outsidePath },
      { included_args: ['custom_arg'] },
    );
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.DENY);
    expect(result.reason).toContain('outside of the allowed workspace');
  });

  it('should skip explicitly excluded arguments', async () => {
    const outsidePath = path.join(testRootDir, 'etc', 'passwd');
    await fs.mkdir(path.dirname(outsidePath), { recursive: true });
    await fs.writeFile(outsidePath, 'secret');
    // Normally 'path' would be checked, but we exclude it
    const input = createInput(
      { path: outsidePath },
      { excluded_args: ['path'] },
    );
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.ALLOW);
  });

  it('should handle both included and excluded arguments', async () => {
    const outsidePath = path.join(testRootDir, 'etc', 'passwd');
    await fs.mkdir(path.dirname(outsidePath), { recursive: true });
    await fs.writeFile(outsidePath, 'secret');
    const input = createInput(
      {
        path: outsidePath, // Excluded
        custom_arg: outsidePath, // Included
      },
      {
        excluded_args: ['path'],
        included_args: ['custom_arg'],
      },
    );
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.DENY);
    // Should be denied because of custom_arg, not path
    expect(result.reason).toContain(outsidePath);
  });

  it('should check nested path arguments', async () => {
    const outsidePath = path.join(testRootDir, 'etc', 'passwd');
    await fs.mkdir(path.dirname(outsidePath), { recursive: true });
    await fs.writeFile(outsidePath, 'secret');
    const input = createInput({
      nested: {
        path: outsidePath,
      },
    });
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.DENY);
    expect(result.reason).toContain(outsidePath);
    expect(result.reason).toContain('nested.path');
  });

  it('should support dot notation for included_args', async () => {
    const outsidePath = path.join(testRootDir, 'etc', 'passwd');
    await fs.mkdir(path.dirname(outsidePath), { recursive: true });
    await fs.writeFile(outsidePath, 'secret');
    const input = createInput(
      {
        nested: {
          custom: outsidePath,
        },
      },
      { included_args: ['nested.custom'] },
    );
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.DENY);
    expect(result.reason).toContain(outsidePath);
    expect(result.reason).toContain('nested.custom');
  });

  it('should support dot notation for excluded_args', async () => {
    const outsidePath = path.join(testRootDir, 'etc', 'passwd');
    await fs.mkdir(path.dirname(outsidePath), { recursive: true });
    await fs.writeFile(outsidePath, 'secret');
    const input = createInput(
      {
        nested: {
          path: outsidePath,
        },
      },
      { excluded_args: ['nested.path'] },
    );
    const result = await checker.check(input);
    expect(result.decision).toBe(SafetyCheckDecision.ALLOW);
  });

  describe('Security Regression: Case-Insensitive Blocklist & .vscode HITL', () => {
    it('should deny sensitive paths specified via NTFS 8.3 short names (SFNs), including standard and collision-based SFN formats.', async () => {
      const sfnPaths = [
        // Standard SFNs
        path.join(mockCwd, 'git~1', 'config'),
        path.join(mockCwd, 'GIT~1', 'config'),
        path.join(mockCwd, 'env~1'),
        path.join(mockCwd, 'ENV~1'),
        path.join(mockCwd, 'ENV~1.LOC'),
        path.join(mockCwd, 'env~1.loc'),
        path.join(mockCwd, 'node_m~1', 'package', 'index.js'),
        path.join(mockCwd, 'NODE_M~1', 'package', 'index.js'),
        // NTFS Collision-Based SFNs (e.g. first two characters followed by 4-digit hex hash and ~number)
        path.join(mockCwd, 'gi1a2b~1', 'config'),
        path.join(mockCwd, 'GI3F4E~2', 'config'),
        path.join(mockCwd, 'en9c8d~1'),
        path.join(mockCwd, 'EN2A1B~3'),
        path.join(mockCwd, 'en1a2b~1.pro'),
        path.join(mockCwd, 'no5c6d~1', 'package', 'index.js'),
        path.join(mockCwd, 'NO7A8B~2', 'package', 'index.js'),
      ];

      for (const p of sfnPaths) {
        const input = createInput({ path: p });
        const result = await checker.check(input);
        expect(result.decision).toBe(SafetyCheckDecision.DENY);
        expect(result.reason).toContain('Access to sensitive path');
      }
    });

    it('should deny sensitive paths like .git, .env, and node_modules case-insensitively, including Windows trailing character and NTFS ADS bypasses', async () => {
      const sensitivePaths = [
        path.join(mockCwd, '.git', 'config'),
        path.join(mockCwd, '.GIT', 'config'),
        path.join(mockCwd, '.Git', 'config'),
        path.join(mockCwd, '.env'),
        path.join(mockCwd, '.Env'),
        path.join(mockCwd, '.ENV'),
        path.join(mockCwd, '.env.local'),
        path.join(mockCwd, '.env.production'),
        path.join(mockCwd, 'node_modules', 'package', 'index.js'),
        path.join(mockCwd, 'NODE_MODULES', 'package', 'index.js'),
        // Windows trailing character bypasses
        path.join(mockCwd, '.git ', 'config'),
        path.join(mockCwd, '.git.', 'config'),
        path.join(mockCwd, '.env ', 'config'),
        path.join(mockCwd, '.env.', 'config'),
        path.join(mockCwd, 'node_modules ', 'package', 'index.js'),
        // NTFS Alternate Data Stream bypasses
        path.join(mockCwd, '.git::$DATA', 'config'),
        path.join(mockCwd, '.env::$DATA'),
        path.join(mockCwd, 'node_modules::$DATA', 'package', 'index.js'),
      ];

      for (const p of sensitivePaths) {
        const input = createInput({ path: p });
        const result = await checker.check(input);
        expect(result.decision).toBe(SafetyCheckDecision.DENY);
        expect(result.reason).toContain('Access to sensitive path');
      }
    });

    it('should allow safe environment templates like .env.example, .env.sample, .env.template, and .env.dist', async () => {
      const templatePaths = [
        path.join(mockCwd, '.env.example'),
        path.join(mockCwd, '.env.sample'),
        path.join(mockCwd, '.env.template'),
        path.join(mockCwd, '.env.dist'),
        path.join(mockCwd, 'subdir', '.env.example'),
      ];

      for (const p of templatePaths) {
        const input = createInput({ path: p });
        const result = await checker.check(input);
        expect(result.decision).toBe(SafetyCheckDecision.ALLOW);
      }
    });

    it('should require ASK_USER for .gemini configuration files inside workspace, but deny them if outside, including NTFS ADS bypasses and SFNs', async () => {
      const geminiPaths = [
        path.join(mockCwd, '.gemini', 'settings.json'),
        path.join(mockCwd, '.gemini', 'custom.toml'),
        path.join(mockCwd, '.gemini', 'config.yaml'),
        // Windows trailing character bypasses
        path.join(mockCwd, '.gemini ', 'settings.json'),
        path.join(mockCwd, '.gemini.', 'settings.json'),
        // NTFS Alternate Data Stream bypasses
        path.join(mockCwd, '.gemini::$DATA', 'settings.json'),
        // SFN formats (standard and collision-based)
        path.join(mockCwd, 'gemini~1', 'settings.json'),
        path.join(mockCwd, 'GEMINI~1', 'settings.json'),
        path.join(mockCwd, 'ge12ab~1', 'settings.json'),
        path.join(mockCwd, 'GE3F4E~2', 'settings.json'),
      ];

      for (const p of geminiPaths) {
        const input = createInput({ path: p });
        const result = await checker.check(input);
        expect(result.decision).toBe(SafetyCheckDecision.ASK_USER);
        expect(result.reason).toContain(
          'Modifying .gemini configuration files requires explicit user confirmation',
        );
      }

      // Verify that paths outside the workspace containing .gemini are strictly denied
      const outsideGeminiPaths = [
        path.join(testRootDir, 'outside', '.gemini', 'settings.json'),
        path.join(testRootDir, 'outside', '.GEMINI', 'settings.json'),
      ];

      for (const p of outsideGeminiPaths) {
        const input = createInput({ path: p });
        const result = await checker.check(input);
        expect(result.decision).toBe(SafetyCheckDecision.DENY);
        expect(result.reason).toContain('outside of the allowed workspace');
      }
    });

    it('should require ASK_USER for .vscode configuration files inside workspace, but deny them if outside, including NTFS ADS bypasses and SFNs', async () => {
      const vscodePaths = [
        path.join(mockCwd, '.vscode', 'settings.json'),
        path.join(mockCwd, '.vscode', 'settings.JSON'),
        path.join(mockCwd, '.VSCODE', 'settings.json'),
        path.join(mockCwd, '.vscode', 'launch.json'),
        // Windows trailing character bypasses
        path.join(mockCwd, '.vscode ', 'settings.json'),
        path.join(mockCwd, '.vscode.', 'settings.json'),
        // NTFS Alternate Data Stream bypasses
        path.join(mockCwd, '.vscode::$DATA', 'settings.json'),
        // SFN formats (standard and collision-based)
        path.join(mockCwd, 'vscode~1', 'settings.json'),
        path.join(mockCwd, 'VSCODE~1', 'settings.json'),
        path.join(mockCwd, 'vs12ab~1', 'settings.json'),
        path.join(mockCwd, 'VS3F4E~2', 'settings.json'),
      ];

      for (const p of vscodePaths) {
        const input = createInput({ path: p });
        const result = await checker.check(input);
        expect(result.decision).toBe(SafetyCheckDecision.ASK_USER);
        expect(result.reason).toContain(
          'Modifying .vscode configuration files requires explicit user confirmation',
        );
      }

      // Verify that paths outside the workspace containing .vscode are strictly denied
      const outsideVscodePaths = [
        path.join(testRootDir, 'outside', '.vscode', 'settings.json'),
        path.join(testRootDir, 'outside', '.VSCODE', 'settings.json'),
      ];

      for (const p of outsideVscodePaths) {
        const input = createInput({ path: p });
        const result = await checker.check(input);
        expect(result.decision).toBe(SafetyCheckDecision.DENY);
        expect(result.reason).toContain('outside of the allowed workspace');
      }
    });

    it('should validate array-valued path arguments, nested arrays, arrays of objects, and case-insensitive path keys', async () => {
      const outsidePath = path.join(testRootDir, 'etc', 'passwd');
      await fs.mkdir(path.dirname(outsidePath), { recursive: true });
      await fs.writeFile(outsidePath, 'secret');
      const envPath = path.join(mockCwd, '.env');
      await fs.writeFile(envPath, 'SECRET=1');

      const arrayPathsResult = await checker.check(
        createInput({ paths: [outsidePath] }),
      );
      expect(arrayPathsResult.decision).toBe(SafetyCheckDecision.DENY);
      expect(arrayPathsResult.reason).toContain('paths[0]');

      const arrayFilesResult = await checker.check(
        createInput({ files: [envPath] }),
      );
      expect(arrayFilesResult.decision).toBe(SafetyCheckDecision.DENY);
      expect(arrayFilesResult.reason).toContain('files[0]');

      const includedArrayResult = await checker.check(
        createInput(
          { include: [outsidePath] },
          { included_args: ['include'] },
        ),
      );
      expect(includedArrayResult.decision).toBe(SafetyCheckDecision.DENY);
      expect(includedArrayResult.reason).toContain('include[0]');

      const nestedArrayResult = await checker.check(
        createInput({ paths: [[outsidePath]] }),
      );
      expect(nestedArrayResult.decision).toBe(SafetyCheckDecision.DENY);
      expect(nestedArrayResult.reason).toContain('paths[0][0]');

      const objectArrayResult = await checker.check(
        createInput({ files: [{ targetPath: outsidePath }] }),
      );
      expect(objectArrayResult.decision).toBe(SafetyCheckDecision.DENY);
      expect(objectArrayResult.reason).toContain('files[0].targetPath');

      const camelCaseResult = await checker.check(
        createInput({ targetPath: outsidePath }),
      );
      expect(camelCaseResult.decision).toBe(SafetyCheckDecision.DENY);
      expect(camelCaseResult.reason).toContain('targetPath');

      const upperCaseResult = await checker.check(
        createInput({ SOURCE: outsidePath }),
      );
      expect(upperCaseResult.decision).toBe(SafetyCheckDecision.DENY);
      expect(upperCaseResult.reason).toContain('SOURCE');

      const nonPathArrayResult = await checker.check(
        createInput({ tags: [outsidePath] }),
      );
      expect(nonPathArrayResult.decision).toBe(SafetyCheckDecision.ALLOW);
    });

    it('should support index-stripped and bracket-normalized included_args and excluded_args patterns on arrays of objects', async () => {
      const outsidePath = path.join(testRootDir, 'etc', 'passwd');
      await fs.mkdir(path.dirname(outsidePath), { recursive: true });
      await fs.writeFile(outsidePath, 'secret');

      const excludedByStrippedKey = await checker.check(
        createInput(
          { files: [{ path: outsidePath }] },
          { excluded_args: ['files.path'] },
        ),
      );
      expect(excludedByStrippedKey.decision).toBe(SafetyCheckDecision.ALLOW);

      const excludedByBracketKey = await checker.check(
        createInput(
          { files: [{ path: outsidePath }] },
          { excluded_args: ['files[].path'] },
        ),
      );
      expect(excludedByBracketKey.decision).toBe(SafetyCheckDecision.ALLOW);

      const includedByStrippedKey = await checker.check(
        createInput(
          { items: [{ target: outsidePath }] },
          { included_args: ['items.target'] },
        ),
      );
      expect(includedByStrippedKey.decision).toBe(SafetyCheckDecision.DENY);
      expect(includedByStrippedKey.reason).toContain('items[0].target');

      const includedByArrayKey = await checker.check(
        createInput(
          { items: [{ target: outsidePath }] },
          { included_args: ['items'] },
        ),
      );
      expect(includedByArrayKey.decision).toBe(SafetyCheckDecision.DENY);
      expect(includedByArrayKey.reason).toContain('items[0].target');
    });

    it('should handle circular object and array arguments without throwing', async () => {
      const outsidePath = path.join(testRootDir, 'etc', 'passwd');
      await fs.mkdir(path.dirname(outsidePath), { recursive: true });
      await fs.writeFile(outsidePath, 'secret');
      const safeFile = path.join(mockCwd, 'src', 'index.ts');

      const circularSafe: Record<string, unknown> = { path: safeFile };
      circularSafe['self'] = circularSafe;
      const safeResult = await checker.check(createInput(circularSafe));
      expect(safeResult.decision).toBe(SafetyCheckDecision.ALLOW);

      const circularArr: unknown[] = [outsidePath];
      circularArr.push(circularArr);
      const denyResult = await checker.check(createInput({ paths: circularArr }));
      expect(denyResult.decision).toBe(SafetyCheckDecision.DENY);
      expect(denyResult.reason).toContain('paths[0]');
    });

    it('should prioritize DENY over ASK_USER regardless of argument order', async () => {
      const outsidePath = path.join(testRootDir, 'outside', 'secret.txt');
      await fs.mkdir(path.dirname(outsidePath), { recursive: true });
      await fs.writeFile(outsidePath, 'secret');
      const geminiSettings = path.join(mockCwd, '.gemini', 'settings.json');
      const vscodeSettings = path.join(mockCwd, '.vscode', 'settings.json');
      const gitConfig = path.join(mockCwd, '.git', 'config');
      const safeFile = path.join(mockCwd, 'src', 'index.ts');

      const geminiThenOutside = await checker.check(
        createInput({ source: geminiSettings, destination: outsidePath }),
      );
      expect(geminiThenOutside.decision).toBe(SafetyCheckDecision.DENY);
      expect(geminiThenOutside.reason).toContain(
        'outside of the allowed workspace',
      );

      const vscodeThenGit = await checker.check(
        createInput({ source: vscodeSettings, destination: gitConfig }),
      );
      expect(vscodeThenGit.decision).toBe(SafetyCheckDecision.DENY);
      expect(vscodeThenGit.reason).toContain('Access to sensitive path');

      const geminiThenSafe = await checker.check(
        createInput({ source: geminiSettings, destination: safeFile }),
      );
      expect(geminiThenSafe.decision).toBe(SafetyCheckDecision.ASK_USER);
      expect(geminiThenSafe.reason).toContain(
        'Modifying .gemini configuration files requires explicit user confirmation',
      );
    });
  });
});
