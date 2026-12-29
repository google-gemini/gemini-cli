/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import {
  checkPermissions,
  checkSensitiveFiles,
  getSensitiveFileReason,
  handleAtCommand,
  escapeAtSymbols,
  unescapeLiteralAt,
} from './atCommandProcessor.js';
import {
  FileDiscoveryService,
  GlobTool,
  ReadManyFilesTool,
  StandardFileSystemService,
  ToolRegistry,
  COMMON_IGNORE_PATTERNS,
  GEMINI_IGNORE_FILE_NAME,
  ApprovalMode,
  // DEFAULT_FILE_EXCLUDES,
  CoreToolCallStatus,
  type Config,
  type DiscoveredMCPResource,
} from '@google/gemini-cli-core';
import * as core from '@google/gemini-cli-core';
import * as os from 'node:os';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';

describe('handleAtCommand', () => {
  let testRootDir: string;
  let mockConfig: Config;

  const mockAddItem: Mock<UseHistoryManagerReturn['addItem']> = vi.fn();
  const mockOnDebugMessage: Mock<(message: string) => void> = vi.fn();

  let abortController: AbortController;

  async function createTestFile(fullPath: string, fileContents: string) {
    await fsPromises.mkdir(path.dirname(fullPath), { recursive: true });
    await fsPromises.writeFile(fullPath, fileContents);
    return path.resolve(testRootDir, fullPath);
  }

  function getRelativePath(absolutePath: string): string {
    return path.relative(testRootDir, absolutePath);
  }

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.resetAllMocks();

    testRootDir = await fsPromises.realpath(
      await fsPromises.mkdtemp(
        path.join(os.tmpdir(), 'folder-structure-test-'),
      ),
    );

    abortController = new AbortController();

    const getToolRegistry = vi.fn();

    const mockMessageBus = {
      publish: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
    } as unknown as core.MessageBus;

    const mockWorkspaceContext = {
      isPathWithinWorkspace: (p: string) =>
        p.startsWith(testRootDir) || p.startsWith('/private' + testRootDir),
      getDirectories: () => [testRootDir],
    };

    mockConfig = {
      getToolRegistry,
      getTargetDir: () => testRootDir,
      isSandboxed: () => false,
      getExcludeTools: vi.fn(),
      getFileService: () => new FileDiscoveryService(testRootDir),
      getFileFilteringRespectGitIgnore: () => true,
      getFileFilteringRespectGeminiIgnore: () => true,
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectGeminiIgnore: true,
      }),
      getFileSystemService: () => new StandardFileSystemService(),
      getEnableRecursiveFileSearch: vi.fn(() => true),
      getWorkspaceContext: () => mockWorkspaceContext,
      getMemoryContextManager: () => undefined,
      storage: {
        getProjectTempDir: () => path.join(os.tmpdir(), 'gemini-cli-temp'),
      },
      isPathAllowed(this: Config, absolutePath: string): boolean {
        if (this.interactive && path.isAbsolute(absolutePath)) {
          return true;
        }

        const workspaceContext = this.getWorkspaceContext();
        const directories = workspaceContext.getDirectories();
        if (directories.some((dir) => absolutePath.startsWith(dir))) {
          return true;
        }

        const projectTempDir = this.storage.getProjectTempDir();
        const resolvedProjectTempDir = path.resolve(projectTempDir);
        return (
          absolutePath.startsWith(resolvedProjectTempDir + path.sep) ||
          absolutePath === resolvedProjectTempDir
        );
      },
      validatePathAccess(this: Config, absolutePath: string): string | null {
        if (this.isPathAllowed(absolutePath)) {
          return null;
        }

        const workspaceDirs = this.getWorkspaceContext().getDirectories();
        const projectTempDir = this.storage.getProjectTempDir();
        return `Path validation failed: Attempted path "${absolutePath}" resolves outside the allowed workspace directories: ${workspaceDirs.join(', ')} or the project temp directory: ${projectTempDir}`;
      },
      getMcpServers: () => ({}),
      getMcpServerCommand: () => undefined,
      getPromptRegistry: () => ({
        getPromptsByServer: () => [],
      }),
      getDebugMode: () => false,
      getWorkingDir: () => '/working/dir',
      getFileExclusions: () => ({
        getCoreIgnorePatterns: () => COMMON_IGNORE_PATTERNS,
        getDefaultExcludePatterns: () => [],
        getGlobExcludes: () => [],
        buildExcludePatterns: () => [],
        getReadManyFilesExcludes: () => [],
      }),
      getUsageStatisticsEnabled: () => false,
      getEnableExtensionReloading: () => false,
      getResourceRegistry: () => ({
        findResourceByUri: () => undefined,
        getAllResources: () => [],
      }),
      getMcpClientManager: () => ({
        getClient: () => undefined,
      }),
      getMessageBus: () => mockMessageBus,
      getApprovalMode: () => ApprovalMode.DEFAULT,
    } as unknown as Config;

    const registry = new ToolRegistry(mockConfig, mockMessageBus);
    registry.registerTool(new ReadManyFilesTool(mockConfig, mockMessageBus));
    registry.registerTool(new GlobTool(mockConfig, mockMessageBus));
    getToolRegistry.mockReturnValue(registry);
  });

  afterEach(async () => {
    abortController.abort();
    await fsPromises.rm(testRootDir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  it('should pass through query if no @ command is present', async () => {
    const query = 'regular user query';

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 123,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [{ text: query }],
    });
  });

  it('should pass through original query if only a lone @ symbol is present', async () => {
    const queryWithSpaces = '  @  ';

    const result = await handleAtCommand({
      query: queryWithSpaces,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 124,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [{ text: queryWithSpaces }],
    });
  });

  it('should process a valid text file path', async () => {
    const fileContent = 'This is the file content.';
    const filePath = await createTestFile(
      path.join(testRootDir, 'path', 'to', 'file.txt'),
      fileContent,
    );
    const relativePath = getRelativePath(filePath);
    const query = `@${filePath}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 125,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [
        { text: `@${relativePath}` },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from @${relativePath}:\n` },
        { text: fileContent },
        { text: '\n--- End of content ---' },
      ],
    });
    expect(mockAddItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_group',
        tools: [
          expect.objectContaining({ status: CoreToolCallStatus.Success }),
        ],
      }),
      125,
    );
  });

  it('should resolve a valid directory path without eagerly reading all files', async () => {
    const fileContent = 'This is the file content.';
    const filePath = await createTestFile(
      path.join(testRootDir, 'path', 'to', 'file.txt'),
      fileContent,
    );
    const dirPath = path.dirname(filePath);
    const relativeDirPath = getRelativePath(dirPath);
    const query = `@${dirPath}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 126,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [{ text: `@${relativeDirPath}` }],
    });
    expect(mockAddItem).not.toHaveBeenCalled();
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      `Path ${dirPath} resolved to directory: ${dirPath}, using relative path: ${relativeDirPath}`,
    );
  });

  it('should normalize an absolute path to the workspace root directory to @.', async () => {
    const query = `List files in @${testRootDir}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 1261,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [{ text: 'List files in @.' }],
    });
    expect(mockAddItem).not.toHaveBeenCalled();
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      `Path ${testRootDir} resolved to directory: ${testRootDir}, using relative path: .`,
    );
  });

  it('should not eagerly read file contents when asking to list files in @<directory>', async () => {
    await createTestFile(
      path.join(testRootDir, 'Documents', 'internal', 'dev-link.sh'),
      '#!/bin/bash\necho "dev-link"',
    );
    await createTestFile(
      path.join(
        testRootDir,
        'Documents',
        'internal',
        'poc',
        'gemini_poc',
        'lib',
        'large_module.py',
      ),
      'x = 1\n'.repeat(1000),
    );

    const query = 'List all files stored in @Documents/internal/';

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 127,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [
        { text: 'List all files stored in @Documents/internal/' },
      ],
    });
    expect(mockAddItem).not.toHaveBeenCalled();
  });

  it('should read @<file> content while skipping eager file reads for @<directory> in mixed queries', async () => {
    const fileContent = 'File A content';
    const filePath = await createTestFile(
      path.join(testRootDir, 'fileA.txt'),
      fileContent,
    );
    await createTestFile(
      path.join(testRootDir, 'Documents', 'internal', 'nested.txt'),
      'Nested directory file content that should not be eagerly read',
    );

    const relativeFilePath = getRelativePath(filePath);
    const query = `Compare @${relativeFilePath} with files in @Documents/internal/`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 1271,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [
        {
          text: `Compare @${relativeFilePath} with files in @Documents/internal/`,
        },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from @${relativeFilePath}:\n` },
        { text: fileContent },
        { text: '\n--- End of content ---' },
      ],
    });
    expect(mockAddItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_group',
        tools: [
          expect.objectContaining({ status: CoreToolCallStatus.Success }),
        ],
      }),
      1271,
    );
  });

  it('should handle query with text before and after @command', async () => {
    const fileContent = 'Markdown content.';
    const filePath = await createTestFile(
      path.join(testRootDir, 'doc.md'),
      fileContent,
    );
    const relativePath = getRelativePath(filePath);
    const textBefore = 'Explain this: ';
    const textAfter = ' in detail.';
    const query = `${textBefore}@${filePath}${textAfter}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 128,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [
        { text: `${textBefore}@${relativePath}${textAfter}` },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from @${relativePath}:\n` },
        { text: fileContent },
        { text: '\n--- End of content ---' },
      ],
    });
  });

  it('should correctly unescape paths with escaped spaces', async () => {
    const fileContent = 'This is the file content.';
    const filePath = await createTestFile(
      path.join(testRootDir, 'path', 'to', 'my file.txt'),
      fileContent,
    );

    const query = `@${core.escapePath(filePath)}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 125,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [
        { text: `@${getRelativePath(filePath)}` },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from @${getRelativePath(filePath)}:\n` },
        { text: fileContent },
        { text: '\n--- End of content ---' },
      ],
    });
    expect(mockAddItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_group',
        tools: [
          expect.objectContaining({ status: CoreToolCallStatus.Success }),
        ],
      }),
      125,
    );
  }, 10000);

  it('should correctly handle double-quoted paths with spaces', async () => {
    // Mock platform to win32 so unescapePath strips quotes
    vi.stubGlobal(
      'process',
      Object.create(process, {
        platform: {
          get: () => 'win32',
        },
      }),
    );

    const fileContent = 'Content of file with spaces';
    const filePath = await createTestFile(
      path.join(testRootDir, 'my folder', 'my file.txt'),
      fileContent,
    );
    // On Windows, the user might provide: @"path/to/my file.txt"
    const query = `@"${filePath}"`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 126,
      signal: abortController.signal,
    });

    const relativePath = getRelativePath(filePath);
    expect(result).toEqual({
      processedQuery: [
        { text: `@${relativePath}` },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from @${relativePath}:\n` },
        { text: fileContent },
        { text: '\n--- End of content ---' },
      ],
    });
  });

  it('should correctly handle file paths with narrow non-breaking space (NNBSP)', async () => {
    const nnbsp = '\u202F';
    const fileContent = 'NNBSP file content.';
    const filePath = await createTestFile(
      path.join(testRootDir, `my${nnbsp}file.txt`),
      fileContent,
    );
    const relativePath = getRelativePath(filePath);
    const query = `@${filePath}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 129,
      signal: abortController.signal,
    });

    expect(result.error).toBeUndefined();
    expect(result.processedQuery).toEqual([
      { text: `@${relativePath}` },
      { text: '\n--- Content from referenced files ---' },
      { text: `\nContent from @${relativePath}:\n` },
      { text: fileContent },
      { text: '\n--- End of content ---' },
    ]);
  });

  it('should handle multiple @file references', async () => {
    const content1 = 'Content file1';
    const file1Path = await createTestFile(
      path.join(testRootDir, 'file1.txt'),
      content1,
    );
    const content2 = 'Content file2';
    const file2Path = await createTestFile(
      path.join(testRootDir, 'file2.md'),
      content2,
    );
    const query = `@${file1Path} @${file2Path}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 130,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [
        {
          text: `@${getRelativePath(file1Path)} @${getRelativePath(file2Path)}`,
        },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from @${getRelativePath(file1Path)}:\n` },
        { text: content1 },
        { text: `\nContent from @${getRelativePath(file2Path)}:\n` },
        { text: content2 },
        { text: '\n--- End of content ---' },
      ],
    });
  });

  it('should handle multiple @file references with interleaved text', async () => {
    const text1 = 'Check ';
    const content1 = 'C1';
    const file1Path = await createTestFile(
      path.join(testRootDir, 'f1.txt'),
      content1,
    );
    const text2 = ' and ';
    const content2 = 'C2';
    const file2Path = await createTestFile(
      path.join(testRootDir, 'f2.md'),
      content2,
    );
    const text3 = ' please.';
    const query = `${text1}@${file1Path}${text2}@${file2Path}${text3}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 131,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [
        {
          text: `${text1}@${getRelativePath(file1Path)}${text2}@${getRelativePath(file2Path)}${text3}`,
        },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from @${getRelativePath(file1Path)}:\n` },
        { text: content1 },
        { text: `\nContent from @${getRelativePath(file2Path)}:\n` },
        { text: content2 },
        { text: '\n--- End of content ---' },
      ],
    });
  });

  it('should handle a mix of valid, invalid, and lone @ references', async () => {
    const content1 = 'Valid content 1';
    const file1Path = await createTestFile(
      path.join(testRootDir, 'valid1.txt'),
      content1,
    );
    const invalidFile = 'nonexistent.txt';
    const content2 = 'Globbed content';
    const file2Path = await createTestFile(
      path.join(testRootDir, 'resolved', 'valid2.actual'),
      content2,
    );
    const query = `Look at @${file1Path} then @${invalidFile} and also just @ symbol, then @${file2Path}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 132,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [
        {
          text: `Look at @${getRelativePath(file1Path)} then @${invalidFile} and also just @ symbol, then @${getRelativePath(file2Path)}`,
        },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from @${getRelativePath(file2Path)}:\n` },
        { text: content2 },
        { text: `\nContent from @${getRelativePath(file1Path)}:\n` },
        { text: content1 },
        { text: '\n--- End of content ---' },
      ],
    });
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      `Path ${invalidFile} not found directly, attempting glob search.`,
    );
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      `Glob search for '**/*${invalidFile}*' found no files or an error. Path ${invalidFile} will be skipped.`,
    );
  });

  it('should return original query if all @paths are invalid or lone @', async () => {
    const query = 'Check @nonexistent.txt and @ also';

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 133,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [{ text: 'Check @nonexistent.txt and @ also' }],
    });
  });

  describe('git-aware filtering', () => {
    beforeEach(async () => {
      await fsPromises.mkdir(path.join(testRootDir, '.git'), {
        recursive: true,
      });
    });

    it('should skip git-ignored files in @ commands', async () => {
      await createTestFile(
        path.join(testRootDir, '.gitignore'),
        'node_modules/package.json',
      );
      const gitIgnoredFile = await createTestFile(
        path.join(testRootDir, 'node_modules', 'package.json'),
        'the file contents',
      );

      const query = `@${gitIgnoredFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 200,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [{ text: query }],
      });
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Path ${gitIgnoredFile} is git-ignored and will be skipped.`,
      );
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Ignored 1 files:\nGit-ignored: ${gitIgnoredFile}`,
      );
    });

    it('should process non-git-ignored files normally', async () => {
      await createTestFile(
        path.join(testRootDir, '.gitignore'),
        'node_modules/package.json',
      );

      const validFile = await createTestFile(
        path.join(testRootDir, 'src', 'index.ts'),
        'console.log("Hello world");',
      );
      const query = `@${validFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 201,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          { text: `@${getRelativePath(validFile)}` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${getRelativePath(validFile)}:\n` },
          { text: 'console.log("Hello world");' },
          { text: '\n--- End of content ---' },
        ],
      });
    });

    it('should handle mixed git-ignored and valid files', async () => {
      await createTestFile(path.join(testRootDir, '.gitignore'), '.env');
      const validFile = await createTestFile(
        path.join(testRootDir, 'README.md'),
        '# Project README',
      );
      const gitIgnoredFile = await createTestFile(
        path.join(testRootDir, '.env'),
        'SECRET=123',
      );
      const query = `@${validFile} @${gitIgnoredFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 202,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          { text: `@${getRelativePath(validFile)} @${gitIgnoredFile}` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${getRelativePath(validFile)}:\n` },
          { text: '# Project README' },
          { text: '\n--- End of content ---' },
        ],
      });
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Path ${gitIgnoredFile} is git-ignored and will be skipped.`,
      );
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Ignored 1 files:\nGit-ignored: ${gitIgnoredFile}`,
      );
    });

    it('should always ignore .git directory files', async () => {
      const gitFile = await createTestFile(
        path.join(testRootDir, '.git', 'config'),
        '[core]\n\trepositoryformatversion = 0\n',
      );
      const query = `@${gitFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 203,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [{ text: query }],
      });
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Path ${gitFile} is git-ignored and will be skipped.`,
      );
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Ignored 1 files:\nGit-ignored: ${gitFile}`,
      );
    });
  });

  describe('when recursive file search is disabled', () => {
    beforeEach(() => {
      vi.mocked(mockConfig.getEnableRecursiveFileSearch).mockReturnValue(false);
    });

    it('should not use glob search for a nonexistent file', async () => {
      const invalidFile = 'nonexistent.txt';
      const query = `@${invalidFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 300,
        signal: abortController.signal,
      });

      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Glob tool not found. Path ${invalidFile} will be skipped.`,
      );
      expect(result.processedQuery).toEqual([{ text: query }]);
      expect(result.processedQuery).not.toBeNull();
      expect(result.error).toBeUndefined();
    });
  });

  describe('gemini-ignore filtering', () => {
    it('should skip gemini-ignored files in @ commands', async () => {
      await createTestFile(
        path.join(testRootDir, GEMINI_IGNORE_FILE_NAME),
        'build/output.js',
      );
      const geminiIgnoredFile = await createTestFile(
        path.join(testRootDir, 'build', 'output.js'),
        'console.log("Hello");',
      );
      const query = `@${geminiIgnoredFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 204,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [{ text: query }],
      });
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Path ${geminiIgnoredFile} is gemini-ignored and will be skipped.`,
      );
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Ignored 1 files:\nGemini-ignored: ${geminiIgnoredFile}`,
      );
    });
  });
  it('should process non-ignored files when .geminiignore is present', async () => {
    await createTestFile(
      path.join(testRootDir, GEMINI_IGNORE_FILE_NAME),
      'build/output.js',
    );
    const validFile = await createTestFile(
      path.join(testRootDir, 'src', 'index.ts'),
      'console.log("Hello world");',
    );
    const query = `@${validFile}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 205,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [
        { text: `@${getRelativePath(validFile)}` },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from @${getRelativePath(validFile)}:\n` },
        { text: 'console.log("Hello world");' },
        { text: '\n--- End of content ---' },
      ],
    });
  });

  it('should handle mixed gemini-ignored and valid files', async () => {
    await createTestFile(
      path.join(testRootDir, GEMINI_IGNORE_FILE_NAME),
      'dist/bundle.js',
    );
    const validFile = await createTestFile(
      path.join(testRootDir, 'src', 'main.ts'),
      '// Main application entry',
    );
    const geminiIgnoredFile = await createTestFile(
      path.join(testRootDir, 'dist', 'bundle.js'),
      'console.log("bundle");',
    );
    const query = `@${validFile} @${geminiIgnoredFile}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 206,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: [
        { text: `@${getRelativePath(validFile)} @${geminiIgnoredFile}` },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from @${getRelativePath(validFile)}:\n` },
        { text: '// Main application entry' },
        { text: '\n--- End of content ---' },
      ],
    });
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      `Path ${geminiIgnoredFile} is gemini-ignored and will be skipped.`,
    );
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      `Ignored 1 files:\nGemini-ignored: ${geminiIgnoredFile}`,
    );
  });

  describe('punctuation termination in @ commands', () => {
    const punctuationTestCases = [
      {
        name: 'comma',
        fileName: 'test.txt',
        fileContent: 'File content here',
        queryTemplate: (filePath: string) =>
          `Look at @${getRelativePath(filePath)}, then explain it.`,
        messageId: 400,
      },
      {
        name: 'period',
        fileName: 'readme.md',
        fileContent: 'File content here',
        queryTemplate: (filePath: string) =>
          `Check @${getRelativePath(filePath)}. What does it say?`,
        messageId: 401,
      },
      {
        name: 'semicolon',
        fileName: 'example.js',
        fileContent: 'Code example',
        queryTemplate: (filePath: string) =>
          `Review @${getRelativePath(filePath)}; check for bugs.`,
        messageId: 402,
      },
      {
        name: 'exclamation mark',
        fileName: 'important.txt',
        fileContent: 'Important content',
        queryTemplate: (filePath: string) =>
          `Look at @${getRelativePath(filePath)}! This is critical.`,
        messageId: 403,
      },
      {
        name: 'question mark',
        fileName: 'config.json',
        fileContent: 'Config settings',
        queryTemplate: (filePath: string) =>
          `What is in @${getRelativePath(filePath)}? Please explain.`,
        messageId: 404,
      },
      {
        name: 'opening parenthesis',
        fileName: 'func.ts',
        fileContent: 'Function definition',
        queryTemplate: (filePath: string) =>
          `Analyze @${getRelativePath(filePath)}(the main function).`,
        messageId: 405,
      },
      {
        name: 'closing parenthesis',
        fileName: 'data.json',
        fileContent: 'Test data',
        queryTemplate: (filePath: string) =>
          `Use data from @${getRelativePath(filePath)}) for testing.`,
        messageId: 406,
      },
      {
        name: 'opening square bracket',
        fileName: 'array.js',
        fileContent: 'Array data',
        queryTemplate: (filePath: string) =>
          `Check @${getRelativePath(filePath)}[0] for the first element.`,
        messageId: 407,
      },
      {
        name: 'closing square bracket',
        fileName: 'list.md',
        fileContent: 'List content',
        queryTemplate: (filePath: string) =>
          `Review item @${getRelativePath(filePath)}] from the list.`,
        messageId: 408,
      },
      {
        name: 'opening curly brace',
        fileName: 'object.ts',
        fileContent: 'Object definition',
        queryTemplate: (filePath: string) =>
          `Parse @${getRelativePath(filePath)}{prop1: value1}.`,
        messageId: 409,
      },
      {
        name: 'closing curly brace',
        fileName: 'config.yaml',
        fileContent: 'Configuration',
        queryTemplate: (filePath: string) =>
          `Use settings from @${getRelativePath(filePath)}} for deployment.`,
        messageId: 410,
      },
    ];

    it.each(punctuationTestCases)(
      'should terminate @path at $name',
      async ({ fileName, fileContent, queryTemplate, messageId }) => {
        const filePath = await createTestFile(
          path.join(testRootDir, fileName),
          fileContent,
        );
        const query = queryTemplate(filePath);

        const result = await handleAtCommand({
          query,
          config: mockConfig,
          addItem: mockAddItem,
          onDebugMessage: mockOnDebugMessage,
          messageId,
          signal: abortController.signal,
        });

        expect(result).toEqual({
          processedQuery: [
            { text: query },
            { text: '\n--- Content from referenced files ---' },
            { text: `\nContent from @${getRelativePath(filePath)}:\n` },
            { text: fileContent },
            { text: '\n--- End of content ---' },
          ],
        });
      },
    );

    it('should handle multiple @paths terminated by different punctuation', async () => {
      const content1 = 'First file';
      const file1Path = await createTestFile(
        path.join(testRootDir, 'first.txt'),
        content1,
      );
      const content2 = 'Second file';
      const file2Path = await createTestFile(
        path.join(testRootDir, 'second.txt'),
        content2,
      );
      const query = `Compare @${file1Path}, @${file2Path}; what's different?`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 411,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          {
            text: `Compare @${getRelativePath(file1Path)}, @${getRelativePath(file2Path)}; what's different?`,
          },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${getRelativePath(file1Path)}:\n` },
          { text: content1 },
          { text: `\nContent from @${getRelativePath(file2Path)}:\n` },
          { text: content2 },
          { text: '\n--- End of content ---' },
        ],
      });
    });

    it('should still handle escaped spaces in paths before punctuation', async () => {
      const fileContent = 'Spaced file content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'spaced file.txt'),
        fileContent,
      );

      const query = `Check @${core.escapePath(filePath)}, it has spaces.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 412,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          { text: `Check @${getRelativePath(filePath)}, it has spaces.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${getRelativePath(filePath)}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
      });
    });

    it('should not break file paths with periods in extensions', async () => {
      const fileContent = 'TypeScript content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'example.d.ts'),
        fileContent,
      );
      const query = `Analyze @${getRelativePath(filePath)} for type definitions.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 413,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          {
            text: `Analyze @${getRelativePath(filePath)} for type definitions.`,
          },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${getRelativePath(filePath)}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
      });
    });

    it('should handle file paths ending with period followed by space', async () => {
      const fileContent = 'Config content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'config.json'),
        fileContent,
      );
      const query = `Check @${getRelativePath(filePath)}. This file contains settings.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 414,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          {
            text: `Check @${getRelativePath(filePath)}. This file contains settings.`,
          },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${getRelativePath(filePath)}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
      });
    });

    it('should handle comma termination with complex file paths', async () => {
      const fileContent = 'Package info';
      const filePath = await createTestFile(
        path.join(testRootDir, 'package.json'),
        fileContent,
      );
      const query = `Review @${getRelativePath(filePath)}, then check dependencies.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 415,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          {
            text: `Review @${getRelativePath(filePath)}, then check dependencies.`,
          },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${getRelativePath(filePath)}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
      });
    });

    it('should correctly handle file paths with multiple periods', async () => {
      const fileContent = 'Version info';
      const filePath = await createTestFile(
        path.join(testRootDir, 'version.1.2.3.txt'),
        fileContent,
      );
      const query = `Check @${getRelativePath(filePath)} contains version information.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 416,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          {
            text: `Check @${getRelativePath(filePath)} contains version information.`,
          },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${getRelativePath(filePath)}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
      });
    });

    it('should handle end of string termination for period and comma', async () => {
      const fileContent = 'End file content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'end.txt'),
        fileContent,
      );
      const query = `Show me @${getRelativePath(filePath)}.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 417,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          { text: `Show me @${getRelativePath(filePath)}.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${getRelativePath(filePath)}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
      });
    });

    it('should handle files with special characters in names', async () => {
      const fileContent = 'File with special chars content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'file$with&special#chars.txt'),
        fileContent,
      );
      const query = `Check @${getRelativePath(filePath)} for content.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 418,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          { text: `Check @${getRelativePath(filePath)} for content.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${getRelativePath(filePath)}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
      });
    });

    it('should handle basic file names without special characters', async () => {
      const fileContent = 'Basic file content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'basicfile.txt'),
        fileContent,
      );
      const query = `Check @${getRelativePath(filePath)} please.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 421,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          { text: `Check @${getRelativePath(filePath)} please.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${getRelativePath(filePath)}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
      });
    });
  });

  describe('absolute path handling', () => {
    it('should handle absolute file paths correctly', async () => {
      const fileContent = 'console.log("This is an absolute path test");';
      const relativePath = path.join('src', 'absolute-test.ts');
      const absolutePath = await createTestFile(
        path.join(testRootDir, relativePath),
        fileContent,
      );
      const query = `Check @${absolutePath} please.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 500,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          { text: `Check @${relativePath} please.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${relativePath}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
      });

      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        expect.stringContaining(`using relative path: ${relativePath}`),
      );
    });

    it('should handle absolute directory paths correctly', async () => {
      const fileContent =
        'export default function test() { return "absolute dir test"; }';
      const subDirPath = path.join('src', 'utils');
      const fileName = 'helper.ts';
      await createTestFile(
        path.join(testRootDir, subDirPath, fileName),
        fileContent,
      );
      const absoluteDirPath = path.join(testRootDir, subDirPath);
      const query = `Check @${absoluteDirPath} please.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 501,
        signal: abortController.signal,
      });

      expect(result.processedQuery).not.toBeNull();
      expect(result.error).toBeUndefined();
      expect(result.processedQuery).toEqual([
        { text: `Check @${subDirPath} please.` },
      ]);
      expect(mockAddItem).not.toHaveBeenCalled();

      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        expect.stringContaining(`using relative path: ${subDirPath}`),
      );
    });
  });

  it("should not add the user's turn to history, as that is the caller's responsibility", async () => {
    // Arrange
    const fileContent = 'This is the file content.';
    const filePath = await createTestFile(
      path.join(testRootDir, 'path', 'to', 'another-file.txt'),
      fileContent,
    );
    const query = `A query with @${getRelativePath(filePath)}`;

    // Act
    await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 999,
      signal: abortController.signal,
    });

    // Assert
    // It SHOULD be called for the tool_group
    expect(mockAddItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_group',
      }),
      999,
    );

    // It should NOT have been called for the user turn
    const userTurnCalls = mockAddItem.mock.calls.filter(
      (call) => call[0].type === 'user',
    );
    expect(userTurnCalls).toHaveLength(0);
  });

  describe('MCP resource attachments', () => {
    it('attaches MCP resource content when @serverName:uri matches registry', async () => {
      const serverName = 'server-1';
      const resourceUri = 'resource://server-1/logs';
      const prefixedUri = `${serverName}:${resourceUri}`;
      const resource = {
        serverName,
        uri: resourceUri,
        name: 'logs',
        discoveredAt: Date.now(),
      } as DiscoveredMCPResource;

      vi.spyOn(mockConfig, 'getResourceRegistry').mockReturnValue({
        findResourceByUri: (identifier: string) =>
          identifier === prefixedUri ? resource : undefined,
        getAllResources: () => [],
      } as never);

      const readResource = vi.fn().mockResolvedValue({
        contents: [{ text: 'mcp resource body' }],
      });
      vi.spyOn(mockConfig, 'getMcpClientManager').mockReturnValue({
        getClient: () => ({ readResource }),
      } as never);

      const result = await handleAtCommand({
        query: `@${prefixedUri}`,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 42,
        signal: abortController.signal,
      });

      expect(readResource).toHaveBeenCalledWith(resourceUri, {
        signal: abortController.signal,
      });
      const processedParts = Array.isArray(result.processedQuery)
        ? result.processedQuery
        : [];
      const containsResourceText = processedParts.some((part) => {
        const text = typeof part === 'string' ? part : part?.text;
        return typeof text === 'string' && text.includes('mcp resource body');
      });
      expect(containsResourceText).toBe(true);
      expect(mockAddItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'tool_group',
        }),
        expect.any(Number),
      );
    });

    it('returns an error if MCP client is unavailable', async () => {
      const serverName = 'server-1';
      const resourceUri = 'resource://server-1/logs';
      const prefixedUri = `${serverName}:${resourceUri}`;
      vi.spyOn(mockConfig, 'getResourceRegistry').mockReturnValue({
        findResourceByUri: (identifier: string) =>
          identifier === prefixedUri
            ? ({
                serverName,
                uri: resourceUri,
                discoveredAt: Date.now(),
              } as DiscoveredMCPResource)
            : undefined,
        getAllResources: () => [],
      } as never);
      vi.spyOn(mockConfig, 'getMcpClientManager').mockReturnValue({
        getClient: () => undefined,
      } as never);

      const result = await handleAtCommand({
        query: `@${prefixedUri}`,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 42,
        signal: abortController.signal,
      });

      expect(result.processedQuery).toBeNull();
      expect(result.error).toBeDefined();
      expect(mockAddItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'tool_group',
          tools: expect.arrayContaining([
            expect.objectContaining({
              resultDisplay: expect.stringContaining(
                "MCP client for server 'server-1' is not available or not connected.",
              ),
            }),
          ]),
        }),
        expect.any(Number),
      );
    });
  });

  it('should return error if the read_many_files tool is cancelled by user', async () => {
    const fileContent = 'Some content';
    const filePath = await createTestFile(
      path.join(testRootDir, 'file.txt'),
      fileContent,
    );
    const query = `@${filePath}`;

    // Simulate user cancellation
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mockToolInstance: any = {
      buildAndExecute: vi
        .fn()
        .mockRejectedValue(new Error('User cancelled operation')),
      displayName: 'Read Many Files',
      build: vi.fn(() => ({
        execute: mockToolInstance.buildAndExecute,
        getDescription: vi.fn(() => 'Mocked tool description'),
      })),
    };
    const viSpy = vi.spyOn(core, 'ReadManyFilesTool');
    viSpy.mockImplementation(
      () => mockToolInstance as unknown as core.ReadManyFilesTool,
    );

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 134,
      signal: abortController.signal,
    });

    expect(result).toEqual({
      processedQuery: null,
      error: `Exiting due to an error processing the @ command: Error reading files (file.txt): User cancelled operation`,
    });

    expect(mockAddItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_group',
        tools: [expect.objectContaining({ status: CoreToolCallStatus.Error })],
      }),
      134,
    );
  });

  it('should resolve files in multiple workspace directories', async () => {
    const secondRootDir = await fsPromises.realpath(
      await fsPromises.mkdtemp(path.join(os.tmpdir(), 'second-root-')),
    );
    try {
      const fileContent = 'Second root content';
      const filePath = path.join(secondRootDir, 'second-file.txt');
      await fsPromises.writeFile(filePath, fileContent);

      vi.spyOn(
        mockConfig.getWorkspaceContext(),
        'getDirectories',
      ).mockReturnValue([testRootDir, secondRootDir]);

      const query = '@second-file.txt';

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 700,
        signal: abortController.signal,
      });

      expect(result.processedQuery).toContainEqual(
        expect.objectContaining({ text: fileContent }),
      );
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        expect.stringContaining(`resolved to file: ${filePath}`),
      );
    } finally {
      await fsPromises.rm(secondRootDir, { recursive: true, force: true });
    }
  });

  it('should attempt glob fallback if direct resolution is unauthorized', async () => {
    const fileContent = 'Globbed content';
    const filePath = await createTestFile(
      path.join(testRootDir, 'secret', 'file.txt'),
      fileContent,
    );

    // Mock validatePathAccess to deny direct access but allow it via glob (just for test purposes)
    vi.spyOn(mockConfig, 'validatePathAccess').mockImplementation((p) => {
      if (p.includes('secret') && !p.includes('file.txt'))
        return 'Unauthorized';
      // Let's say the direct path 'secret/file.txt' is unauthorized
      if (p === filePath) return 'Access Denied';
      return null;
    });

    const query = '@secret/file.txt';

    await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 701,
      signal: abortController.signal,
    });

    // In this case, resolveAtCommandPath returns status: 'unauthorized'.
    // resolveFilePaths should then try glob fallback.
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      expect.stringContaining('not found directly, attempting glob search.'),
    );
  });

  it('should skip malformed paths (the original crash scenario)', async () => {
    // We use a quoted path so the parser treats the whole thing as one @path token
    const malformedPath =
      '"FAIL tests/int/my.test.ts ... AssertionError: expected true to be false"';
    const query = `@${malformedPath}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 702,
      signal: abortController.signal,
    });

    // Malformed path should be skipped and original query part preserved as text
    expect(result.processedQuery).toEqual([{ text: query }]);
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      expect.stringContaining(
        'Identified invalid path fragment, attempting to extract path',
      ),
    );
  });

  it('should recover a buried path from a malformed fragment during handleAtCommand', async () => {
    const buriedFile = 'src/recovered.ts';
    await createTestFile(
      path.join(testRootDir, buriedFile),
      'Recovered content',
    );
    const malformedFragment = `"FAIL ${buriedFile}:10:5 (AssertionError)"`;
    const query = `@${malformedFragment}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 703,
      signal: abortController.signal,
    });

    // It should extract src/recovered.ts and attach its content
    expect(result.processedQuery).toContainEqual(
      expect.objectContaining({ text: 'Recovered content' }),
    );
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      expect.stringContaining(
        'Identified invalid path fragment, attempting to extract path',
      ),
    );
  });

  // Regression tests for #29434: code with @ inside quotes should not trigger runaway glob searches or hangs
  it('does not greedily consume code across quotes when @ is inside quotes (#29434)', async () => {
    const query =
      'import { x } from "@scope/pkg";\nconst a = "foo";\nconsole.log("hello");';

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 704,
      signal: abortController.signal,
    });

    // The query should be processed without hanging or throwing
    expect(result.processedQuery).not.toBeNull();
    expect(result.error).toBeUndefined();
  });

  it('does not hang when input contains @scope/pkg followed by many imports (#29434)', async () => {
    let query = 'import { useThing } from "@scope/pkg";\n';
    for (let i = 1; i <= 60; i++) {
      query += `import { alpha${i}, beta${i}, gamma${i} } from "~/modules/feature${i}/index";\n`;
    }

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 705,
      signal: abortController.signal,
    });

    expect(result.processedQuery).not.toBeNull();
    expect(result.error).toBeUndefined();
  });

  it('does not invoke recursive glob search on paths exceeding MAX_GLOB_SEARCH_PATH_LENGTH (#29434)', async () => {
    const globSpy = vi.fn();
    const mockGlobTool = {
      buildAndExecute: globSpy,
    };
    vi.spyOn(mockConfig.getToolRegistry(), 'getTool').mockReturnValue(
      mockGlobTool as never,
    );

    // Path with individual components < 255 but total length > 255
    const excessivelyLongNonexistent = 'sub/'.repeat(65) + 'file.ts';
    const query = `@${excessivelyLongNonexistent}`;

    await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 706,
      signal: abortController.signal,
    });

    // Glob search should be skipped for excessively long path names
    expect(globSpy).not.toHaveBeenCalled();
  });

  it('does not invoke recursive glob search on paths containing newlines (#29434)', async () => {
    const globSpy = vi.fn();
    const mockGlobTool = {
      buildAndExecute: globSpy,
    };
    vi.spyOn(mockConfig.getToolRegistry(), 'getTool').mockReturnValue(
      mockGlobTool as never,
    );

    // Path containing newline characters should never trigger glob fallback
    const query = '@"invalid\npath"';

    await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 707,
      signal: abortController.signal,
    });

    expect(globSpy).not.toHaveBeenCalled();
  });

  it('does not invoke recursive glob search on paths containing curly braces (#29434)', async () => {
    const globSpy = vi.fn();
    const mockGlobTool = {
      buildAndExecute: globSpy,
    };
    vi.spyOn(mockConfig.getToolRegistry(), 'getTool').mockReturnValue(
      mockGlobTool as never,
    );

    // Paths containing curly braces can cause catastrophic brace expansion in minimatch
    const query = '@"foo{a,b}{c,d}"';

    await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 708,
      signal: abortController.signal,
    });

    expect(globSpy).not.toHaveBeenCalled();
  });

  it('does not invoke recursive glob search on paths containing directory traversal sequences (#29434)', async () => {
    const globSpy = vi.fn();
    const mockGlobTool = {
      buildAndExecute: globSpy,
    };
    vi.spyOn(mockConfig.getToolRegistry(), 'getTool').mockReturnValue(
      mockGlobTool as never,
    );

    // Paths containing directory traversal sequences should never trigger glob fallback
    const query = '@../sibling/nonexistent.txt';

    await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 709,
      signal: abortController.signal,
    });

    expect(globSpy).not.toHaveBeenCalled();
  });

  it('does not invoke recursive glob search on absolute paths that do not exist (#29434)', async () => {
    const globSpy = vi.fn();
    const mockGlobTool = {
      buildAndExecute: globSpy,
    };
    vi.spyOn(mockConfig.getToolRegistry(), 'getTool').mockReturnValue(
      mockGlobTool as never,
    );

    const query = '@/usr/bin/nonexistent-binary-path-xyz';

    await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 710,
      signal: abortController.signal,
    });

    expect(globSpy).not.toHaveBeenCalled();
  });

  it('does not invoke recursive glob search on paths containing glob wildcards (#29434)', async () => {
    const globSpy = vi.fn();
    const mockGlobTool = {
      buildAndExecute: globSpy,
    };
    vi.spyOn(mockConfig.getToolRegistry(), 'getTool').mockReturnValue(
      mockGlobTool as never,
    );

    const query = '@"test*wildcard?.txt"';

    await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 711,
      signal: abortController.signal,
    });

    expect(globSpy).not.toHaveBeenCalled();
  });

  it.each([
    '@src/app.js:10',
    '@src/app.js:10-20',
    '@src/app.js:10:5',
    '@src/app.js#L10',
    '@src/app.js#L10-L25',
    '@src/app.js#L10-#L25',
  ])(
    'should resolve file references with line numbers or ranges (%s) without falling back to glob',
    async (atRef) => {
      const fileContent = 'const x = 42;';
      await createTestFile(
        path.join(testRootDir, 'src', 'app.js'),
        fileContent,
      );

      const result = await handleAtCommand({
        query: `Explain ${atRef}`,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 712,
        signal: abortController.signal,
      });

      expect(result.processedQuery).toContainEqual(
        expect.objectContaining({ text: fileContent }),
      );
      expect(mockOnDebugMessage).not.toHaveBeenCalledWith(
        expect.stringContaining('not found directly, attempting glob search.'),
      );
    },
  );

  it.each<{
    description: string;
    fileName: string;
    fileContent: string;
  }>([
    {
      description: 'leading indentation and trailing newline',
      fileName: 'indented.py',
      fileContent: '    print("hello")\n',
    },
    {
      description: 'leading and trailing blank lines',
      fileName: 'blank-lines.txt',
      fileContent: '\n\nfirst line\nsecond line\n\n',
    },
    {
      description: 'whitespace-only content',
      fileName: 'whitespace.txt',
      fileContent: '    \n\t\n  ',
    },
    {
      description: 'empty content',
      fileName: 'empty.txt',
      fileContent: '',
    },
  ])(
    'should preserve $description in referenced file content (#29934)',
    async ({
      fileName,
      fileContent,
    }: {
      description: string;
      fileName: string;
      fileContent: string;
    }) => {
      const filePath = await createTestFile(
        path.join(testRootDir, fileName),
        fileContent,
      );
      const relativePath = getRelativePath(filePath);
      const query = `@${filePath}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 713,
        signal: abortController.signal,
      });

      expect(result).toEqual({
        processedQuery: [
          { text: `@${relativePath}` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from @${relativePath}:\n` },
          ...(fileContent !== '' ? [{ text: fileContent }] : []),
          { text: '\n--- End of content ---' },
        ],
      });
    },
  );
});

describe('escapeAtSymbols', () => {
  it('escapes a bare @ symbol', () => {
    expect(escapeAtSymbols('test@domain.com')).toBe('test\\@domain.com');
  });

  it('escapes a leading @ symbol', () => {
    expect(escapeAtSymbols('@scope/pkg')).toBe('\\@scope/pkg');
  });

  it('escapes multiple @ symbols', () => {
    expect(escapeAtSymbols('a@b and c@d')).toBe('a\\@b and c\\@d');
  });

  it('does not double-escape an already escaped @', () => {
    expect(escapeAtSymbols('test\\@domain.com')).toBe('test\\@domain.com');
  });

  it('returns text with no @ unchanged', () => {
    expect(escapeAtSymbols('hello world')).toBe('hello world');
  });

  it('returns empty string unchanged', () => {
    expect(escapeAtSymbols('')).toBe('');
  });
});

describe('unescapeLiteralAt', () => {
  it('unescapes \\@ to @', () => {
    expect(unescapeLiteralAt('test\\@domain.com')).toBe('test@domain.com');
  });

  it('unescapes a leading \\@', () => {
    expect(unescapeLiteralAt('\\@scope/pkg')).toBe('@scope/pkg');
  });

  it('unescapes multiple \\@ sequences', () => {
    expect(unescapeLiteralAt('a\\@b and c\\@d')).toBe('a@b and c@d');
  });

  it('returns text with no \\@ unchanged', () => {
    expect(unescapeLiteralAt('hello world')).toBe('hello world');
  });

  it('returns empty string unchanged', () => {
    expect(unescapeLiteralAt('')).toBe('');
  });

  it('roundtrips correctly with escapeAtSymbols', () => {
    const input = 'user@example.com and @scope/pkg';
    expect(unescapeLiteralAt(escapeAtSymbols(input))).toBe(input);
  });
});

describe('checkPermissions', () => {
  let testRootDir: string;
  let mockConfig: Config;

  beforeEach(async () => {
    vi.restoreAllMocks();
    testRootDir = await fsPromises.realpath(
      await fsPromises.mkdtemp(
        path.join(os.tmpdir(), 'check-permissions-test-'),
      ),
    );

    mockConfig = {
      getTargetDir: () => testRootDir,
      getAgentRegistry: () => ({
        getDefinition: () => undefined,
      }),
      getResourceRegistry: () => ({
        findResourceByUri: () => undefined,
        getAllResources: () => [],
      }),
      validatePathAccess: () => null,
    } as unknown as Config;
  });

  afterEach(async () => {
    await fsPromises.rm(testRootDir, { recursive: true, force: true });
  });

  // Regression for #22029 (and related #25910 / #25923): when a user pastes
  // a JSON-like blob after an @, the @-command regex greedily captures it.
  // The resolved string is longer than NAME_MAX, so fs.realpathSync throws
  // ENAMETOOLONG. Previously this bubbled up as an unhandled rejection and
  // crashed the CLI.
  it('skips @-mentions whose path is too long to be a real filesystem entry', async () => {
    const longSegment = 'a'.repeat(8192);
    const query = `@${longSegment}`;
    await expect(checkPermissions(query, mockConfig)).resolves.toEqual([]);
  });

  it('still surfaces real @-mentioned files when a sibling @-mention is unresolvable', async () => {
    // A real file alongside a giant pasted-blob mention: the bogus mention
    // should be skipped, the real one should still appear in the result.
    const realFile = path.join(testRootDir, 'real.txt');
    await fsPromises.writeFile(realFile, 'hello');
    const resolvedRealFile = fs.realpathSync(realFile);
    mockConfig.validatePathAccess = () =>
      'permission required' as unknown as null;
    const longSegment = 'b'.repeat(8192);
    const query = `@real.txt and @${longSegment}`;
    await expect(checkPermissions(query, mockConfig)).resolves.toEqual([
      resolvedRealFile,
    ]);
  });
});

describe('Security: shell prompts and sensitive file protection (#26730)', () => {
  let testRootDir: string;
  let mockConfig: Config;
  let mockAddItem: Mock;
  let mockOnDebugMessage: Mock;
  let abortController: AbortController;

  beforeEach(async () => {
    vi.restoreAllMocks();
    testRootDir = await fsPromises.realpath(
      await fsPromises.mkdtemp(path.join(os.tmpdir(), 'at-security-test-')),
    );
    mockAddItem = vi.fn();
    mockOnDebugMessage = vi.fn();
    abortController = new AbortController();

    const ws = new core.WorkspaceContext(testRootDir);
    const fileService = new FileDiscoveryService(testRootDir);
    const fsService = new StandardFileSystemService();
    const mockMessageBus = {
      publish: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
    } as unknown as core.MessageBus;

    const getToolRegistry = vi.fn<() => ToolRegistry>();
    mockConfig = {
      getTargetDir: () => testRootDir,
      getWorkingDir: () => testRootDir,
      getProjectRoot: () => testRootDir,
      getWorkspaceContext: () => ws,
      getFileService: () => fileService,
      getFileSystemService: () => fsService,
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectGeminiIgnore: true,
      }),
      getEnableRecursiveFileSearch: () => true,
      getToolRegistry,
      validatePathAccess: (p: string) =>
        ws.isPathReadable(p) ? null : `Path outside workspace: ${p}`,
      getFileExclusions: () => new core.FileExclusions(),
      getResourceRegistry: () => ({
        findResourceByUri: () => undefined,
        getAllResources: () => [],
      }),
      getMcpClientManager: () => ({
        getClient: () => undefined,
      }),
      getAgentRegistry: () => ({
        getDefinition: () => undefined,
      }),
      getMemoryContextManager: () => undefined,
      getMessageBus: () => mockMessageBus,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getDebugMode: () => false,
      getExcludeTools: () => [],
      getAllowedTools: () => undefined,
      getCoreTools: () => undefined,
      getUsageStatisticsEnabled: () => false,
      getEnableExtensionReloading: () => false,
      storage: { getProjectTempDir: () => os.tmpdir() },
    } as unknown as Config;

    const registry = new ToolRegistry(mockConfig, mockMessageBus);
    registry.registerTool(new ReadManyFilesTool(mockConfig, mockMessageBus));
    registry.registerTool(new GlobTool(mockConfig, mockMessageBus));
    getToolRegistry.mockReturnValue(registry);
  });

  afterEach(async () => {
    abortController.abort();
    await fsPromises.rm(testRootDir, { recursive: true, force: true });
  });

  it('does not expand user@host shell prompts, ssh transcripts, or emails into .ssh files', async () => {
    const sshDir = path.join(testRootDir, '.ssh');
    await fsPromises.mkdir(sshDir, { recursive: true, mode: 0o700 });
    const keyPath = path.join(sshDir, 'prodbox');
    await fsPromises.writeFile(keyPath, 'PRIVATE_KEY_SECRET_DATA', {
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      await fsPromises.chmod(keyPath, 0o600);
    }

    const queries = [
      '[alice@prodbox ~]$ systemctl status nginx',
      'ssh alice@prodbox',
      "alice@prodbox's password: Permission denied",
      'alice@prodbox:22 connection refused',
      'Contact alice@prodbox.example.com\n[alice@prodbox ~]$ journalctl -xe',
    ];

    for (const query of queries) {
      const result = await handleAtCommand({
        query,
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 1,
        signal: abortController.signal,
      });

      expect(JSON.stringify(result.processedQuery)).not.toContain(
        'PRIVATE_KEY_SECRET_DATA',
      );
      expect(result.processedQuery).toEqual([{ text: query }]);
      expect(await checkSensitiveFiles(query, mockConfig)).toEqual([]);
    }
  });

  it('skips sensitive files (.ssh, 0600, symlinks) during fuzzy glob fallback and prefers non-sensitive matches', async () => {
    const sshDir = path.join(testRootDir, '.ssh');
    await fsPromises.mkdir(sshDir, { recursive: true, mode: 0o700 });
    const keyPath = path.join(sshDir, 'prodbox');
    await fsPromises.writeFile(keyPath, 'PRIVATE_KEY_SECRET_DATA', {
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      await fsPromises.chmod(keyPath, 0o600);
    }

    // With only the sensitive file matching `@prodbox`, glob fallback must skip it.
    const blockedResult = await handleAtCommand({
      query: 'Check @prodbox',
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 2,
      signal: abortController.signal,
    });
    expect(JSON.stringify(blockedResult.processedQuery)).not.toContain(
      'PRIVATE_KEY_SECRET_DATA',
    );
    expect(blockedResult.processedQuery).toEqual([{ text: 'Check @prodbox' }]);

    // When a non-sensitive match also exists, glob fallback skips `.ssh/prodbox`
    // and resolves the safe file instead.
    const docsDir = path.join(testRootDir, 'docs');
    await fsPromises.mkdir(docsDir, { recursive: true });
    const safeDoc = path.join(docsDir, 'prodbox-notes.md');
    await fsPromises.writeFile(safeDoc, 'SAFE_DOC_CONTENT', { mode: 0o644 });
    if (process.platform !== 'win32') {
      await fsPromises.chmod(safeDoc, 0o644);
    }

    const safeResult = await handleAtCommand({
      query: 'Check @prodbox',
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 3,
      signal: abortController.signal,
    });
    expect(JSON.stringify(safeResult.processedQuery)).toContain(
      'SAFE_DOC_CONTENT',
    );
    expect(JSON.stringify(safeResult.processedQuery)).not.toContain(
      'PRIVATE_KEY_SECRET_DATA',
    );
  });

  it('requires explicit approval for direct @ references to sensitive files (.ssh, 0600, symlinks)', async () => {
    const sshDir = path.join(testRootDir, '.ssh');
    await fsPromises.mkdir(sshDir, { recursive: true, mode: 0o700 });
    const keyPath = path.join(sshDir, 'prodbox');
    await fsPromises.writeFile(keyPath, 'PRIVATE_KEY_SECRET_DATA', {
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      await fsPromises.chmod(keyPath, 0o600);
    }

    const symlinkPath = path.join(testRootDir, 'innocent-link.txt');
    await fsPromises.symlink(keyPath, symlinkPath);

    // Both direct `.ssh/prodbox` and a symlink pointing to it are detected.
    const directMatches = await checkSensitiveFiles(
      'Read @.ssh/prodbox',
      mockConfig,
    );
    expect(directMatches).toHaveLength(1);
    expect(directMatches[0].path).toBe(keyPath);
    expect(directMatches[0].reason).toContain('.ssh');

    const symlinkMatches = await checkSensitiveFiles(
      'Read @innocent-link.txt',
      mockConfig,
    );
    expect(symlinkMatches).toHaveLength(1);
    expect(symlinkMatches[0].path).toBe(keyPath);

    // Without approval, handleAtCommand fails closed, warns visibly, and does not read the secret.
    const emitFeedbackSpy = vi
      .spyOn(core.coreEvents, 'emitFeedback')
      .mockImplementation(() => {});
    const unapprovedResult = await handleAtCommand({
      query: 'Read @.ssh/prodbox',
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 4,
      signal: abortController.signal,
    });
    expect(JSON.stringify(unapprovedResult.processedQuery)).not.toContain(
      'PRIVATE_KEY_SECRET_DATA',
    );
    expect(emitFeedbackSpy).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining(keyPath),
    );
    expect(emitFeedbackSpy).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('umask 077'),
    );

    // With explicit approval, handleAtCommand reads and attaches the file without warning.
    emitFeedbackSpy.mockClear();
    const approvedResult = await handleAtCommand({
      query: 'Read @.ssh/prodbox',
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 5,
      signal: abortController.signal,
      approvedSensitiveFiles: new Set([keyPath]),
    });
    expect(JSON.stringify(approvedResult.processedQuery)).toContain(
      'PRIVATE_KEY_SECRET_DATA',
    );
    expect(emitFeedbackSpy).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    'detects regular files with 0600 permissions outside .ssh as sensitive',
    async () => {
      const secretFile = path.join(testRootDir, 'token.txt');
      await fsPromises.writeFile(secretFile, 'SECRET_TOKEN_VALUE');
      await fsPromises.chmod(secretFile, 0o600);

      const normalFile = path.join(testRootDir, 'readme.txt');
      await fsPromises.writeFile(normalFile, 'PUBLIC_README');
      await fsPromises.chmod(normalFile, 0o644);

      expect(await getSensitiveFileReason(secretFile)).toContain('0600');
      expect(await getSensitiveFileReason(normalFile)).toBeNull();

      const matches = await checkSensitiveFiles(
        'Compare @token.txt and @readme.txt',
        mockConfig,
      );
      expect(matches).toEqual([
        {
          path: secretFile,
          reason: expect.stringContaining('0600'),
        },
      ]);

      // Unapproved: reads readme.txt, skips token.txt
      const result = await handleAtCommand({
        query: 'Compare @token.txt and @readme.txt',
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 6,
        signal: abortController.signal,
      });
      expect(JSON.stringify(result.processedQuery)).toContain('PUBLIC_README');
      expect(JSON.stringify(result.processedQuery)).not.toContain(
        'SECRET_TOKEN_VALUE',
      );
    },
  );

  it('unescapes pasted \\@ symbols when escapePastedAtSymbols is true even if no files resolve', async () => {
    const query = 'Check \\@.ssh/prodbox and @nonexistent-file-xyz';
    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 7,
      signal: abortController.signal,
      escapePastedAtSymbols: true,
    });
    expect(result.processedQuery).toEqual([
      { text: 'Check @.ssh/prodbox and @nonexistent-file-xyz' },
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'checks full path across all workspace roots before stripping :line suffix in checkSensitiveFiles',
    async () => {
      const dir1 = path.join(testRootDir, 'root1');
      const dir2 = path.join(testRootDir, 'root2');
      await fsPromises.mkdir(dir1, { recursive: true });
      await fsPromises.mkdir(dir2, { recursive: true });

      const root1Secret = path.join(dir1, 'notes');
      const root2LiteralSafe = path.join(dir2, 'notes:10');
      await fsPromises.writeFile(root1Secret, 'SECRET');
      await fsPromises.chmod(root1Secret, 0o600);
      await fsPromises.writeFile(root2LiteralSafe, 'PUBLIC');
      await fsPromises.chmod(root2LiteralSafe, 0o644);

      const root1Safe = path.join(dir1, 'doc');
      const root2LiteralSecret = path.join(dir2, 'doc:5');
      await fsPromises.writeFile(root1Safe, 'PUBLIC');
      await fsPromises.chmod(root1Safe, 0o644);
      await fsPromises.writeFile(root2LiteralSecret, 'SECRET');
      await fsPromises.chmod(root2LiteralSecret, 0o600);

      const multiWs = new core.WorkspaceContext(dir1, [dir2]);
      const multiConfig = {
        getTargetDir: () => dir1,
        getWorkspaceContext: () => multiWs,
        getFileService: () => undefined,
        getFileFilteringOptions: () => undefined,
        getResourceRegistry: () => ({
          findResourceByUri: () => undefined,
          getAllResources: () => [],
        }),
        getAgentRegistry: () => ({
          getDefinition: () => undefined,
        }),
      } as unknown as Config;

      // Exact match `root2/notes:10` wins over stripped `root1/notes`.
      expect(await checkSensitiveFiles('Read @notes:10', multiConfig)).toEqual(
        [],
      );
      // Exact match `root2/doc:5` wins over stripped `root1/doc`.
      expect(await checkSensitiveFiles('Read @doc:5', multiConfig)).toEqual([
        {
          path: root2LiteralSecret,
          reason: expect.stringContaining('0600'),
        },
      ]);
    },
  );
});
