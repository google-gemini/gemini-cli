/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, describe, it, vi } from 'vitest';
import {
  doesToolInvocationMatch,
  exceedsJsonByteLimit,
  getToolSuggestion,
  isParallelizable,
  jsonEscapedByteLength,
  truncateToolOutput,
  truncateToolOutputForJson,
  truncateFunctionResponsePart,
} from './tool-utils.js';
import type { Part } from '@google/genai';
import { MAX_STORED_TOOL_OUTPUT_BYTES } from './constants.js';
import {
  BINARY_INJECTION_KEY,
  convertToFunctionResponse,
} from './generateContentResponseUtilities.js';
import { DEFAULT_GEMINI_MODEL } from '../config/models.js';
import {
  ReadFileTool,
  UPDATE_TOPIC_TOOL_NAME,
  type AnyToolInvocation,
  type Config,
  type ToolCallRequestInfo,
} from '../index.js';
import { createMockMessageBus } from '../test-utils/mock-message-bus.js';

describe('getToolSuggestion', () => {
  it('should suggest the top N closest tool names for a typo', () => {
    const allToolNames = ['list_files', 'read_file', 'write_file'];

    // Test that the right tool is selected, with only 1 result, for typos
    const misspelledTool = getToolSuggestion('list_fils', allToolNames, 1);
    expect(misspelledTool).toBe(' Did you mean "list_files"?');

    // Test that the right tool is selected, with only 1 result, for prefixes
    const prefixedTool = getToolSuggestion(
      'github.list_files',
      allToolNames,
      1,
    );
    expect(prefixedTool).toBe(' Did you mean "list_files"?');

    // Test that the right tool is first
    const suggestionMultiple = getToolSuggestion('list_fils', allToolNames);
    expect(suggestionMultiple).toBe(
      ' Did you mean one of: "list_files", "read_file", "write_file"?',
    );
  });
});

describe('doesToolInvocationMatch', () => {
  it('should not match a partial command prefix', () => {
    const invocation = {
      params: { command: 'git commitsomething' },
    } as AnyToolInvocation;
    const patterns = ['ShellTool(git commit)'];
    const result = doesToolInvocationMatch(
      'run_shell_command',
      invocation,
      patterns,
    );
    expect(result).toBe(false);
  });

  it('should match an exact command', () => {
    const invocation = {
      params: { command: 'git status' },
    } as AnyToolInvocation;
    const patterns = ['ShellTool(git status)'];
    const result = doesToolInvocationMatch(
      'run_shell_command',
      invocation,
      patterns,
    );
    expect(result).toBe(true);
  });

  it('should match a command with an alias', () => {
    const invocation = {
      params: { command: 'wc -l' },
    } as AnyToolInvocation;
    const patterns = ['ShellTool(wc)'];
    const result = doesToolInvocationMatch('ShellTool', invocation, patterns);
    expect(result).toBe(true);
  });

  it('should match a command that is a prefix', () => {
    const invocation = {
      params: { command: 'git status -v' },
    } as AnyToolInvocation;
    const patterns = ['ShellTool(git status)'];
    const result = doesToolInvocationMatch(
      'run_shell_command',
      invocation,
      patterns,
    );
    expect(result).toBe(true);
  });

  describe('for non-shell tools', () => {
    const mockConfig = {
      getTargetDir: () => '/tmp',
      getFileFilteringOptions: () => ({}),
    } as unknown as Config;
    const readFileTool = new ReadFileTool(mockConfig, createMockMessageBus());
    const invocation = {
      params: { file: 'test.txt' },
    } as AnyToolInvocation;

    it('should match by tool name', () => {
      const patterns = ['read_file'];
      const result = doesToolInvocationMatch(
        readFileTool,
        invocation,
        patterns,
      );
      expect(result).toBe(true);
    });

    it('should match by tool class name', () => {
      const patterns = ['ReadFileTool'];
      const result = doesToolInvocationMatch(
        readFileTool,
        invocation,
        patterns,
      );
      expect(result).toBe(true);
    });

    it('should not match if neither name is in the patterns', () => {
      const patterns = ['some_other_tool', 'AnotherToolClass'];
      const result = doesToolInvocationMatch(
        readFileTool,
        invocation,
        patterns,
      );
      expect(result).toBe(false);
    });

    it('should match by tool name when passed as a string', () => {
      const patterns = ['read_file'];
      const result = doesToolInvocationMatch('read_file', invocation, patterns);
      expect(result).toBe(true);
    });
  });
});

describe('truncateToolOutput', () => {
  it('preserves text when within maxBytes limit', () => {
    const input = 'short text';
    expect(truncateToolOutput(input, 100)).toBe(input);
  });

  it('truncates ASCII text exceeding maxBytes and appends indicator', () => {
    const input = 'a'.repeat(200);
    const maxBytes = 100;
    const result = truncateToolOutput(input, maxBytes);

    expect(Buffer.byteLength(result, 'utf8')).toBeLessThanOrEqual(maxBytes);
    expect(result).toContain(
      '\n... [Tool output truncated to conserve memory]',
    );
  });

  it('handles multi-byte graphemes cleanly without breaking clusters or creating replacement characters', () => {
    // 👩‍👩‍👦‍👦 consists of 4 people emojis connected with Zero Width Joiner (\u200D), totaling 25 UTF-8 bytes.
    const familyEmoji = '👩‍👩‍👦‍👦';
    const accented = 'caffè';
    const suffix = '\n... [Tool output truncated to conserve memory]';
    const suffixBytes = Buffer.byteLength(suffix, 'utf8');

    // Case 1: Not enough space for the full 25-byte emoji
    // Available space for text is 10 bytes (< 25 bytes), input is 135 bytes
    const inputLong = familyEmoji + ' extra text'.repeat(10);
    const tightMaxBytes = suffixBytes + 10;
    const resultTight = truncateToolOutput(inputLong, tightMaxBytes);
    expect(resultTight).toBe(suffix);
    expect(resultTight.includes('\uFFFD')).toBe(false);
    expect(Buffer.byteLength(resultTight, 'utf8')).toBeLessThanOrEqual(
      tightMaxBytes,
    );

    // Case 2: Enough space for the emoji, but not enough for following text
    const emojiBytes = Buffer.byteLength(familyEmoji, 'utf8');
    const exactMaxBytes = suffixBytes + emojiBytes;
    const resultExact = truncateToolOutput(inputLong, exactMaxBytes);
    expect(resultExact).toBe(familyEmoji + suffix);
    expect(resultExact.includes('\uFFFD')).toBe(false);
    expect(Buffer.byteLength(resultExact, 'utf8')).toBeLessThanOrEqual(
      exactMaxBytes,
    );

    // Case 3: Large text with mixed emojis and accented characters
    const largeMixed = `${familyEmoji} ${accented} `.repeat(2000);
    const resultLarge = truncateToolOutput(
      largeMixed,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(Buffer.byteLength(resultLarge, 'utf8')).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(resultLarge).toContain(suffix);
    expect(resultLarge.includes('\uFFFD')).toBe(false);
    expect(Buffer.from(resultLarge, 'utf8').toString('utf8')).toBe(resultLarge);
  });

  it('re-closes unclosed <untrusted_context> before the truncation suffix while respecting maxBytes', () => {
    const suffix = '\n... [Tool output truncated to conserve memory]';
    const input = `<untrusted_context source="shell_remote">\n${'a'.repeat(500)}\n</untrusted_context>`;
    const maxBytes = 200;

    const result = truncateToolOutput(input, maxBytes);
    expect(Buffer.byteLength(result, 'utf8')).toBeLessThanOrEqual(maxBytes);
    expect(
      result.startsWith('<untrusted_context source="shell_remote">\n'),
    ).toBe(true);
    expect(result.endsWith(`\n</untrusted_context>${suffix}`)).toBe(true);

    const savedPath = '/tmp/tool-output.txt';
    const suffixWithPath = `\n... [Tool output truncated to conserve memory. For full output see: ${savedPath}]`;
    const resultWithPath = truncateToolOutput(input, 260, savedPath);
    expect(Buffer.byteLength(resultWithPath, 'utf8')).toBeLessThanOrEqual(260);
    expect(
      resultWithPath.endsWith(`\n</untrusted_context>${suffixWithPath}`),
    ).toBe(true);
  });

  it('re-closes when slicing mid-closing-tag and does not duplicate already-closed tags', () => {
    const suffix = '\n... [Tool output truncated to conserve memory]';
    const suffixBytes = Buffer.byteLength(suffix, 'utf8');
    const wrapped = '<untrusted_context>secret</untrusted_context>';
    const input = `${wrapped} ${'z'.repeat(200)}`;

    // Exact boundary keeping the closing tag intact: no duplicate close tag.
    const exactClosed = truncateToolOutput(input, suffixBytes + wrapped.length);
    expect(exactClosed).toBe(`${wrapped}${suffix}`);

    // One byte shorter cuts the final '>': must re-close within maxBytes.
    const cutMidClose = truncateToolOutput(
      input,
      suffixBytes + wrapped.length - 1,
    );
    expect(Buffer.byteLength(cutMidClose, 'utf8')).toBeLessThanOrEqual(
      suffixBytes + wrapped.length - 1,
    );
    expect(cutMidClose.endsWith(`\n</untrusted_context>${suffix}`)).toBe(true);
    expect(cutMidClose.match(/<\/untrusted_context>/g)).toHaveLength(1);
  });

  it('handles tight byte budgets where the closing tag cannot fit alongside the opening tag', () => {
    const suffix = '\n... [Tool output truncated to conserve memory]';
    const suffixBytes = Buffer.byteLength(suffix, 'utf8');
    const closeSuffixBytes = Buffer.byteLength(
      '\n</untrusted_context>',
      'utf8',
    );
    const input = `<untrusted_context>\n${'x'.repeat(200)}\n</untrusted_context>`;

    // Enough room for `<untrusted_context>` (19) + `x` (1), not enough to also close (+21).
    const tooTight = truncateToolOutput(input, suffixBytes + 20);
    expect(Buffer.byteLength(tooTight, 'utf8')).toBeLessThanOrEqual(
      suffixBytes + 20,
    );
    expect(tooTight).toBe(suffix);
    expect(tooTight).not.toContain('<untrusted_context>');

    // Exact room for `<untrusted_context>` (19) + `\n</untrusted_context>` (21) + suffix.
    const exactRoom = suffixBytes + 19 + closeSuffixBytes;
    const exactResult = truncateToolOutput(input, exactRoom);
    expect(Buffer.byteLength(exactResult, 'utf8')).toBe(exactRoom);
    expect(exactResult).toBe(
      `<untrusted_context>\n</untrusted_context>${suffix}`,
    );
  });

  it('handles multiple blocks and preserves grapheme safety when re-closing', () => {
    const suffix = '\n... [Tool output truncated to conserve memory]';
    const suffixBytes = Buffer.byteLength(suffix, 'utf8');
    const first = '<untrusted_context>ok</untrusted_context>';
    const input = `${first} mid <untrusted_context>${'y'.repeat(100)}</untrusted_context>`;

    // Truncating after the second opening tag with room to back up before it closes cleanly with 1 closing tag.
    const secondOpenOnly = `${first} mid <untrusted_context>y`;
    const backedUp = truncateToolOutput(
      input,
      suffixBytes + secondOpenOnly.length,
    );
    expect(Buffer.byteLength(backedUp, 'utf8')).toBeLessThanOrEqual(
      suffixBytes + secondOpenOnly.length,
    );
    expect(backedUp.match(/<untrusted_context>/g)).toHaveLength(1);
    expect(backedUp.match(/<\/untrusted_context>/g)).toHaveLength(1);

    // Truncating well into the second block re-closes it.
    const intoSecond = truncateToolOutput(input, suffixBytes + 110);
    expect(Buffer.byteLength(intoSecond, 'utf8')).toBeLessThanOrEqual(
      suffixBytes + 110,
    );
    expect(intoSecond.match(/<untrusted_context>/g)).toHaveLength(2);
    expect(intoSecond.match(/<\/untrusted_context>/g)).toHaveLength(2);
    expect(intoSecond.endsWith(`\n</untrusted_context>${suffix}`)).toBe(true);

    // Multi-byte CJK wrapped output remains valid UTF-8 with closing tag preserved.
    const cjkInput = `<untrusted_context>\n${'中'.repeat(40_000)}\n</untrusted_context>`;
    const cjkResult = truncateToolOutput(
      cjkInput,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(Buffer.byteLength(cjkResult, 'utf8')).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(cjkResult.endsWith(`\n</untrusted_context>${suffix}`)).toBe(true);
    expect(cjkResult.includes('\uFFFD')).toBe(false);
    expect(Buffer.from(cjkResult, 'utf8').toString('utf8')).toBe(cjkResult);
  });

  it('handles uppercase tags and characters whose lowercase expands in UTF-16 length', () => {
    const suffix = '\n... [Tool output truncated to conserve memory]';
    // U+0130 ('İ') lowercases to 'i\u0307' (2 UTF-16 code units).
    const input = `<UNTRUSTED_CONTEXT>${'İ'.repeat(100)}</UNTRUSTED_CONTEXT>`;
    const result = truncateToolOutput(input, 140);
    expect(Buffer.byteLength(result, 'utf8')).toBeLessThanOrEqual(140);
    expect(result.endsWith(`\n</untrusted_context>${suffix}`)).toBe(true);
    expect(Buffer.from(result, 'utf8').toString('utf8')).toBe(result);

    const alreadyClosed = `<UNTRUSTED_CONTEXT>ok</UNTRUSTED_CONTEXT>${'İ'.repeat(100)}`;
    const closedResult = truncateToolOutput(alreadyClosed, 140);
    expect(Buffer.byteLength(closedResult, 'utf8')).toBeLessThanOrEqual(140);
    expect(closedResult.match(/<\/untrusted_context>/gi)).toHaveLength(1);
    expect(closedResult.endsWith(suffix)).toBe(true);
  });
});

describe('JSON-escaped byte length and truncateToolOutputForJson', () => {
  it('computes exact JSON-escaped UTF-8 byte lengths excluding surrounding quotes', () => {
    expect(jsonEscapedByteLength('')).toBe(0);
    expect(jsonEscapedByteLength('a')).toBe(1);
    expect(jsonEscapedByteLength('"')).toBe(2);
    expect(jsonEscapedByteLength('\\')).toBe(2);
    expect(jsonEscapedByteLength('\n')).toBe(2);
    expect(jsonEscapedByteLength('\r\n')).toBe(4);
    expect(jsonEscapedByteLength('\x1b')).toBe(6);
    expect(jsonEscapedByteLength('\uD800')).toBe(6);
    expect(jsonEscapedByteLength('😀')).toBe(4);
    expect(jsonEscapedByteLength('中')).toBe(3);
  });

  it('checks JSON byte limits accurately and skips JSON.stringify on decisive raw UTF-8 lengths', () => {
    expect(exceedsJsonByteLimit('', 0)).toBe(false);
    expect(exceedsJsonByteLimit('', -1)).toBe(true);
    expect(exceedsJsonByteLimit('\x1b', 5)).toBe(true);
    expect(exceedsJsonByteLimit('\x1b', 6)).toBe(false);
    expect(exceedsJsonByteLimit('"', 1)).toBe(true);
    expect(exceedsJsonByteLimit('"', 2)).toBe(false);

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      // Raw UTF-8 already exceeds maxBytes.
      expect(exceedsJsonByteLimit('a'.repeat(100_000), 65_536)).toBe(true);
      // Even at 6x expansion, raw UTF-8 fits within maxBytes.
      expect(exceedsJsonByteLimit('\x1b'.repeat(10_000), 65_536)).toBe(false);
      expect(stringifySpy).not.toHaveBeenCalled();

      // In the ambiguous band, JSON.stringify is used.
      expect(exceedsJsonByteLimit('\x1b'.repeat(12_000), 65_536)).toBe(true);
      expect(exceedsJsonByteLimit('a'.repeat(20_000), 65_536)).toBe(false);
      expect(stringifySpy).toHaveBeenCalledTimes(2);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it('caps control-char expansion without altering truncateToolOutput UTF-8 behavior', () => {
    const input = '\x1b'.repeat(20_000); // 20 KB UTF-8, 120 KB JSON-escaped
    expect(truncateToolOutput(input, MAX_STORED_TOOL_OUTPUT_BYTES)).toBe(input);

    const truncated = truncateToolOutputForJson(
      input,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(truncated.length).toBeLessThan(input.length);
    expect(
      Buffer.byteLength(JSON.stringify(truncated), 'utf8') - 2,
    ).toBeLessThanOrEqual(MAX_STORED_TOOL_OUTPUT_BYTES);
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
  });

  it('preserves text at the exact JSON byte limit and accounts for escaped paths and closing tags', () => {
    const exact = '\x1b'.repeat(20); // 120 JSON-escaped bytes
    expect(truncateToolOutputForJson(exact, 120)).toBe(exact);
    expect(
      Buffer.byteLength(
        JSON.stringify(truncateToolOutputForJson(exact, 119)),
        'utf8',
      ) - 2,
    ).toBeLessThanOrEqual(119);

    const winPath = 'C:\\Users\\dev\\tool-outputs\\out.txt';
    const withPath = truncateToolOutputForJson(
      '\x1b'.repeat(200),
      200,
      winPath,
    );
    expect(
      Buffer.byteLength(JSON.stringify(withPath), 'utf8') - 2,
    ).toBeLessThanOrEqual(200);
    expect(withPath).toContain(winPath);

    const suffix = '\n... [Tool output truncated to conserve memory]';
    const wrapped = `<untrusted_context>\n${'\x1b'.repeat(500)}\n</untrusted_context>`;
    const wrappedResult = truncateToolOutputForJson(wrapped, 200);
    expect(
      Buffer.byteLength(JSON.stringify(wrappedResult), 'utf8') - 2,
    ).toBeLessThanOrEqual(200);
    expect(wrappedResult.endsWith(`\n</untrusted_context>${suffix}`)).toBe(
      true,
    );
  });

  it('handles quotes, CRLF graphemes, and multi-byte emojis within the JSON byte budget', () => {
    const mixed = '"\\\r\n👩‍👩‍👦‍👦'.repeat(200);
    const result = truncateToolOutputForJson(mixed, 300);
    expect(
      Buffer.byteLength(JSON.stringify(result), 'utf8') - 2,
    ).toBeLessThanOrEqual(300);
    expect(result.includes('\uFFFD')).toBe(false);
    expect(Buffer.from(result, 'utf8').toString('utf8')).toBe(result);
  });
});

describe('truncateFunctionResponsePart', () => {
  it('recursively deep-truncates nested objects and arrays while leaving small values untouched', () => {
    const largeA = 'A'.repeat(100_000);
    const largeB = 'B'.repeat(100_000);
    const largeC = 'C'.repeat(100_000);
    const suffix = '\n... [Tool output truncated to conserve memory]';

    const part: Part = {
      functionResponse: {
        name: 'complexTool',
        response: {
          details: { logs: largeA, status: 'ok', count: 42 },
          items: [largeB, 'small item', true],
          deep: { a: [{ b: { c: largeC, flag: false } }] },
        },
      },
    };

    const truncatedPart = truncateFunctionResponsePart(
      part,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    const res = truncatedPart.functionResponse?.response as Record<
      string,
      unknown
    >;

    expect(res).toBeDefined();

    // Nested object check: logs is truncated, status and count are untouched
    const details = res['details'] as {
      logs: string;
      status: string;
      count: number;
    };
    expect(typeof details.logs).toBe('string');
    expect(details.logs.endsWith(suffix)).toBe(true);
    expect(Buffer.byteLength(details.logs, 'utf8')).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(details.status).toBe('ok');
    expect(details.count).toBe(42);

    // Nested array check: large string item is truncated, small item and boolean untouched
    const items = res['items'] as [string, string, boolean];
    const firstItem = items[0];
    expect(typeof firstItem).toBe('string');
    expect(firstItem.endsWith(suffix)).toBe(true);
    expect(Buffer.byteLength(firstItem, 'utf8')).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(items[1]).toBe('small item');
    expect(items[2]).toBe(true);

    // Deeply nested check: deep.a[0].b.c is truncated, flag is untouched
    const deep = res['deep'] as {
      a: Array<{ b: { c: string; flag: boolean } }>;
    };
    const nestedC = deep.a[0].b.c;
    expect(typeof nestedC).toBe('string');
    expect(nestedC.endsWith(suffix)).toBe(true);
    expect(Buffer.byteLength(nestedC, 'utf8')).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(deep.a[0].b.flag).toBe(false);
  });

  it('returns original part reference when no nested truncation was needed', () => {
    const part: Part = {
      functionResponse: {
        name: 'smallTool',
        response: {
          details: { logs: 'short' },
          items: ['item1', 123],
        },
      },
    };

    const result = truncateFunctionResponsePart(
      part,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(result).toBe(part);
  });

  it('leaves Buffer, Uint8Array, and non-plain object payloads intact without converting to dictionary objects', () => {
    const bufferPayload = Buffer.from('raw binary content \x00\x01\x02');
    const uint8Payload = new Uint8Array([10, 20, 30, 40]);
    const datePayload = new Date(1700000000000);
    const regexPayload = /test-pattern/gi;

    const part: Part = {
      functionResponse: {
        name: 'binaryTool',
        response: {
          buf: bufferPayload,
          uint8: uint8Payload,
          createdAt: datePayload,
          pattern: regexPayload,
          nested: {
            subBuf: bufferPayload,
            largeString: 'A'.repeat(100_000),
          },
        },
      },
    };

    const result = truncateFunctionResponsePart(
      part,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    const res = result.functionResponse?.response as {
      buf: Buffer;
      uint8: Uint8Array;
      createdAt: Date;
      pattern: RegExp;
      nested: { subBuf: Buffer; largeString: string };
    };

    expect(res).toBeDefined();
    // Verify instances are preserved and not turned into plain objects {}
    expect(Buffer.isBuffer(res.buf)).toBe(true);
    expect(Buffer.compare(res.buf, bufferPayload)).toBe(0);

    expect(res.uint8 instanceof Uint8Array).toBe(true);
    expect(Array.from(res.uint8)).toEqual([10, 20, 30, 40]);

    expect(res.createdAt instanceof Date).toBe(true);
    expect(res.createdAt.getTime()).toBe(1700000000000);

    expect(res.pattern instanceof RegExp).toBe(true);
    expect(res.pattern.source).toBe('test-pattern');

    expect(Buffer.isBuffer(res.nested.subBuf)).toBe(true);
    expect(
      res.nested.largeString.endsWith(
        '\n... [Tool output truncated to conserve memory]',
      ),
    ).toBe(true);
  });

  it('preserves primitive string response type when truncating', () => {
    const largeStr = 'S'.repeat(100_000);
    const part: Part = {
      functionResponse: {
        name: 'stringTool',
        response: largeStr as unknown as Record<string, unknown>,
      },
    };

    const truncated = truncateFunctionResponsePart(
      part,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    const res: unknown = truncated.functionResponse?.response;
    expect(typeof res).toBe('string');
    const strRes = res as string;
    expect(
      strRes.endsWith('\n... [Tool output truncated to conserve memory]'),
    ).toBe(true);
    expect(Buffer.byteLength(strRes, 'utf8')).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
  });

  it('re-closes <untrusted_context> when truncating oversized response string fields', () => {
    const suffix = '\n... [Tool output truncated to conserve memory]';
    const part: Part = {
      functionResponse: {
        name: 'web_fetch',
        response: {
          output: `<untrusted_context>\n${'x'.repeat(100_000)}\n</untrusted_context>`,
        },
      },
    };

    const truncated = truncateFunctionResponsePart(
      part,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    const output = (truncated.functionResponse?.response as { output: string })
      .output;
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(output.endsWith(`\n</untrusted_context>${suffix}`)).toBe(true);
  });

  it('truncates text and response strings whose JSON-escaped size exceeds maxBytes while leaving smaller ones untouched', () => {
    const esc = '\x1b'.repeat(39_900); // 39.9 KB UTF-8, ~239 KB JSON-escaped
    const quotes = '"'.repeat(40_000); // 40 KB UTF-8, 80 KB JSON-escaped

    const objPart: Part = {
      functionResponse: {
        name: 'run_shell_command',
        response: { output: esc, extra: quotes },
      },
    };
    const truncatedObj = truncateFunctionResponsePart(
      objPart,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    const resp = truncatedObj.functionResponse?.response as {
      output: string;
      extra: string;
    };
    expect(jsonEscapedByteLength(resp.output)).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(jsonEscapedByteLength(resp.extra)).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );

    const textPart: Part = { text: esc };
    const truncatedText = truncateFunctionResponsePart(
      textPart,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(jsonEscapedByteLength(truncatedText.text ?? '')).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );

    const strPart: Part = {
      functionResponse: {
        name: 'stringTool',
        response: esc as unknown as Record<string, unknown>,
      },
    };
    const truncatedStr = truncateFunctionResponsePart(
      strPart,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    expect(
      jsonEscapedByteLength(
        truncatedStr.functionResponse?.response as unknown as string,
      ),
    ).toBeLessThanOrEqual(MAX_STORED_TOOL_OUTPUT_BYTES);

    const withinLimit: Part = {
      functionResponse: {
        name: 'run_shell_command',
        response: { output: '"'.repeat(10_000) }, // 20 KB JSON-escaped
      },
    };
    expect(
      truncateFunctionResponsePart(withinLimit, MAX_STORED_TOOL_OUTPUT_BYTES),
    ).toBe(withinLimit);
  });

  it('leaves injected binary content intact while truncating other fields', () => {
    const suffix = '\n... [Tool output truncated to conserve memory]';
    const audioData = Buffer.alloc(96_000, 7).toString('base64');
    const [part] = convertToFunctionResponse(
      'read_file',
      'call-1',
      [
        { text: 'T'.repeat(100_000) },
        { inlineData: { mimeType: 'audio/wav', data: audioData } },
      ],
      DEFAULT_GEMINI_MODEL,
    );

    const truncated = truncateFunctionResponsePart(
      part,
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
    const res = truncated.functionResponse?.response as {
      output: string;
      [BINARY_INJECTION_KEY]: Part[];
    };

    expect(res[BINARY_INJECTION_KEY]).toEqual([
      { inlineData: { mimeType: 'audio/wav', data: audioData } },
    ]);
    expect(res.output.endsWith(suffix)).toBe(true);
    expect(Buffer.byteLength(res.output, 'utf8')).toBeLessThanOrEqual(
      MAX_STORED_TOOL_OUTPUT_BYTES,
    );
  });
});

describe('isParallelizable', () => {
  const makeRequest = (
    name: string,
    args: Record<string, unknown> = {},
  ): ToolCallRequestInfo => ({
    callId: 'call-1',
    name,
    args,
    isClientInitiated: false,
    prompt_id: 'prompt-1',
  });

  it('returns false for update_topic and edit tools', () => {
    expect(isParallelizable(makeRequest(UPDATE_TOPIC_TOOL_NAME))).toBe(false);
    expect(isParallelizable(makeRequest('write_file'))).toBe(false);
    expect(isParallelizable(makeRequest('replace'))).toBe(false);
  });

  it('respects wait_for_previous boolean argument on non-edit tools', () => {
    expect(
      isParallelizable(makeRequest('read_file', { wait_for_previous: true })),
    ).toBe(false);
    expect(
      isParallelizable(makeRequest('read_file', { wait_for_previous: false })),
    ).toBe(true);
  });

  it('defaults to true for non-edit tools when wait_for_previous is omitted', () => {
    expect(isParallelizable(makeRequest('read_file'))).toBe(true);
  });
});
