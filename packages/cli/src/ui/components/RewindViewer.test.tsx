/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act } from 'react';
import { renderWithProviders } from '../../test-utils/render.js';
import { RewindViewer } from './RewindViewer.js';
import { waitFor } from '../../test-utils/async.js';
import {
  CoreToolCallStatus,
  type ConversationRecord,
  type MessageRecord,
} from '@google/gemini-cli-core';

vi.mock('ink', async () => {
  const actual = await vi.importActual<typeof import('ink')>('ink');
  return { ...actual, useIsScreenReaderEnabled: vi.fn(() => false) };
});

vi.mock('./CliSpinner.js', () => ({
  CliSpinner: () => 'MockSpinner',
}));

vi.mock('../utils/formatters.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../utils/formatters.js')>();
  return {
    ...original,
    formatTimeAgo: () => 'some time ago',
  };
});

vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@google/gemini-cli-core')>();

  const partToStringRecursive = (part: unknown): string => {
    if (!part) {
      return '';
    }
    if (typeof part === 'string') {
      return part;
    }
    if (Array.isArray(part)) {
      return part.map(partToStringRecursive).join('');
    }
    if (typeof part === 'object' && part !== null && 'text' in part) {
      return (part as { text: string }).text ?? '';
    }
    return '';
  };

  return {
    ...original,
    partToString: (part: string | JSON) => partToStringRecursive(part),
  };
});

const createConversation = (messages: MessageRecord[]): ConversationRecord => ({
  sessionId: 'test-session',
  projectHash: 'hash',
  startTime: new Date().toISOString(),
  lastUpdated: new Date().toISOString(),
  messages,
});

describe('RewindViewer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('Screen Reader Accessibility', () => {
    beforeEach(async () => {
      const { useIsScreenReaderEnabled } = await import('ink');
      vi.mocked(useIsScreenReaderEnabled).mockReturnValue(true);
    });

    afterEach(async () => {
      const { useIsScreenReaderEnabled } = await import('ink');
      vi.mocked(useIsScreenReaderEnabled).mockReturnValue(false);
    });

    it('renders the rewind viewer with conversation items', async () => {
      const conversation = createConversation([
        { type: 'user', content: 'Hello', id: '1', timestamp: '1' },
      ]);
      const { lastFrame, unmount } = await renderWithProviders(
        <RewindViewer
          conversation={conversation}
          onExit={vi.fn()}
          onRewind={vi.fn()}
        />,
      );
      expect(lastFrame()).toContain('Rewind');
      expect(lastFrame()).toContain('Hello');
      unmount();
    });
  });

  describe('Rendering', () => {
    it.each([
      { name: 'nothing interesting for empty conversation', messages: [] },
      {
        name: 'a single interaction',
        messages: [
          { type: 'user', content: 'Hello', id: '1', timestamp: '1' },
          { type: 'gemini', content: 'Hi there!', id: '1', timestamp: '1' },
        ],
      },
      {
        name: 'full text for selected item',
        messages: [
          {
            type: 'user',
            content: '1\n2\n3\n4\n5\n6\n7',
            id: '1',
            timestamp: '1',
          },
        ],
      },
    ])('renders $name', async ({ messages }) => {
      const conversation = createConversation(messages as MessageRecord[]);
      const onExit = vi.fn();
      const onRewind = vi.fn();
      const { lastFrame, unmount } = await renderWithProviders(
        <RewindViewer
          conversation={conversation}
          onExit={onExit}
          onRewind={onRewind}
        />,
      );
      expect(lastFrame()).toMatchSnapshot();
      unmount();
    });
  });

  it('updates selection and expansion on navigation', async () => {
    const longText1 = 'Line A\nLine B\nLine C\nLine D\nLine E\nLine F\nLine G';
    const longText2 = 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7';
    const conversation = createConversation([
      { type: 'user', content: longText1, id: '1', timestamp: '1' },
      { type: 'gemini', content: 'Response 1', id: '1', timestamp: '1' },
      { type: 'user', content: longText2, id: '2', timestamp: '1' },
      { type: 'gemini', content: 'Response 2', id: '2', timestamp: '1' },
    ]);
    const onExit = vi.fn();
    const onRewind = vi.fn();
    const { lastFrame, stdin, waitUntilReady, unmount } =
      await renderWithProviders(
        <RewindViewer
          conversation={conversation}
          onExit={onExit}
          onRewind={onRewind}
        />,
      );

    // Initial state
    expect(lastFrame()).toMatchSnapshot('initial-state');

    // Move down to select Item 1 (older message)
    act(() => {
      stdin.write('\x1b[B');
    });
    await waitUntilReady();

    await waitFor(() => {
      expect(lastFrame()).toMatchSnapshot('after-down');
    });
    unmount();
  });

  describe('Navigation', () => {
    it.each([
      { name: 'down', sequence: '\x1b[B', expectedSnapshot: 'after-down' },
      { name: 'up', sequence: '\x1b[A', expectedSnapshot: 'after-up' },
    ])('handles $name navigation', async ({ sequence, expectedSnapshot }) => {
      const conversation = createConversation([
        { type: 'user', content: 'Q1', id: '1', timestamp: '1' },
        { type: 'user', content: 'Q2', id: '2', timestamp: '1' },
        { type: 'user', content: 'Q3', id: '3', timestamp: '1' },
      ]);
      const { lastFrame, stdin, waitUntilReady, unmount } =
        await renderWithProviders(
          <RewindViewer
            conversation={conversation}
            onExit={vi.fn()}
            onRewind={vi.fn()}
          />,
        );

      act(() => {
        stdin.write(sequence);
      });
      await waitUntilReady();
      await waitFor(() => {
        const frame = lastFrame();
        expect(frame).toMatchSnapshot(expectedSnapshot);
        if (expectedSnapshot === 'after-up') {
          const headerLines = frame
            ?.split('\n')
            .filter((line) => line.includes('╭───'));
          expect(headerLines).toHaveLength(1);
        }
      });
      unmount();
    });

    it('handles cyclic navigation', async () => {
      const conversation = createConversation([
        { type: 'user', content: 'Q1', id: '1', timestamp: '1' },
        { type: 'user', content: 'Q2', id: '2', timestamp: '1' },
        { type: 'user', content: 'Q3', id: '3', timestamp: '1' },
      ]);
      const { lastFrame, stdin, waitUntilReady, unmount } =
        await renderWithProviders(
          <RewindViewer
            conversation={conversation}
            onExit={vi.fn()}
            onRewind={vi.fn()}
          />,
        );

      // Up from first -> Last
      act(() => {
        stdin.write('\x1b[A');
      });
      await waitUntilReady();
      await waitFor(() => {
        expect(lastFrame()).toMatchSnapshot('cyclic-up');
      });

      // Down from last -> First
      act(() => {
        stdin.write('\x1b[B');
      });
      await waitUntilReady();
      await waitFor(() => {
        expect(lastFrame()).toMatchSnapshot('cyclic-down');
      });
      unmount();
    });
  });

  describe('Interaction Selection', () => {
    it('does not offer to revert a rejected edit', async () => {
      const conversation = createConversation([
        { type: 'user', content: 'Trim file', id: '1', timestamp: '1' },
        {
          type: 'gemini',
          content: '',
          id: '2',
          timestamp: '2',
          toolCalls: [
            {
              id: 'read',
              name: 'read_file',
              args: {},
              status: CoreToolCallStatus.Success,
              timestamp: '2',
              resultDisplay: 'line1\nline2\n',
            },
            {
              id: 'edit',
              name: 'replace',
              args: {},
              status: CoreToolCallStatus.Cancelled,
              timestamp: '3',
              resultDisplay: {
                fileName: 'test.ts',
                filePath: '/abs/path/test.ts',
                originalContent: 'line1\nline2\n',
                newContent: 'line1\n',
                fileDiff: '@@ -1,2 +1 @@\n line1\n-line2\n',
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
              },
            },
          ],
        },
      ]);
      const { lastFrame, stdin, waitUntilReady, unmount } =
        await renderWithProviders(
          <RewindViewer
            conversation={conversation}
            onExit={vi.fn()}
            onRewind={vi.fn()}
          />,
        );

      expect(lastFrame()).toContain('No files have been changed');
      await act(async () => {
        stdin.write('\x1b[A');
        stdin.write('\r');
      });
      await waitUntilReady();

      await waitFor(() => {
        expect(lastFrame()).toContain('No code changes to revert.');
        expect(lastFrame()).not.toContain(
          'Rewind conversation and revert code changes',
        );
      });
      unmount();
    });

    it.each([
      {
        name: 'confirms on Enter',
        actionStep: async (
          stdin: { write: (data: string) => void },
          lastFrame: () => string | undefined,
          waitUntilReady: () => Promise<void>,
        ) => {
          // Wait for confirmation dialog to be rendered and interactive
          await waitFor(() => {
            expect(lastFrame()).toContain('Confirm Rewind');
          });
          await act(async () => {
            stdin.write('\r');
          });
          await waitUntilReady();
        },
      },
      {
        name: 'cancels on Escape',
        actionStep: async (
          stdin: { write: (data: string) => void },
          lastFrame: () => string | undefined,
          waitUntilReady: () => Promise<void>,
        ) => {
          // Wait for confirmation dialog
          await waitFor(() => {
            expect(lastFrame()).toContain('Confirm Rewind');
          });
          await act(async () => {
            stdin.write('\x1b');
          });
          await act(async () => {
            await waitUntilReady();
          });
          // Wait for return to main view
          await waitFor(() => {
            expect(lastFrame()).toContain('> Rewind');
          });
        },
      },
    ])('$name', async ({ actionStep }) => {
      const conversation = createConversation([
        { type: 'user', content: 'Original Prompt', id: '1', timestamp: '1' },
      ]);
      const onRewind = vi.fn();
      const { lastFrame, stdin, waitUntilReady, unmount } =
        await renderWithProviders(
          <RewindViewer
            conversation={conversation}
            onExit={vi.fn()}
            onRewind={onRewind}
          />,
        );

      // Select
      await act(async () => {
        stdin.write('\x1b[A'); // Move up from 'Stay at current position'
        stdin.write('\r');
      });
      await waitUntilReady();
      expect(lastFrame()).toMatchSnapshot('confirmation-dialog');

      // Act
      await actionStep(stdin, lastFrame, waitUntilReady);
      unmount();
    });
  });

  describe('Content Filtering', () => {
    it.each([
      {
        description: 'removes reference markers',
        prompt: `some command @file\n--- Content from referenced files ---\nContent from file:\nblah blah\n--- End of content ---`,
        expected: 'some command @file',
      },
      {
        description: 'strips expanded MCP resource content',
        prompt:
          'read @server3:mcp://demo-resource hello\n' +
          `--- Content from referenced files ---\n` +
          '\nContent from @server3:mcp://demo-resource:\n' +
          'This is the content of the demo resource.\n' +
          `--- End of content ---`,
        expected: 'read @server3:mcp://demo-resource hello',
      },
      {
        description: 'uses displayContent if present and does not strip',
        prompt: `raw content with markers\n--- Content from referenced files ---\nblah\n--- End of content ---`,
        displayContent: 'clean display content',
        expected: 'clean display content',
      },
    ])('$description', async ({ prompt, displayContent, expected }) => {
      const conversation = createConversation([
        {
          type: 'user',
          content: prompt,
          displayContent,
          id: '1',
          timestamp: '1',
        },
      ]);
      const onRewind = vi.fn();
      const { lastFrame, stdin, waitUntilReady, unmount } =
        await renderWithProviders(
          <RewindViewer
            conversation={conversation}
            onExit={vi.fn()}
            onRewind={onRewind}
          />,
        );

      expect(lastFrame()).toMatchSnapshot();

      // Select
      act(() => {
        stdin.write('\x1b[A'); // Move up from 'Stay at current position'
        stdin.write('\r'); // Select
      });
      await waitUntilReady();

      // Wait for confirmation dialog
      await waitFor(() => {
        expect(lastFrame()).toContain('Confirm Rewind');
      });

      // Confirm
      act(() => {
        stdin.write('\r');
      });
      await waitUntilReady();

      await waitFor(() => {
        expect(onRewind).toHaveBeenCalledWith('1', expected, expect.anything());
      });
      unmount();
    });
  });

  it('updates content when conversation changes (background update)', async () => {
    const messages: MessageRecord[] = [
      { type: 'user', content: 'Message 1', id: '1', timestamp: '1' },
    ];
    let conversation = createConversation(messages);
    const onExit = vi.fn();
    const onRewind = vi.fn();

    const { lastFrame, unmount } = await renderWithProviders(
      <RewindViewer
        conversation={conversation}
        onExit={onExit}
        onRewind={onRewind}
      />,
    );

    expect(lastFrame()).toMatchSnapshot('initial');

    unmount();

    const newMessages: MessageRecord[] = [
      ...messages,
      { type: 'user', content: 'Message 2', id: '2', timestamp: '2' },
    ];
    conversation = createConversation(newMessages);

    const { lastFrame: lastFrame2, unmount: unmount2 } =
      await renderWithProviders(
        <RewindViewer
          conversation={conversation}
          onExit={onExit}
          onRewind={onRewind}
        />,
      );

    expect(lastFrame2()).toMatchSnapshot('after-update');
    unmount2();
  });

  it('excludes user messages that only carry tool responses from the rewind points', async () => {
    const messages: MessageRecord[] = [
      { type: 'user', content: 'Run the tool', id: '1', timestamp: '1' },
      { type: 'gemini', content: 'Running it now.', id: '2', timestamp: '2' },
      {
        type: 'user',
        content: [
          {
            functionResponse: {
              name: 'testTool',
              id: 'call-1',
              response: { output: 'tool output' },
            },
          },
        ],
        id: '3',
        timestamp: '3',
      },
      {
        type: 'user',
        content: 'Thanks, next question',
        id: '4',
        timestamp: '4',
      },
    ];
    const conversation = createConversation(messages);
    const onExit = vi.fn();
    const onRewind = vi.fn();

    const { lastFrame, unmount } = await renderWithProviders(
      <RewindViewer
        conversation={conversation}
        onExit={onExit}
        onRewind={onRewind}
      />,
    );

    const frame = lastFrame();
    expect(frame).toContain('Run the tool');
    expect(frame).toContain('Thanks, next question');
    expect(frame).toContain('Stay at current position');
    // Only the two authored prompts are listed as rewind points; the
    // tool-response record between them is not offered as a third entry.
    expect((frame?.match(/No files have been changed/g) ?? []).length).toBe(2);
    unmount();
  });
});
it('renders accessible screen reader view when screen reader is enabled', async () => {
  const { useIsScreenReaderEnabled } = await import('ink');
  vi.mocked(useIsScreenReaderEnabled).mockReturnValue(true);

  const messages: MessageRecord[] = [
    { type: 'user', content: 'Hello world', id: '1', timestamp: '1' },
    { type: 'user', content: 'Second message', id: '2', timestamp: '2' },
  ];
  const conversation = createConversation(messages);
  const onExit = vi.fn();
  const onRewind = vi.fn();

  const { lastFrame, unmount } = await renderWithProviders(
    <RewindViewer
      conversation={conversation}
      onExit={onExit}
      onRewind={onRewind}
    />,
  );
  const frame = lastFrame();
  expect(frame).toContain('Rewind - Select a conversation point:');
  expect(frame).toContain('Stay at current position');

  vi.mocked(useIsScreenReaderEnabled).mockReturnValue(false);
  unmount();
});
