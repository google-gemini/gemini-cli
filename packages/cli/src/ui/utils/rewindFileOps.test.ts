/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs/promises';
import {
  calculateTurnStats,
  calculateRewindImpact,
  isToolResponseMessage,
  revertFileChanges,
} from './rewindFileOps.js';
import {
  coreEvents,
  CoreToolCallStatus,
  type ConversationRecord,
  type FileDiff,
  type MessageRecord,
  type ToolCallRecord,
} from '@google/gemini-cli-core';

// Mock fs/promises
vi.mock('node:fs/promises', () => ({
  default: {
    readFile: vi.fn(),
    writeFile: vi.fn(),
    rm: vi.fn(),
    unlink: vi.fn(),
  },
}));

// Mock @google/gemini-cli-core
vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    debugLogger: {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    getFileDiffFromResultDisplay: vi.fn(actual.getFileDiffFromResultDisplay),
    computeModelAddedAndRemovedLines: vi.fn(
      actual.computeModelAddedAndRemovedLines,
    ),
  };
});

function edit(
  status: CoreToolCallStatus,
  resultDisplay: FileDiff | string,
): ToolCallRecord {
  return {
    id: `edit-${status}`,
    name: 'replace',
    args: {},
    timestamp: '1',
    status,
    resultDisplay,
  };
}

describe('rewindFileOps', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(coreEvents, 'emitFeedback');
  });

  describe('tool call status', () => {
    const readCall: ToolCallRecord = {
      id: 'read',
      name: 'read_file',
      args: {},
      timestamp: '1',
      status: CoreToolCallStatus.Success,
      resultDisplay: 'line1\nline2\nline3\n',
    };
    const removeLastLine = {
      fileName: 'test.ts',
      filePath: '/abs/path/test.ts',
      originalContent: 'line1\nline2\nline3\n',
      newContent: 'line1\nline2\n',
      fileDiff: '@@ -1,3 +1,2 @@\n line1\n line2\n-line3\n',
      diffStat: {
        model_added_lines: 0,
        model_removed_lines: 1,
        model_added_chars: 0,
        model_removed_chars: 6,
        user_added_lines: 0,
        user_removed_lines: 0,
        user_added_chars: 0,
        user_removed_chars: 0,
      },
    } satisfies FileDiff;
    const appendLastLine = {
      ...removeLastLine,
      originalContent: removeLastLine.newContent,
      newContent: removeLastLine.originalContent,
      fileDiff: '@@ -1,2 +1,3 @@\n line1\n line2\n+line3\n',
      diffStat: {
        ...removeLastLine.diffStat,
        model_added_lines: 1,
        model_removed_lines: 0,
        model_added_chars: 6,
        model_removed_chars: 0,
      },
    };
    const applied = edit(CoreToolCallStatus.Success, appendLastLine);
    const rejectedOtherFile = edit(CoreToolCallStatus.Cancelled, {
      ...removeLastLine,
      fileName: 'other.ts',
      filePath: '/abs/path/other.ts',
    });

    function conversationWithTurns(
      ...turns: ToolCallRecord[][]
    ): ConversationRecord {
      return {
        sessionId: 'session',
        projectHash: 'hash',
        startTime: '1',
        lastUpdated: '2',
        messages: turns.flatMap<MessageRecord>((toolCalls, index) => [
          {
            type: 'user',
            id: `user-${index}`,
            timestamp: '1',
            content: 'Edit',
          },
          {
            type: 'gemini',
            id: `gemini-${index}`,
            timestamp: '2',
            content: '',
            toolCalls,
          },
        ]),
      };
    }

    it.each([
      CoreToolCallStatus.Cancelled,
      CoreToolCallStatus.Error,
      CoreToolCallStatus.Executing,
    ])('does not count or revert a %s EOF deletion', async (status) => {
      const conversation = conversationWithTurns([
        readCall,
        edit(status, removeLastLine),
      ]);
      const target = conversation.messages[0];
      vi.mocked(fs.readFile).mockResolvedValue(removeLastLine.originalContent);

      expect(calculateTurnStats(conversation, target)).toBeNull();
      expect(calculateRewindImpact(conversation, target)).toBeNull();
      await revertFileChanges(conversation, target.id);

      expect(fs.readFile).not.toHaveBeenCalled();
      expect(fs.writeFile).not.toHaveBeenCalled();
      expect(fs.unlink).not.toHaveBeenCalled();
    });

    it('counts only successful edits within a turn', () => {
      const conversation = conversationWithTurns([rejectedOtherFile, applied]);
      const target = conversation.messages[0];

      expect(calculateTurnStats(conversation, target)).toEqual({
        fileCount: 1,
        addedLines: 1,
        removedLines: 0,
      });
    });

    it('includes only successful edits in cumulative stats and details', () => {
      const conversation = conversationWithTurns(
        [applied],
        [rejectedOtherFile, edit(CoreToolCallStatus.Error, removeLastLine)],
      );
      const target = conversation.messages[0];

      expect(calculateRewindImpact(conversation, target)).toEqual({
        fileCount: 1,
        addedLines: 1,
        removedLines: 0,
        details: [{ fileName: 'test.ts', diff: appendLastLine.fileDiff }],
      });
    });

    it('reverts only the applied edit on the same file', async () => {
      const conversation = conversationWithTurns(
        [applied],
        [edit(CoreToolCallStatus.Cancelled, removeLastLine)],
      );
      vi.mocked(fs.readFile).mockResolvedValue(appendLastLine.newContent);

      await revertFileChanges(conversation, conversation.messages[0].id);

      expect(fs.readFile).toHaveBeenCalledTimes(1);
      expect(fs.writeFile).toHaveBeenCalledTimes(1);
      expect(fs.writeFile).toHaveBeenCalledWith(
        appendLastLine.filePath,
        appendLastLine.originalContent,
      );
      expect(fs.unlink).not.toHaveBeenCalled();
    });
  });

  describe('calculateTurnStats', () => {
    it('returns null if no edits found after user message', () => {
      const userMsg = { type: 'user' } as unknown as MessageRecord;
      const conversation = {
        messages: [
          userMsg,
          { type: 'gemini', text: 'Hello' } as unknown as MessageRecord,
        ],
      };
      const result = calculateTurnStats(
        conversation as unknown as ConversationRecord,
        userMsg,
      );
      expect(result).toBeNull();
    });

    it('calculates stats for single turn correctly', async () => {
      const { getFileDiffFromResultDisplay, computeModelAddedAndRemovedLines } =
        await import('@google/gemini-cli-core');
      vi.mocked(getFileDiffFromResultDisplay).mockReturnValue({
        filePath: 'test.ts',
        fileName: 'test.ts',
        originalContent: 'old',
        newContent: 'new',
        isNewFile: false,
        diffStat: {
          model_added_lines: 0,
          model_removed_lines: 0,
          model_added_chars: 0,
          model_removed_chars: 0,
          user_added_lines: 0,
          user_removed_lines: 0,
          user_added_chars: 0,
          user_removed_chars: 0,
        },
        fileDiff: 'diff',
      });
      vi.mocked(computeModelAddedAndRemovedLines).mockReturnValue({
        addedLines: 3,
        removedLines: 3,
      });

      const userMsg = { type: 'user' } as unknown as MessageRecord;
      const conversation = {
        messages: [
          userMsg,
          {
            type: 'gemini',
            toolCalls: [edit(CoreToolCallStatus.Success, 'diff')],
          } as unknown as MessageRecord,
        ],
      };

      const result = calculateTurnStats(
        conversation as unknown as ConversationRecord,
        userMsg,
      );
      expect(result).toEqual({
        fileCount: 1,
        addedLines: 3,
        removedLines: 3,
      });
    });

    it('aggregates stats across multiple tool rounds separated by tool responses', async () => {
      const { getFileDiffFromResultDisplay, computeModelAddedAndRemovedLines } =
        await import('@google/gemini-cli-core');
      vi.mocked(getFileDiffFromResultDisplay).mockImplementation(
        (resultDisplay) =>
          ({
            filePath: String(resultDisplay),
            fileName: String(resultDisplay),
            originalContent: 'old',
            newContent: 'new',
            isNewFile: false,
            diffStat: {
              model_added_lines: 0,
              model_removed_lines: 0,
              model_added_chars: 0,
              model_removed_chars: 0,
              user_added_lines: 0,
              user_removed_lines: 0,
              user_added_chars: 0,
              user_removed_chars: 0,
            },
            fileDiff: 'diff',
          }) as ReturnType<typeof getFileDiffFromResultDisplay>,
      );
      vi.mocked(computeModelAddedAndRemovedLines).mockReturnValue({
        addedLines: 2,
        removedLines: 1,
      });

      const userMsg = {
        type: 'user',
        content: [{ text: 'Edit both files' }],
      } as unknown as MessageRecord;
      const toolResponse = (id: string) =>
        ({
          type: 'user',
          content: [
            { functionResponse: { id, name: 'replace', response: {} } },
          ],
        }) as unknown as MessageRecord;
      const editRound = (file: string) =>
        ({
          type: 'gemini',
          toolCalls: [edit(CoreToolCallStatus.Success, file)],
        }) as unknown as MessageRecord;
      const nextUserMsg = {
        type: 'user',
        content: [{ text: 'Next prompt' }],
      } as unknown as MessageRecord;

      const conversation = {
        messages: [
          userMsg,
          editRound('a.ts'),
          toolResponse('1'),
          editRound('b.ts'),
          toolResponse('2'),
          nextUserMsg,
          editRound('c.ts'),
        ],
      };

      const result = calculateTurnStats(
        conversation as unknown as ConversationRecord,
        userMsg,
      );
      expect(result).toEqual({
        fileCount: 2,
        addedLines: 4,
        removedLines: 2,
      });
    });
  });

  describe('isToolResponseMessage', () => {
    const userMessage = (content: unknown) =>
      ({ type: 'user', content }) as unknown as MessageRecord;
    const functionResponsePart = {
      functionResponse: { id: '1', name: 'read_file', response: {} },
    };

    it('returns true for a message with only functionResponse parts', () => {
      expect(
        isToolResponseMessage(
          userMessage([functionResponsePart, functionResponsePart]),
        ),
      ).toBe(true);
    });

    it('returns true when functionResponse parts carry binary siblings', () => {
      expect(
        isToolResponseMessage(
          userMessage([
            functionResponsePart,
            { inlineData: { mimeType: 'image/png', data: 'abc' } },
            { fileData: { mimeType: 'video/mp4', fileUri: 'gs://x' } },
          ]),
        ),
      ).toBe(true);
    });

    it('returns false when functionResponse parts are mixed with user text', () => {
      expect(
        isToolResponseMessage(
          userMessage([functionResponsePart, { text: 'Do something else' }]),
        ),
      ).toBe(false);
    });

    it('returns false for plain text user messages', () => {
      expect(isToolResponseMessage(userMessage('hello'))).toBe(false);
      expect(isToolResponseMessage(userMessage([{ text: 'hello' }]))).toBe(
        false,
      );
    });

    it('returns false for empty or binary-only user messages', () => {
      expect(isToolResponseMessage(userMessage([]))).toBe(false);
      expect(
        isToolResponseMessage(
          userMessage([{ inlineData: { mimeType: 'image/png', data: 'a' } }]),
        ),
      ).toBe(false);
    });

    it('returns false for non-user messages', () => {
      expect(
        isToolResponseMessage({
          type: 'gemini',
          content: [functionResponsePart],
        } as unknown as MessageRecord),
      ).toBe(false);
    });
  });

  describe('calculateRewindImpact', () => {
    it('calculates cumulative stats across multiple turns', async () => {
      const { getFileDiffFromResultDisplay, computeModelAddedAndRemovedLines } =
        await import('@google/gemini-cli-core');
      vi.mocked(getFileDiffFromResultDisplay)
        .mockReturnValueOnce({
          filePath: 'file1.ts',
          fileName: 'file1.ts',
          originalContent: '123',
          newContent: '12345',
          isNewFile: false,
          diffStat: {
            model_added_lines: 0,
            model_removed_lines: 0,
            model_added_chars: 0,
            model_removed_chars: 0,
            user_added_lines: 0,
            user_removed_lines: 0,
            user_added_chars: 0,
            user_removed_chars: 0,
          },
          fileDiff: 'diff1',
        })
        .mockReturnValueOnce({
          filePath: 'file2.ts',
          fileName: 'file2.ts',
          originalContent: 'abc',
          newContent: 'abcd',
          isNewFile: true,
          diffStat: {
            model_added_lines: 0,
            model_removed_lines: 0,
            model_added_chars: 0,
            model_removed_chars: 0,
            user_added_lines: 0,
            user_removed_lines: 0,
            user_added_chars: 0,
            user_removed_chars: 0,
          },
          fileDiff: 'diff2',
        });

      vi.mocked(computeModelAddedAndRemovedLines)
        .mockReturnValueOnce({ addedLines: 5, removedLines: 3 })
        .mockReturnValueOnce({ addedLines: 4, removedLines: 0 });

      const userMsg = { type: 'user' } as unknown as MessageRecord;
      const conversation = {
        messages: [
          userMsg,
          {
            type: 'gemini',
            toolCalls: [edit(CoreToolCallStatus.Success, 'd1')],
          } as unknown as MessageRecord,
          {
            type: 'user',
          } as unknown as MessageRecord,
          {
            type: 'gemini',
            toolCalls: [edit(CoreToolCallStatus.Success, 'd2')],
          } as unknown as MessageRecord,
        ],
      };

      const result = calculateRewindImpact(
        conversation as unknown as ConversationRecord,
        userMsg,
      );
      expect(result).toEqual({
        fileCount: 2,
        addedLines: 9, // 5 + 4
        removedLines: 3, // 3 + 0
        details: [
          { fileName: 'file1.ts', diff: 'diff1' },
          { fileName: 'file2.ts', diff: 'diff2' },
        ],
      });
    });
  });

  describe('revertFileChanges', () => {
    it('does nothing if message not found', async () => {
      await revertFileChanges(
        { messages: [] } as unknown as ConversationRecord,
        'missing',
      );
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    it('reverts exact match', async () => {
      const { getFileDiffFromResultDisplay } = await import(
        '@google/gemini-cli-core'
      );
      vi.mocked(getFileDiffFromResultDisplay).mockReturnValue({
        filePath: '/abs/path/test.ts',
        fileName: 'test.ts',
        originalContent: 'ORIGINAL_CONTENT',
        newContent: 'NEW_CONTENT',
        isNewFile: false,
        diffStat: {
          model_added_lines: 0,
          model_removed_lines: 0,
          model_added_chars: 0,
          model_removed_chars: 0,
          user_added_lines: 0,
          user_removed_lines: 0,
          user_added_chars: 0,
          user_removed_chars: 0,
        },
        fileDiff: 'diff',
      });

      const userMsg = {
        type: 'user',
        id: 'target',
      } as unknown as MessageRecord;
      const conversation = {
        messages: [
          userMsg,
          {
            type: 'gemini',
            toolCalls: [edit(CoreToolCallStatus.Success, 'diff')],
          } as unknown as MessageRecord,
        ],
      };

      vi.mocked(fs.readFile).mockResolvedValue('NEW_CONTENT');

      await revertFileChanges(
        conversation as unknown as ConversationRecord,
        'target',
      );

      expect(fs.writeFile).toHaveBeenCalledWith(
        '/abs/path/test.ts',
        'ORIGINAL_CONTENT',
      );
    });

    it('deletes new file on revert', async () => {
      const { getFileDiffFromResultDisplay } = await import(
        '@google/gemini-cli-core'
      );
      vi.mocked(getFileDiffFromResultDisplay).mockReturnValue({
        filePath: '/abs/path/new.ts',
        fileName: 'new.ts',
        originalContent: '',
        newContent: 'SOME_CONTENT',
        isNewFile: true,
        diffStat: {
          model_added_lines: 0,
          model_removed_lines: 0,
          model_added_chars: 0,
          model_removed_chars: 0,
          user_added_lines: 0,
          user_removed_lines: 0,
          user_added_chars: 0,
          user_removed_chars: 0,
        },
        fileDiff: 'diff',
      });

      const userMsg = {
        type: 'user',
        id: 'target',
      } as unknown as MessageRecord;
      const conversation = {
        messages: [
          userMsg,
          {
            type: 'gemini',
            toolCalls: [edit(CoreToolCallStatus.Success, 'diff')],
          } as unknown as MessageRecord,
        ],
      };

      vi.mocked(fs.readFile).mockResolvedValue('SOME_CONTENT');

      await revertFileChanges(
        conversation as unknown as ConversationRecord,
        'target',
      );

      expect(fs.unlink).toHaveBeenCalledWith('/abs/path/new.ts');
    });

    it('handles smart revert (patching) successfully', async () => {
      const { getFileDiffFromResultDisplay } = await import(
        '@google/gemini-cli-core'
      );
      vi.mocked(getFileDiffFromResultDisplay).mockReturnValue({
        filePath: '/abs/path/test.ts',
        fileName: 'test.ts',
        originalContent: 'LINE1\nLINE2\nLINE3',
        newContent: 'LINE1\nEDITED\nLINE3',
        isNewFile: false,
        diffStat: {
          model_added_lines: 0,
          model_removed_lines: 0,
          model_added_chars: 0,
          model_removed_chars: 0,
          user_added_lines: 0,
          user_removed_lines: 0,
          user_added_chars: 0,
          user_removed_chars: 0,
        },
        fileDiff: 'diff',
      });

      const userMsg = {
        type: 'user',
        id: 'target',
      } as unknown as MessageRecord;
      const conversation = {
        messages: [
          userMsg,
          {
            type: 'gemini',
            toolCalls: [edit(CoreToolCallStatus.Success, 'diff')],
          } as unknown as MessageRecord,
        ],
      };

      // Current content has FURTHER changes
      vi.mocked(fs.readFile).mockResolvedValue('LINE1\nEDITED\nLINE3\nNEWLINE');

      await revertFileChanges(
        conversation as unknown as ConversationRecord,
        'target',
      );

      // Should have successfully patched it back to ORIGINAL state but kept the NEWLINE
      expect(fs.writeFile).toHaveBeenCalledWith(
        '/abs/path/test.ts',
        'LINE1\nLINE2\nLINE3\nNEWLINE',
      );
    });

    it('emits warning on smart revert failure', async () => {
      const { getFileDiffFromResultDisplay } = await import(
        '@google/gemini-cli-core'
      );
      vi.mocked(getFileDiffFromResultDisplay).mockReturnValue({
        filePath: '/abs/path/test.ts',
        fileName: 'test.ts',
        originalContent: 'OLD',
        newContent: 'NEW',
        isNewFile: false,
        diffStat: {
          model_added_lines: 0,
          model_removed_lines: 0,
          model_added_chars: 0,
          model_removed_chars: 0,
          user_added_lines: 0,
          user_removed_lines: 0,
          user_added_chars: 0,
          user_removed_chars: 0,
        },
        fileDiff: 'diff',
      });

      const userMsg = {
        type: 'user',
        id: 'target',
      } as unknown as MessageRecord;
      const conversation = {
        messages: [
          userMsg,
          {
            type: 'gemini',
            toolCalls: [edit(CoreToolCallStatus.Success, 'diff')],
          } as unknown as MessageRecord,
        ],
      };

      // Current content is completely unrelated - diff won't apply
      vi.mocked(fs.readFile).mockResolvedValue('UNRELATED');

      await revertFileChanges(
        conversation as unknown as ConversationRecord,
        'target',
      );

      expect(fs.writeFile).not.toHaveBeenCalled();
      expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('Smart revert for test.ts failed'),
      );
    });

    it('emits error if fs.readFile fails with a generic error', async () => {
      const { getFileDiffFromResultDisplay } = await import(
        '@google/gemini-cli-core'
      );
      vi.mocked(getFileDiffFromResultDisplay).mockReturnValue({
        filePath: '/abs/path/test.ts',
        fileName: 'test.ts',
        originalContent: 'OLD',
        newContent: 'NEW',
        isNewFile: false,
        diffStat: {
          model_added_lines: 0,
          model_removed_lines: 0,
          model_added_chars: 0,
          model_removed_chars: 0,
          user_added_lines: 0,
          user_removed_lines: 0,
          user_added_chars: 0,
          user_removed_chars: 0,
        },
        fileDiff: 'diff',
      });

      const userMsg = {
        type: 'user',
        id: 'target',
      } as unknown as MessageRecord;
      const conversation = {
        messages: [
          userMsg,
          {
            type: 'gemini',
            toolCalls: [edit(CoreToolCallStatus.Success, 'diff')],
          } as unknown as MessageRecord,
        ],
      };

      vi.mocked(fs.readFile).mockRejectedValue(new Error('disk failure'));

      await revertFileChanges(
        conversation as unknown as ConversationRecord,
        'target',
      );

      expect(coreEvents.emitFeedback).toHaveBeenCalledWith(
        'error',
        expect.stringContaining(
          'Error reading test.ts during revert: disk failure',
        ),
        expect.any(Error),
      );
    });
  });
});
