/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import { serializeHistoryToMarkdown } from './historyExportUtils.js';

describe('serializeHistoryToMarkdown', () => {
  it('keeps parallel tool calls in separate code blocks', () => {
    const history: Content[] = [
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'first-tool', args: { id: 1 } } },
          { functionCall: { name: 'second-tool', args: { id: 2 } } },
        ],
      },
    ];

    const expectedMarkdown = `## MODEL ✨

**Tool Command**:
\`\`\`json
{
  "name": "first-tool",
  "args": {
    "id": 1
  }
}
\`\`\`

**Tool Command**:
\`\`\`json
{
  "name": "second-tool",
  "args": {
    "id": 2
  }
}
\`\`\``;

    const result = serializeHistoryToMarkdown(history);
    expect(result).toBe(expectedMarkdown);
  });

  it('does not add blank lines for parts it does not serialize', () => {
    const history: Content[] = [
      {
        role: 'model',
        parts: [
          { text: 'Here is the image' },
          { inlineData: { mimeType: 'image/png', data: '' } },
        ],
      },
    ];

    const result = serializeHistoryToMarkdown(history);
    expect(result).toBe('## MODEL ✨\n\nHere is the image');
  });
});
