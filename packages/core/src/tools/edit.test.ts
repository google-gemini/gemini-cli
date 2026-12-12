/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

const mockFixLLMEditWithInstruction = vi.hoisted(() => vi.fn());
const mockGenerateJson = vi.hoisted(() => vi.fn());
const mockOpenDiff = vi.hoisted(() => vi.fn());

import { IdeClient } from '../ide/ide-client.js';

vi.mock('../ide/ide-client.js', () => ({
  IdeClient: {
    getInstance: vi.fn(),
  },
}));

vi.mock('../utils/llm-edit-fixer.js', () => ({
  FixLLMEditWithInstruction: mockFixLLMEditWithInstruction,
}));

vi.mock('../core/client.js', () => ({
  GeminiClient: vi.fn().mockImplementation(() => ({
    generateJson: mockGenerateJson,
    getHistory: vi.fn().mockResolvedValue([]),
  })),
}));

vi.mock('../utils/editor.js', () => ({
  openDiff: mockOpenDiff,
}));

vi.mock('./jit-context.js', () => ({
  discoverJitContext: vi.fn().mockResolvedValue(''),
  appendJitContext: vi.fn().mockImplementation((content, context) => {
    if (!context) return content;
    return `${content}\n\n--- Newly Discovered Project Context ---\n${context}\n--- End Project Context ---`;
  }),
}));

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type Mock,
} from 'vitest';
import {
  EditTool,
  type EditToolParams,
  applyReplacement,
  calculateReplacement,
} from './edit.js';
import { type FileDiff, ToolConfirmationOutcome } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import {
  createMockMessageBus,
  getMockMessageBusInstance,
} from '../test-utils/mock-message-bus.js';
import path from 'node:path';
import { isSubpath, resolveToRealPath } from '../utils/paths.js';
import fs from 'node:fs';
import os from 'node:os';
import { ApprovalMode } from '../policy/types.js';
import { type Config } from '../config/config.js';
import { type Content, type Part, type SchemaUnion } from '@google/genai';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import type { BaseLlmClient } from '../core/baseLlmClient.js';
import { ideContextStore } from '../ide/ideContext.js';

describe('EditTool', () => {
  let tool: EditTool;
  let tempDir: string;
  let rootDir: string;
  let mockConfig: Config;
  let geminiClient: any;
  let fileSystemService: StandardFileSystemService;
  let baseLlmClient: BaseLlmClient;

  beforeEach(() => {
    vi.restoreAllMocks();
    const rawTempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'edit-tool-test-'),
    );
    tempDir = resolveToRealPath(rawTempDir);
    rootDir = path.join(tempDir, 'root');
    fs.mkdirSync(rootDir);

    geminiClient = {
      generateJson: mockGenerateJson,
      getHistory: vi.fn().mockResolvedValue([]),
    };

    baseLlmClient = {
      generateJson: mockGenerateJson,
    } as unknown as BaseLlmClient;

    fileSystemService = new StandardFileSystemService();

    mockConfig = {
      getUsageStatisticsEnabled: vi.fn(() => true),
      getSessionId: vi.fn(() => 'mock-session-id'),
      getContentGeneratorConfig: vi.fn(() => ({ authType: 'mock' })),
      getProxy: vi.fn(() => undefined),
      getGeminiClient: vi.fn().mockReturnValue(geminiClient),
      getBaseLlmClient: vi.fn().mockReturnValue(baseLlmClient),
      getTargetDir: () => rootDir,
      getProjectRoot: () => rootDir,
      getApprovalMode: vi.fn(),
      setApprovalMode: vi.fn(),
      getWorkspaceContext: () => createMockWorkspaceContext(rootDir),
      getFileSystemService: () => fileSystemService,
      getIdeMode: () => false,
      getApiKey: () => 'test-api-key',
      getModel: () => 'test-model',
      getSandbox: () => false,
      getDebugMode: () => false,
      getQuestion: () => undefined,

      getToolDiscoveryCommand: () => undefined,
      getToolCallCommand: () => undefined,
      getMcpServerCommand: () => undefined,
      getMcpServers: () => undefined,
      getUserAgent: () => 'test-agent',
      getUserMemory: () => '',
      setUserMemory: vi.fn(),
      getGeminiMdFileCount: () => 0,
      setGeminiMdFileCount: vi.fn(),
      getToolRegistry: () => ({}) as any,
      isInteractive: () => false,
      getDisableLLMCorrection: vi.fn(() => true),
      getExperiments: () => {},
      isPlanMode: vi.fn(() => false),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/tmp/project'),
        getPlansDir: vi.fn().mockReturnValue('/tmp/plans'),
      },
      isPathAllowed(this: Config, absolutePath: string): boolean {
        const workspaceContext = this.getWorkspaceContext();
        if (workspaceContext.isPathWithinWorkspace(absolutePath)) {
          return true;
        }

        const projectTempDir = this.storage.getProjectTempDir();
        return isSubpath(path.resolve(projectTempDir), absolutePath);
      },
      validatePathAccess(this: Config, absolutePath: string): string | null {
        if (this.isPathAllowed(absolutePath)) {
          return null;
        }

        const workspaceDirs = this.getWorkspaceContext().getDirectories();
        const projectTempDir = this.storage.getProjectTempDir();
        return `Path not in workspace: Attempted path "${absolutePath}" resolves outside the allowed workspace directories: ${workspaceDirs.join(', ')} or the project temp directory: ${projectTempDir}`;
      },
    } as unknown as Config;

    (mockConfig.getApprovalMode as Mock).mockClear();
    (mockConfig.getApprovalMode as Mock).mockReturnValue(ApprovalMode.DEFAULT);

    mockFixLLMEditWithInstruction.mockReset();
    mockFixLLMEditWithInstruction.mockResolvedValue({
      noChangesRequired: false,
      search: '',
      replace: '',
      explanation: 'LLM fix failed',
    });

    mockGenerateJson.mockReset();
    mockGenerateJson.mockImplementation(
      async (contents: Content[], schema: SchemaUnion) => {
        const userContent = contents.find((c: Content) => c.role === 'user');
        let promptText = '';
        if (userContent && userContent.parts) {
          promptText = userContent.parts
            .filter((p: Part) => typeof (p as any).text === 'string')
            .map((p: Part) => (p as any).text)
            .join('\n');
        }
        const snippetMatch = promptText.match(
          /Problematic target snippet:\n```\n([\s\S]*?)\n```/,
        );
        const problematicSnippet =
          snippetMatch && snippetMatch[1] ? snippetMatch[1] : '';

        if ((schema as any).properties?.corrected_target_snippet) {
          return Promise.resolve({
            corrected_target_snippet: problematicSnippet,
          });
        }
        if ((schema as any).properties?.corrected_new_string) {
          const originalNewStringMatch = promptText.match(
            /original_new_string \(what was intended to replace original_old_string\):\n```\n([\s\S]*?)\n```/,
          );
          const originalNewString =
            originalNewStringMatch && originalNewStringMatch[1]
              ? originalNewStringMatch[1]
              : '';
          return Promise.resolve({ corrected_new_string: originalNewString });
        }
        return Promise.resolve({});
      },
    );

    const bus = createMockMessageBus();
    getMockMessageBusInstance(bus).defaultToolDecision = 'ask_user';
    tool = new EditTool(mockConfig, bus);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('applyReplacement', () => {
    it('should return newString if isNewFile is true', () => {
      expect(applyReplacement(null, 'old', 'new', true)).toBe('new');
      expect(applyReplacement('existing', 'old', 'new', true)).toBe('new');
    });

    it('should return newString if currentContent is null and oldString is empty (defensive)', () => {
      expect(applyReplacement(null, '', 'new', false)).toBe('new');
    });

    it('should return empty string if currentContent is null and oldString is not empty (defensive)', () => {
      expect(applyReplacement(null, 'old', 'new', false)).toBe('');
    });

    it('should replace oldString with newString in currentContent', () => {
      expect(applyReplacement('hello old world old', 'old', 'new', false)).toBe(
        'hello new world new',
      );
    });

    it('should return currentContent if oldString is empty and not a new file', () => {
      expect(applyReplacement('hello world', '', 'new', false)).toBe(
        'hello world',
      );
    });

    it.each([
      {
        name: '$ literal',
        current: "price is $100 and pattern end is ' '",
        oldStr: 'price is $100',
        newStr: 'price is $200',
        expected: "price is $200 and pattern end is ' '",
      },
      {
        name: "$' literal",
        current: 'foo',
        oldStr: 'foo',
        newStr: "bar$'baz",
        expected: "bar$'baz",
      },
      {
        name: '$& literal',
        current: 'hello world',
        oldStr: 'hello',
        newStr: '$&-replacement',
        expected: '$&-replacement world',
      },
      {
        name: '$` literal',
        current: 'prefix-middle-suffix',
        oldStr: 'middle',
        newStr: 'new$`content',
        expected: 'prefix-new$`content-suffix',
      },
      {
        name: '$1, $2 capture groups literal',
        current: 'test string',
        oldStr: 'test',
        newStr: '$1$2replacement',
        expected: '$1$2replacement string',
      },
      {
        name: 'normal strings without problematic $',
        current: 'normal text replacement',
        oldStr: 'text',
        newStr: 'string',
        expected: 'normal string replacement',
      },
      {
        name: 'multiple occurrences with $ sequences',
        current: 'foo bar foo baz',
        oldStr: 'foo',
        newStr: "test$'end",
        expected: "test$'end bar test$'end baz",
      },
      {
        name: 'complex regex patterns with $ at end',
        current: "| select('match', '^[sv]d[a-z]$')",
        oldStr: "'^[sv]d[a-z]$'",
        newStr: "'^[sv]d[a-z]$' # updated",
        expected: "| select('match', '^[sv]d[a-z]$' # updated)",
      },
      {
        name: 'empty replacement with problematic $',
        current: 'test content',
        oldStr: 'nothing',
        newStr: "replacement$'text",
        expected: 'test content',
      },
      {
        name: '$$ (escaped dollar)',
        current: 'price value',
        oldStr: 'value',
        newStr: '$$100',
        expected: 'price $$100',
      },
    ])('should handle $name', ({ current, oldStr, newStr, expected }) => {
      const result = applyReplacement(current, oldStr, newStr, false);
      expect(result).toBe(expected);
    });
  });

  describe('calculateReplacement', () => {
    const abortSignal = new AbortController().signal;

    it.each([
      {
        name: 'perform an exact replacement',
        content: 'hello world',
        old_string: 'world',
        new_string: 'moon',
        expected: 'hello moon',
        occurrences: 1,
      },
      {
        name: 'perform a flexible, whitespace-insensitive replacement',
        content: '  hello\n    world\n',
        old_string: 'hello\nworld',
        new_string: 'goodbye\nmoon',
        expected: '  goodbye\n  moon\n',
        occurrences: 1,
      },
      {
        name: 'return 0 occurrences if no match is found',
        content: 'hello world',
        old_string: 'nomatch',
        new_string: 'moon',
        expected: 'hello world',
        occurrences: 0,
      },
    ])(
      'should $name',
      async ({ content, old_string, new_string, expected, occurrences }) => {
        const result = await calculateReplacement(mockConfig, {
          params: {
            file_path: 'test.txt',
            instruction: 'test',
            old_string,
            new_string,
          },
          currentContent: content,
          abortSignal,
        });
        expect(result.newContent).toBe(expected);
        expect(result.occurrences).toBe(occurrences);
      },
    );

    it('should perform a regex-based replacement for flexible intra-line whitespace', async () => {
      // This case would fail with the previous exact and line-trimming flexible logic
      // because the whitespace *within* the line is different.
      const content = '  function  myFunc( a, b ) {\n    return a + b;\n  }';
      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.js',
          instruction: 'test',
          old_string: 'function myFunc(a, b) {', // Note the normalized whitespace
          new_string: 'const yourFunc = (a, b) => {',
        },
        currentContent: content,
        abortSignal,
      });

      // The indentation from the original line should be preserved and applied to the new string.
      const expectedContent =
        '  const yourFunc = (a, b) => {\n    return a + b;\n  }';
      expect(result.newContent).toBe(expectedContent);
      expect(result.occurrences).toBe(1);
    });

    it('should perform a fuzzy replacement when exact match fails but similarity is high', async () => {
      const content =
        'const myConfig = {\n  enableFeature: true,\n  retries: 3\n};';
      // Typo: missing comma after true
      const oldString =
        'const myConfig = {\n  enableFeature: true\n  retries: 3\n};';
      const newString =
        'const myConfig = {\n  enableFeature: false,\n  retries: 5\n};';

      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'config.ts',
          instruction: 'update config',
          old_string: oldString,
          new_string: newString,
        },
        currentContent: content,
        abortSignal,
      });

      expect(result.occurrences).toBe(1);
      expect(result.newContent).toBe(newString);
    });

    it('should NOT perform a fuzzy replacement when similarity is below threshold', async () => {
      const content =
        'const myConfig = {\n  enableFeature: true,\n  retries: 3\n};';
      // Completely different string
      const oldString = 'function somethingElse() {\n  return false;\n}';
      const newString =
        'const myConfig = {\n  enableFeature: false,\n  retries: 5\n};';

      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'config.ts',
          instruction: 'update config',
          old_string: oldString,
          new_string: newString,
        },
        currentContent: content,
        abortSignal,
      });

      expect(result.occurrences).toBe(0);
      expect(result.newContent).toBe(content);
    });

    it('should NOT perform a fuzzy replacement when the complexity (length * size) is too high', async () => {
      // 2000 chars
      const longString = 'a'.repeat(2000);

      // Create a file with enough lines to trigger the complexity limit
      // Complexity = Lines * Length^2
      // Threshold = 500,000,000
      // 2000^2 = 4,000,000.
      // Need > 125 lines. Let's use 200 lines.
      const lines = Array(200).fill(longString);
      const content = lines.join('\n');

      // Mismatch at the end (making it a fuzzy match candidate)
      const oldString = longString + 'c';
      const newString = 'replacement';

      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.ts',
          instruction: 'update',
          old_string: oldString,
          new_string: newString,
        },
        currentContent: content,
        abortSignal,
      });

      // Should return 0 occurrences because fuzzy match is skipped
      expect(result.occurrences).toBe(0);
      expect(result.newContent).toBe(content);
    });

    it('should perform multiple fuzzy replacements if multiple valid matches are found', async () => {
      const content = `
function doIt() {
  console.log("hello");
}

function doIt() {
  console.log("hello");
}
`;
      // old_string uses single quotes, file uses double.
      // This is a fuzzy match (quote difference).
      const oldString = `
function doIt() {
  console.log('hello');
}
`.trim();

      const newString = `
function doIt() {
  console.log("bye");
}
`.trim();

      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.ts',
          instruction: 'update',
          old_string: oldString,
          new_string: newString,
        },
        currentContent: content,
        abortSignal,
      });

      expect(result.occurrences).toBe(2);
      const expectedContent = `
function doIt() {
  console.log("bye");
}

function doIt() {
  console.log("bye");
}
`;
      expect(result.newContent).toBe(expectedContent);
    });

    it('should preserve trailing newlines in flexible replacement (regression)', async () => {
      const content = '  line1\n  line2\n  line3\n';
      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.txt',
          old_string: 'line1\nline2',
          new_string: 'line1-replaced\nline2-replaced',
        },
        currentContent: content,
        abortSignal,
      });

      expect(result.newContent).toBe(
        '  line1-replaced\n  line2-replaced\n  line3\n',
      );
    });

    describe('old_string ending with a newline', () => {
      const replace = (
        content: string,
        old_string: string,
        new_string: string,
      ) =>
        calculateReplacement(mockConfig, {
          params: { file_path: 'test.ts', old_string, new_string },
          currentContent: content,
          abortSignal,
        });

      it('keeps the blank line after the block in flexible replacement', async () => {
        const content =
          'class A {\n  foo() {\n    return 1;\n  }\n\n  bar() {}\n}\n';
        const result = await replace(
          content,
          'foo() {\n  return 1;\n}\n',
          'foo() {\n  return 2;\n}\n',
        );

        expect(result.newContent).toBe(
          'class A {\n  foo() {\n    return 2;\n  }\n\n  bar() {}\n}\n',
        );
        expect(result.occurrences).toBe(1);
      });

      it('does not add a blank line when the next line is not blank', async () => {
        const content =
          'class A {\n  foo() {\n    return 1;\n  }\n  bar() {}\n}\n';
        const result = await replace(
          content,
          'foo() {\n  return 1;\n}\n',
          'foo() {\n  return 2;\n}\n',
        );

        expect(result.newContent).toBe(
          'class A {\n  foo() {\n    return 2;\n  }\n  bar() {}\n}\n',
        );
        expect(result.occurrences).toBe(1);
      });

      it('does not add a blank line in regex replacement', async () => {
        const content = 'const  limit = 1;\nnext();\n';
        const result = await replace(
          content,
          'const limit = 1;\n',
          'const limit = 2;\n',
        );

        expect(result.newContent).toBe('const limit = 2;\nnext();\n');
        expect(result.occurrences).toBe(1);
      });

      it('removes the whole line when deleting in regex replacement', async () => {
        const content = 'keep();\nconst  limit = 1;\nnext();\n';
        const result = await replace(content, 'const limit = 1;\n', '');

        expect(result.newContent).toBe('keep();\nnext();\n');
        expect(result.occurrences).toBe(1);
      });

      it('does not match part of a line in regex replacement when old_string ends with a newline', async () => {
        const content = 'run_tests --fast  # quick mode\nnext();\n';
        const result = await replace(
          content,
          'run_tests --fast\n',
          'run_tests --full\n',
        );

        // The line goes on past old_string, so it is not a whole-line match.
        expect(result.newContent).toBe(content);
        expect(result.occurrences).toBe(0);
      });

      it('matches a last line without a line break in regex replacement', async () => {
        const content = 'keep();\nconst  limit = 1;';
        const result = await replace(
          content,
          'const limit = 1;\n',
          'const limit = 2;\n',
        );

        expect(result.newContent).toBe('keep();\nconst limit = 2;');
        expect(result.occurrences).toBe(1);
      });

      it('does not add a blank line in fuzzy replacement', async () => {
        const content =
          'function compute() {\n  const value = 1;\n  return value;\n}\nnext();\n';
        const result = await replace(
          content,
          // Typo ("valeu") so that only the fuzzy strategy matches.
          'function compute() {\n  const valeu = 1;\n  return value;\n}\n',
          'function compute() {\n  const value = 2;\n  return value;\n}\n',
        );

        expect(result.strategy).toBe('fuzzy');
        expect(result.newContent).toBe(
          'function compute() {\n  const value = 2;\n  return value;\n}\nnext();\n',
        );
      });

      it('removes the whole block when deleting in fuzzy replacement', async () => {
        const content =
          'keep();\nfunction compute() {\n  const value = 1;\n  return value;\n}\nnext();\n';
        const result = await replace(
          content,
          // Typo ("valeu") so that only the fuzzy strategy matches.
          'function compute() {\n  const valeu = 1;\n  return value;\n}\n',
          '',
        );

        expect(result.strategy).toBe('fuzzy');
        expect(result.newContent).toBe('keep();\nnext();\n');
      });
    });

    it('should correctly increment loop index in flexible replacement when allow_multiple is true (regression)', async () => {
      const content = '  match1\n  match2\n  match1\n  match2\n';
      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.txt',
          old_string: 'match1\nmatch2',
          new_string: 'replaced1\nreplaced2\nreplaced3',
          allow_multiple: true,
        },
        currentContent: content,
        abortSignal,
      });

      expect(result.occurrences).toBe(2);
      expect(result.newContent).toBe(
        '  replaced1\n  replaced2\n  replaced3\n  replaced1\n  replaced2\n  replaced3\n',
      );
    });

    it('should correctly rebase indentation in flexible replacement without double-indenting', async () => {
      const content = '    if (a) {\n        foo();\n    }\n';
      // old_string and new_string are unindented. They should be rebased to 4-space.
      const oldString = 'if (a) {\n    foo();\n}';
      const newString = 'if (a) {\n    bar();\n}';

      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.ts',
          old_string: oldString,
          new_string: newString,
        },
        currentContent: content,
        abortSignal,
      });

      expect(result.occurrences).toBe(1);
      // foo() was at 8 spaces (4 base + 4 indent).
      // newString has bar() at 4 spaces (0 base + 4 indent).
      // Rebased to 4 base, it should be 4 + 4 = 8 spaces.
      const expectedContent = '    if (a) {\n        bar();\n    }\n';
      expect(result.newContent).toBe(expectedContent);
    });

    it('should correctly rebase indentation in fuzzy replacement without double-indenting', async () => {
      const content =
        '    const myConfig = {\n      enableFeature: true,\n      retries: 3\n    };';
      // Typo: missing comma. old_string/new_string are unindented.
      const fuzzyOld =
        'const myConfig = {\n  enableFeature: true\n  retries: 3\n};';
      const fuzzyNew =
        'const myConfig = {\n  enableFeature: false,\n  retries: 5\n};';

      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.ts',
          old_string: fuzzyOld,
          new_string: fuzzyNew,
        },
        currentContent: content,
        abortSignal,
      });

      expect(result.strategy).toBe('fuzzy');
      const expectedContent =
        '    const myConfig = {\n      enableFeature: false,\n      retries: 5\n    };';
      expect(result.newContent).toBe(expectedContent);
    });

    it('should NOT insert extra newlines when replacing a block preceded by a blank line (regression)', async () => {
      const content = '\n  function oldFunc() {\n    // some code\n  }';
      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.js',
          instruction: 'test',
          old_string: 'function  oldFunc() {\n    // some code\n  }', // Two spaces after function to trigger regex
          new_string: 'function newFunc() {\n  // new code\n}', // Unindented
        },
        currentContent: content,
        abortSignal,
      });

      // The blank line at the start should be preserved as-is,
      // and the discovered indentation (2 spaces) should be applied to each line.
      const expectedContent = '\n  function newFunc() {\n    // new code\n  }';
      expect(result.newContent).toBe(expectedContent);
    });

    it('should NOT insert extra newlines in flexible replacement when old_string starts with a blank line (regression)', async () => {
      const content = '  // some comment\n\n  function oldFunc() {}';
      const result = await calculateReplacement(mockConfig, {
        params: {
          file_path: 'test.js',
          instruction: 'test',
          old_string: '\nfunction oldFunc() {}',
          new_string: '\n  function newFunc() {}', // Include desired indentation
        },
        currentContent: content,
        abortSignal,
      });

      // The blank line at the start is preserved, and the new block is inserted.
      const expectedContent = '  // some comment\n\n  function newFunc() {}';
      expect(result.newContent).toBe(expectedContent);
    });
  });

  describe('validateToolParams', () => {
    it('should return null for valid params', () => {
      const params: EditToolParams = {
        file_path: path.join(rootDir, 'test.txt'),
        instruction: 'An instruction',
        old_string: 'old',
        new_string: 'new',
      };
      expect(tool.validateToolParams(params)).toBeNull();
    });

    it('should return an error if path is outside the workspace', () => {
      const params: EditToolParams = {
        file_path: path.join(os.tmpdir(), 'outside.txt'),
        instruction: 'An instruction',
        old_string: 'old',
        new_string: 'new',
      };
      expect(tool.validateToolParams(params)).toMatch(/Path not in workspace/);
    });

    it('should reject omission placeholder in new_string when old_string does not contain that placeholder', () => {
      const params: EditToolParams = {
        file_path: path.join(rootDir, 'test.txt'),
        instruction: 'An instruction',
        old_string: 'old content',
        new_string: '(rest of methods ...)',
      };
      expect(tool.validateToolParams(params)).toBe(
        "`new_string` contains an omission placeholder (for example 'rest of methods ...'). Provide exact literal replacement text.",
      );
    });

    it('should reject new_string when it contains an additional placeholder not present in old_string', () => {
      const params: EditToolParams = {
        file_path: path.join(rootDir, 'test.txt'),
        instruction: 'An instruction',
        old_string: '(rest of methods ...)',
        new_string: `(rest of methods ...)
(unchanged code ...)`,
      };
      expect(tool.validateToolParams(params)).toBe(
        "`new_string` contains an omission placeholder (for example 'rest of methods ...'). Provide exact literal replacement text.",
      );
    });

    it('should allow omission placeholders when all are already present in old_string', () => {
      const params: EditToolParams = {
        file_path: path.join(rootDir, 'test.txt'),
        instruction: 'An instruction',
        old_string: `(rest of methods ...)
(unchanged code ...)`,
        new_string: `(unchanged code ...)
(rest of methods ...)`,
      };
      expect(tool.validateToolParams(params)).toBeNull();
    });

    it('should allow normal code that contains placeholder text in a string literal', () => {
      const params: EditToolParams = {
        file_path: path.join(rootDir, 'test.ts'),
        instruction: 'Update string literal',
        old_string: 'const msg = "old";',
        new_string: 'const msg = "(rest of methods ...)";',
      };
      expect(tool.validateToolParams(params)).toBeNull();
    });

    it('should sanitize null bytes in absolute path during validation', () => {
      const badPath = path.resolve(rootDir, 'test\0.txt');
      const params: EditToolParams = {
        file_path: badPath,
        instruction: 'An instruction',
        old_string: 'old',
        new_string: 'new',
      };
      expect(tool.validateToolParams(params)).toBeNull();
    });

    it('should sanitize null bytes in absolute path during invocation setup', () => {
      const badPath = path.resolve(rootDir, 'test\0.txt');
      const invocation = tool.build({
        file_path: badPath,
        instruction: 'test',
        old_string: 'old',
        new_string: 'new',
      });
      expect((invocation as any).resolvedPath).toBe(
        path.resolve(rootDir, 'test.txt'),
      );
    });
  });

  describe('execute', () => {
    const testFile = 'execute_me.txt';
    let filePath: string;

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
    });

    it('should reject when calculateEdit fails after an abort signal', async () => {
      const params: EditToolParams = {
        file_path: path.join(rootDir, 'abort-execute.txt'),
        instruction: 'Abort during execute',
        old_string: 'old',
        new_string: 'new',
      };

      const invocation = tool.build(params);
      const abortController = new AbortController();
      const abortError = new Error('Abort requested during edit execution');

      const calculateSpy = vi
        .spyOn(invocation as any, 'calculateEdit')
        .mockImplementation(async () => {
          if (!abortController.signal.aborted) {
            abortController.abort();
          }
          throw abortError;
        });

      await expect(
        invocation.execute({ abortSignal: abortController.signal }),
      ).rejects.toBe(abortError);

      calculateSpy.mockRestore();
    });

    it('should edit an existing file and return diff with fileName', async () => {
      const initialContent = 'This is some old text.';
      const newContent = 'This is some new text.';
      fs.writeFileSync(filePath, initialContent, 'utf8');
      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Replace old with new',
        old_string: 'old',
        new_string: 'new',
      };

      const invocation = tool.build(params);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toMatch(/Successfully modified file/);
      expect(result.display).toEqual(
        expect.objectContaining({
          name: 'Edit',
          resultSummary: expect.stringContaining('added'),
          result: expect.objectContaining({
            type: 'diff',
            beforeText: initialContent,
            afterText: newContent,
          }),
        }),
      );
      expect(fs.readFileSync(filePath, 'utf8')).toBe(newContent);
      const display = result.returnDisplay as FileDiff;
      expect(display.fileDiff).toMatch(initialContent);
      expect(display.fileDiff).toMatch(newContent);
      expect(display.fileName).toBe(testFile);
    });

    it('should return error if old_string is not found in file', async () => {
      fs.writeFileSync(filePath, 'Some content.', 'utf8');

      // Enable LLM correction for this test
      (mockConfig.getDisableLLMCorrection as Mock).mockReturnValue(false);

      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Replace non-existent text',
        old_string: 'nonexistent',
        new_string: 'replacement',
      };
      const invocation = tool.build(params);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(result.llmContent).toMatch(/Could not find an exact match/);
      expect(result.returnDisplay).toMatch(/Could not find an exact match/);
      expect(mockFixLLMEditWithInstruction).toHaveBeenCalled();
    });

    it('should succeed if FixLLMEditWithInstruction corrects the params', async () => {
      const initialContent = 'This is some original text.';
      const finalContent = 'This is some brand new text.';
      fs.writeFileSync(filePath, initialContent, 'utf8');

      // Enable LLM correction for this test
      (mockConfig.getDisableLLMCorrection as Mock).mockReturnValue(false);

      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Replace original with brand new',
        old_string: 'wrong text', // This will fail first
        new_string: 'brand new text',
      };

      mockFixLLMEditWithInstruction.mockResolvedValueOnce({
        noChangesRequired: false,
        search: 'original text', // The corrected search string
        replace: 'brand new text',
        explanation: 'Corrected the search string to match the file content.',
      });

      const invocation = tool.build(params);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/Successfully modified file/);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(finalContent);
      expect(mockFixLLMEditWithInstruction).toHaveBeenCalledTimes(1);
    });

    it('should preserve CRLF line endings when editing a file', async () => {
      const initialContent = 'line one\r\nline two\r\n';
      const newContent = 'line one\r\nline three\r\n';
      fs.writeFileSync(filePath, initialContent, 'utf8');
      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Replace two with three',
        old_string: 'line two',
        new_string: 'line three',
      };

      const invocation = tool.build(params);
      await invocation.execute({ abortSignal: new AbortController().signal });

      const finalContent = fs.readFileSync(filePath, 'utf8');
      expect(finalContent).toBe(newContent);
    });

    it('should return a compact diff context snippet instead of the entire file when editing a CRLF file', async () => {
      const initialLines = Array.from(
        { length: 25 },
        (_, i) => `line ${i + 1}`,
      );
      const initialContent = initialLines.join('\r\n') + '\r\n';
      fs.writeFileSync(filePath, initialContent, 'utf8');

      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Update line 13',
        old_string: 'line 13',
        new_string: 'line 13 updated',
      };

      const invocation = tool.build(params);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toContain('...\nline 8\n');
      expect(result.llmContent).toContain('line 13 updated');
      expect(result.llmContent).not.toContain('line 1\n');
      expect(result.llmContent).not.toContain('line 25');
    });

    it('should create a new file with CRLF line endings if new_string has them', async () => {
      const newContentWithCRLF = 'new line one\r\nnew line two\r\n';
      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Create a new file',
        old_string: '',
        new_string: newContentWithCRLF,
      };

      const invocation = tool.build(params);
      await invocation.execute({ abortSignal: new AbortController().signal });

      const finalContent = fs.readFileSync(filePath, 'utf8');
      expect(finalContent).toBe(newContentWithCRLF);
    });

    it('should return NO_CHANGE if FixLLMEditWithInstruction determines no changes are needed', async () => {
      const initialContent = 'The price is $100.';
      fs.writeFileSync(filePath, initialContent, 'utf8');

      // Enable LLM correction for this test
      (mockConfig.getDisableLLMCorrection as Mock).mockReturnValue(false);

      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Ensure the price is $100',
        old_string: 'price is $50', // Incorrect old string
        new_string: 'price is $100',
      };

      mockFixLLMEditWithInstruction.mockResolvedValueOnce({
        noChangesRequired: true,
        search: '',
        replace: '',
        explanation: 'The price is already correctly set to $100.',
      });

      const invocation = tool.build(params);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.error?.type).toBe(
        ToolErrorType.EDIT_NO_CHANGE_LLM_JUDGEMENT,
      );
      expect(result.llmContent).toMatch(
        /A secondary check by an LLM determined/,
      );
      expect(fs.readFileSync(filePath, 'utf8')).toBe(initialContent); // File is unchanged
    });
  });

  describe('self-correction with content refresh to pull in external edits', () => {
    const testFile = 'test.txt';
    let filePath: string;

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
    });

    it('should use refreshed file content for self-correction if file was modified externally', async () => {
      const initialContent = 'This is the original content.';
      const externallyModifiedContent =
        'This is the externally modified content.';
      fs.writeFileSync(filePath, initialContent, 'utf8');

      // Enable LLM correction for this test
      (mockConfig.getDisableLLMCorrection as Mock).mockReturnValue(false);

      const params: EditToolParams = {
        file_path: filePath,
        instruction:
          'Replace "externally modified content" with "externally modified string"',
        old_string: 'externally modified content', // This will fail the first attempt, triggering self-correction.
        new_string: 'externally modified string',
      };

      // Spy on `readTextFile` to simulate an external file change between reads.
      const readTextFileSpy = vi
        .spyOn(fileSystemService, 'readTextFile')
        .mockResolvedValueOnce(initialContent) // First call in `calculateEdit`
        .mockResolvedValueOnce(externallyModifiedContent); // Second call in `attemptSelfCorrection`

      const invocation = tool.build(params);
      await invocation.execute({ abortSignal: new AbortController().signal });

      // Assert that the file was read twice (initial read, then re-read for hash comparison).
      expect(readTextFileSpy).toHaveBeenCalledTimes(2);

      // Assert that the self-correction LLM was called with the updated content and a specific message.
      expect(mockFixLLMEditWithInstruction).toHaveBeenCalledWith(
        expect.any(String), // instruction
        params.old_string,
        params.new_string,
        expect.stringContaining(
          'However, the file has been modified by either the user or an external process',
        ), // errorForLlmEditFixer
        externallyModifiedContent, // The new content for correction
        expect.any(Object), // baseLlmClient
        expect.any(Object), // abortSignal
      );
    });
  });

  describe('Error Scenarios', () => {
    const testFile = 'error_test.txt';
    let filePath: string;

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
    });

    it.each([
      {
        name: 'FILE_NOT_FOUND',
        setup: () => {}, // no file created
        params: { old_string: 'any', new_string: 'new' },
        expectedError: ToolErrorType.FILE_NOT_FOUND,
      },
      {
        name: 'ATTEMPT_TO_CREATE_EXISTING_FILE',
        setup: (fp: string) => fs.writeFileSync(fp, 'existing content', 'utf8'),
        params: { old_string: '', new_string: 'new content' },
        expectedError: ToolErrorType.ATTEMPT_TO_CREATE_EXISTING_FILE,
      },
      {
        name: 'NO_OCCURRENCE_FOUND',
        setup: (fp: string) => fs.writeFileSync(fp, 'content', 'utf8'),
        params: { old_string: 'not-found', new_string: 'new' },
        expectedError: ToolErrorType.EDIT_NO_OCCURRENCE_FOUND,
      },
      {
        name: 'EXPECTED_OCCURRENCE_MISMATCH',
        setup: (fp: string) => fs.writeFileSync(fp, 'one one two', 'utf8'),
        params: { old_string: 'one', new_string: 'new' },
        expectedError: ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
      },
    ])(
      'should return $name error',
      async ({ setup, params, expectedError }) => {
        setup(filePath);
        const invocation = tool.build({
          file_path: filePath,
          instruction: 'test',
          ...params,
        });
        const result = await invocation.execute({
          abortSignal: new AbortController().signal,
        });
        expect(result.error?.type).toBe(expectedError);
      },
    );
  });

  describe('allow_multiple', () => {
    const testFile = 'replacements_test.txt';
    let filePath: string;

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
    });

    it.each([
      {
        name: 'succeed when allow_multiple is true and there are multiple occurrences',
        content: 'foo foo foo',
        allow_multiple: true,
        shouldSucceed: true,
        finalContent: 'bar bar bar',
      },
      {
        name: 'succeed when allow_multiple is true and there is exactly 1 occurrence',
        content: 'foo',
        allow_multiple: true,
        shouldSucceed: true,
        finalContent: 'bar',
      },
      {
        name: 'fail when allow_multiple is false and there are multiple occurrences',
        content: 'foo foo foo',
        allow_multiple: false,
        shouldSucceed: false,
        expectedError: ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
      },
      {
        name: 'default to 1 expected replacement if allow_multiple not specified',
        content: 'foo foo',
        allow_multiple: undefined,
        shouldSucceed: false,
        expectedError: ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
      },
      {
        name: 'succeed when allow_multiple is false and there is exactly 1 occurrence',
        content: 'foo',
        allow_multiple: false,
        shouldSucceed: true,
        finalContent: 'bar',
      },
      {
        name: 'fail when allow_multiple is true but there are 0 occurrences',
        content: 'baz',
        allow_multiple: true,
        shouldSucceed: false,
        expectedError: ToolErrorType.EDIT_NO_OCCURRENCE_FOUND,
      },
      {
        name: 'fail when allow_multiple is false but there are 0 occurrences',
        content: 'baz',
        allow_multiple: false,
        shouldSucceed: false,
        expectedError: ToolErrorType.EDIT_NO_OCCURRENCE_FOUND,
      },
    ])(
      'should $name',
      async ({
        content,
        allow_multiple,
        shouldSucceed,
        finalContent,
        expectedError,
      }) => {
        fs.writeFileSync(filePath, content, 'utf8');
        const params: EditToolParams = {
          file_path: filePath,
          instruction: 'Replace all foo with bar',
          old_string: 'foo',
          new_string: 'bar',
          ...(allow_multiple !== undefined && { allow_multiple }),
        };
        const invocation = tool.build(params);
        const result = await invocation.execute({
          abortSignal: new AbortController().signal,
        });

        if (shouldSucceed) {
          expect(result.error).toBeUndefined();
          if (finalContent)
            expect(fs.readFileSync(filePath, 'utf8')).toBe(finalContent);
        } else {
          expect(result.error?.type).toBe(expectedError);
        }
      },
    );
  });

  describe('IDE mode', () => {
    const testFile = 'edit_me.txt';
    let filePath: string;
    let ideClient: any;

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
      ideClient = {
        openDiff: vi.fn(),
        isDiffingEnabled: vi.fn().mockReturnValue(true),
      };
      vi.mocked(IdeClient.getInstance).mockResolvedValue(ideClient);
      (mockConfig as any).getIdeMode = () => true;
    });

    it('should call ideClient.openDiff and update params on confirmation', async () => {
      const initialContent = 'some old content here';
      const newContent = 'some new content here';
      const modifiedContent = 'some modified content here';
      fs.writeFileSync(filePath, initialContent);
      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'test',
        old_string: 'old',
        new_string: 'new',
      };

      ideClient.openDiff.mockResolvedValueOnce({
        status: 'accepted',
        content: modifiedContent,
      });

      const invocation = tool.build(params);
      const confirmation = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );

      expect(ideClient.openDiff).toHaveBeenCalledWith(filePath, newContent);

      if (confirmation && 'onConfirm' in confirmation) {
        await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
      }

      expect(params.old_string).toBe(initialContent);
      expect(params.new_string).toBe(modifiedContent);
    });
  });

  describe('shouldConfirmExecute', () => {
    it('should rethrow calculateEdit errors when the abort signal is triggered', async () => {
      const filePath = path.join(rootDir, 'abort-confirmation.txt');
      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Abort during confirmation',
        old_string: 'old',
        new_string: 'new',
      };

      const invocation = tool.build(params);
      const abortController = new AbortController();
      const abortError = new Error('Abort requested during edit confirmation');

      const calculateSpy = vi
        .spyOn(invocation as any, 'calculateEdit')
        .mockImplementation(async () => {
          if (!abortController.signal.aborted) {
            abortController.abort();
          }
          throw abortError;
        });

      await expect(
        invocation.shouldConfirmExecute(abortController.signal),
      ).rejects.toBe(abortError);

      calculateSpy.mockRestore();
    });
  });

  describe('multiple file edits', () => {
    it('should perform multiple removals and report correct diff stats', async () => {
      const numFiles = 10;
      const files: Array<{
        path: string;
        initialContent: string;
        toRemove: string;
      }> = [];
      const expectedLinesRemoved: number[] = [];
      const actualLinesRemoved: number[] = [];

      // 1. Create 10 files with 5-10 lines each
      for (let i = 0; i < numFiles; i++) {
        const fileName = `test-file-${i}.txt`;
        const filePath = path.join(rootDir, fileName);
        const numLines = Math.floor(Math.random() * 6) + 5; // 5 to 10 lines
        const lines = Array.from(
          { length: numLines },
          (_, j) => `File ${i}, Line ${j + 1}`,
        );
        const content = lines.join('\n') + '\n';

        // Determine which lines to remove (2 or 3 lines)
        const numLinesToRemove = Math.floor(Math.random() * 2) + 2; // 2 or 3
        expectedLinesRemoved.push(numLinesToRemove);
        const startLineToRemove = 1; // Start removing from the second line
        const linesToRemove = lines.slice(
          startLineToRemove,
          startLineToRemove + numLinesToRemove,
        );
        const toRemove = linesToRemove.join('\n') + '\n';

        fs.writeFileSync(filePath, content, 'utf8');
        files.push({
          path: filePath,
          initialContent: content,
          toRemove,
        });
      }

      // 2. Create and execute 10 tool calls for removal
      for (const file of files) {
        const params: EditToolParams = {
          file_path: file.path,
          instruction: `Remove lines from the file`,
          old_string: file.toRemove,
          new_string: '', // Removing the content
          ai_proposed_content: '',
        };
        const invocation = tool.build(params);
        const result = await invocation.execute({
          abortSignal: new AbortController().signal,
        });

        if (
          result.returnDisplay &&
          typeof result.returnDisplay === 'object' &&
          'diffStat' in result.returnDisplay &&
          result.returnDisplay.diffStat
        ) {
          actualLinesRemoved.push(
            result.returnDisplay.diffStat?.model_removed_lines,
          );
        } else if (result.error) {
          throw result.error;
        }
      }

      // 3. Assert that the content was removed from each file
      for (const file of files) {
        const finalContent = fs.readFileSync(file.path, 'utf8');
        const expectedContent = file.initialContent.replace(file.toRemove, '');
        expect(finalContent).toBe(expectedContent);
        expect(finalContent).not.toContain(file.toRemove);
      }

      // 4. Assert that the total number of removed lines matches the diffStat total
      const totalExpectedRemoved = expectedLinesRemoved.reduce(
        (sum, current) => sum + current,
        0,
      );
      const totalActualRemoved = actualLinesRemoved.reduce(
        (sum, current) => sum + current,
        0,
      );
      expect(totalActualRemoved).toBe(totalExpectedRemoved);
    });
  });

  describe('disableLLMCorrection', () => {
    it('should NOT call FixLLMEditWithInstruction when disableLLMCorrection is true', async () => {
      const filePath = path.join(rootDir, 'disable_llm_test.txt');
      fs.writeFileSync(filePath, 'Some content.', 'utf8');

      // Enable the setting
      (mockConfig.getDisableLLMCorrection as Mock).mockReturnValue(true);

      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Replace non-existent text',
        old_string: 'nonexistent',
        new_string: 'replacement',
      };

      const invocation = tool.build(params);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
      expect(mockFixLLMEditWithInstruction).not.toHaveBeenCalled();
    });

    it('should call FixLLMEditWithInstruction when disableLLMCorrection is false', async () => {
      const filePath = path.join(rootDir, 'enable_llm_test.txt');
      fs.writeFileSync(filePath, 'Some content.', 'utf8');

      // Now explicit as it's not the default anymore
      (mockConfig.getDisableLLMCorrection as Mock).mockReturnValue(false);

      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Replace non-existent text',
        old_string: 'nonexistent',
        new_string: 'replacement',
      };

      const invocation = tool.build(params);
      await invocation.execute({ abortSignal: new AbortController().signal });

      expect(mockFixLLMEditWithInstruction).toHaveBeenCalled();
    });

    it('should NOT call FixLLMEditWithInstruction for .json files even when disableLLMCorrection is false', async () => {
      const filePath = path.join(rootDir, 'test.json');
      fs.writeFileSync(filePath, '{"key": "value"}', 'utf8');

      (mockConfig.getDisableLLMCorrection as Mock).mockReturnValue(false);

      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Replace value',
        old_string: 'nonexistent',
        new_string: 'replacement',
      };

      const invocation = tool.build(params);
      await invocation.execute({ abortSignal: new AbortController().signal });

      expect(mockFixLLMEditWithInstruction).not.toHaveBeenCalled();
    });

    it('should NOT call FixLLMEditWithInstruction for .ipynb files even when disableLLMCorrection is false', async () => {
      const filePath = path.join(rootDir, 'notebook.ipynb');
      fs.writeFileSync(filePath, '{"cells": []}', 'utf8');

      (mockConfig.getDisableLLMCorrection as Mock).mockReturnValue(false);

      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Replace cell',
        old_string: 'nonexistent',
        new_string: 'replacement',
      };

      const invocation = tool.build(params);
      await invocation.execute({ abortSignal: new AbortController().signal });

      expect(mockFixLLMEditWithInstruction).not.toHaveBeenCalled();
    });

    it('fails fast without calling FixLLMEditWithInstruction when old_string is empty', async () => {
      const filePath = path.join(rootDir, 'empty_old_string_test.txt');
      fs.writeFileSync(filePath, 'Some content.', 'utf8');

      // Enable LLM correction for this test
      (mockConfig.getDisableLLMCorrection as Mock).mockReturnValue(false);

      const params = {
        file_path: filePath,
        instruction: 'Replace empty text',
        old_string: '   ',
        new_string: 'replacement',
      };

      const invocation = tool.build(params);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(mockFixLLMEditWithInstruction).not.toHaveBeenCalled();
      expect(result.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
      expect(result.error?.message).toContain('ReadFile');
    });
  });

  describe('JIT context discovery', () => {
    it('should append JIT context to output when enabled and context is found', async () => {
      const { discoverJitContext, appendJitContext } = await import(
        './jit-context.js'
      );
      vi.mocked(discoverJitContext).mockResolvedValue('Use the useAuth hook.');
      vi.mocked(appendJitContext).mockImplementation((content, context) => {
        if (!context) return content;
        return `${content}\n\n--- Newly Discovered Project Context ---\n${context}\n--- End Project Context ---`;
      });

      const filePath = path.join(rootDir, 'jit-edit-test.txt');
      const initialContent = 'some old text here';
      fs.writeFileSync(filePath, initialContent, 'utf8');

      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Replace old with new',
        old_string: 'old',
        new_string: 'new',
      };

      const invocation = tool.build(params);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(discoverJitContext).toHaveBeenCalled();
      expect(result.llmContent).toContain('Newly Discovered Project Context');
      expect(result.llmContent).toContain('Use the useAuth hook.');
    });

    it('should not append JIT context when disabled', async () => {
      const { discoverJitContext, appendJitContext } = await import(
        './jit-context.js'
      );
      vi.mocked(discoverJitContext).mockResolvedValue('');
      vi.mocked(appendJitContext).mockImplementation((content, context) => {
        if (!context) return content;
        return `${content}\n\n--- Newly Discovered Project Context ---\n${context}\n--- End Project Context ---`;
      });

      const filePath = path.join(rootDir, 'jit-disabled-edit-test.txt');
      const initialContent = 'some old text here';
      fs.writeFileSync(filePath, initialContent, 'utf8');

      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Replace old with new',
        old_string: 'old',
        new_string: 'new',
      };

      const invocation = tool.build(params);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).not.toContain(
        'Newly Discovered Project Context',
      );
    });
  });

  describe('plan mode', () => {
    it('should allow edits to plans directory when isPlanMode is true', async () => {
      const mockProjectTempDir = path.join(tempDir, 'project');
      fs.mkdirSync(mockProjectTempDir);
      vi.mocked(mockConfig.storage.getProjectTempDir).mockReturnValue(
        mockProjectTempDir,
      );

      const plansDir = path.join(mockProjectTempDir, 'plans');
      fs.mkdirSync(plansDir);

      vi.mocked(mockConfig.isPlanMode).mockReturnValue(true);
      vi.mocked(mockConfig.storage.getPlansDir).mockReturnValue(plansDir);

      const filePath = 'test-file.txt';
      const planFilePath = path.join(plansDir, filePath);
      const initialContent = 'some initial content';
      fs.writeFileSync(planFilePath, initialContent, 'utf8');

      const params: EditToolParams = {
        file_path: filePath,
        instruction: 'Replace initial with new',
        old_string: 'initial',
        new_string: 'new',
      };

      const invocation = tool.build(params);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toMatch(/Successfully modified file/);

      // Verify plan file is written with new content
      expect(fs.readFileSync(planFilePath, 'utf8')).toBe('some new content');

      fs.rmSync(plansDir, { recursive: true, force: true });
    });
  });

  describe('concurrent edits to the same file', () => {
    it('applies both edits rather than losing one', async () => {
      const filePath = path.join(rootDir, 'shared.txt');
      fs.writeFileSync(filePath, 'alpha\nbeta\n', 'utf8');

      const first = tool.build({
        file_path: filePath,
        instruction: 'Uppercase alpha',
        old_string: 'alpha',
        new_string: 'ALPHA',
      });
      const second = tool.build({
        file_path: filePath,
        instruction: 'Uppercase beta',
        old_string: 'beta',
        new_string: 'BETA',
      });

      const signal = new AbortController().signal;
      const results = await Promise.all([
        first.execute({ abortSignal: signal }),
        second.execute({ abortSignal: signal }),
      ]);

      for (const result of results) {
        expect(result.error).toBeUndefined();
      }

      // Both tool calls reported success, so neither edit may be missing.
      const finalContent = fs.readFileSync(filePath, 'utf8');
      expect(finalContent).toContain('ALPHA');
      expect(finalContent).toContain('BETA');
    });

    it('serializes concurrent edits with different path spellings (relative vs absolute)', async () => {
      const fileName = 'spelling.txt';
      const absolutePath = path.join(rootDir, fileName);
      const relativePath = `./${fileName}`;
      fs.writeFileSync(absolutePath, 'line1\nline2\n', 'utf8');

      const first = tool.build({
        file_path: absolutePath,
        instruction: 'Uppercase line1',
        old_string: 'line1',
        new_string: 'LINE1',
      });
      const second = tool.build({
        file_path: relativePath,
        instruction: 'Uppercase line2',
        old_string: 'line2',
        new_string: 'LINE2',
      });

      const signal = new AbortController().signal;
      const results = await Promise.all([
        first.execute({ abortSignal: signal }),
        second.execute({ abortSignal: signal }),
      ]);

      for (const result of results) {
        expect(result.error).toBeUndefined();
      }

      const finalContent = fs.readFileSync(absolutePath, 'utf8');
      expect(finalContent).toContain('LINE1');
      expect(finalContent).toContain('LINE2');
    });

    it('aborts immediately if signal is aborted while waiting for path lock', async () => {
      const filePath = path.join(rootDir, 'abort_test.txt');
      fs.writeFileSync(filePath, 'original content', 'utf8');

      const first = tool.build({
        file_path: filePath,
        instruction: 'Change to first',
        old_string: 'original',
        new_string: 'FIRST',
      });
      const second = tool.build({
        file_path: filePath,
        instruction: 'Change to second',
        old_string: 'original',
        new_string: 'SECOND',
      });

      const controller = new AbortController();

      const p1 = first.execute({ abortSignal: new AbortController().signal });
      controller.abort();
      const p2 = second.execute({ abortSignal: controller.signal });

      await expect(p2).rejects.toThrow('Edit aborted');
      await p1;
    });
  });

  describe('multi-root IDE workspace relative path resolution (b/503364786 / #25527)', () => {
    afterEach(() => {
      ideContextStore.clear();
    });

    it('should create a new file in the active IDE workspace directory (mmm-tools/FLUX) rather than targetDir (data-model-core/mmm)', async () => {
      const mmmRepoDir = path.join(
        tempDir,
        'repogit',
        'data-model-core',
        'mmm',
      );
      const fluxRepoDir = path.join(tempDir, 'repogit', 'mmm-tools', 'FLUX');
      fs.mkdirSync(path.join(mmmRepoDir, 'tests'), { recursive: true });
      fs.mkdirSync(path.join(fluxRepoDir, 'src'), { recursive: true });

      // Even if a file with the same relative path already exists in data-model-core/mmm,
      // creating a new file while active in mmm-tools/FLUX should target mmm-tools/FLUX
      const existingMmmFile = path.join(
        mmmRepoDir,
        'tests',
        'gemini_test_repo_parent.txt',
      );
      fs.writeFileSync(existingMmmFile, 'existing mmm content', 'utf8');

      vi.spyOn(mockConfig, 'getTargetDir').mockReturnValue(mmmRepoDir);
      vi.spyOn(mockConfig, 'getWorkspaceContext').mockReturnValue(
        createMockWorkspaceContext(mmmRepoDir, [fluxRepoDir]),
      );
      vi.spyOn(mockConfig, 'getIdeMode').mockReturnValue(true);

      const activeFluxFile = path.join(fluxRepoDir, 'src', 'index.ts');
      fs.writeFileSync(activeFluxFile, '// active file in FLUX\n', 'utf8');
      ideContextStore.set({
        workspaceState: {
          openFiles: [
            {
              path: activeFluxFile,
              timestamp: Date.now(),
              isActive: true,
            },
          ],
        },
      });

      const invocation = tool.build({
        file_path: 'tests/gemini_test_repo_parent.txt',
        instruction: 'Create test file in FLUX',
        old_string: '',
        new_string: 'new flux content',
      });

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.error).toBeUndefined();
      const expectedFluxFile = path.join(
        fluxRepoDir,
        'tests',
        'gemini_test_repo_parent.txt',
      );
      expect(fs.existsSync(expectedFluxFile)).toBe(true);
      expect(fs.readFileSync(expectedFluxFile, 'utf8')).toBe(
        'new flux content',
      );
      expect(fs.readFileSync(existingMmmFile, 'utf8')).toBe(
        'existing mmm content',
      );
    });
  });
});
