/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Text } from 'ink';
import { parseMarkdownToANSI } from './markdownParsingUtils.js';
import { formatRtlText } from './rtlText.js';
import { stripUnsafeCharacters } from './textUtils.js';

interface RenderInlineProps {
  text: string;
  defaultColor?: string;
  maxWidth?: number;
}

const RenderInlineInternal: React.FC<RenderInlineProps> = ({
  text: rawText,
  defaultColor,
  maxWidth,
}) => {
  const text = stripUnsafeCharacters(rawText);
  const ansiText = formatRtlText(
    parseMarkdownToANSI(text, defaultColor),
    maxWidth,
  );

  return <Text>{ansiText}</Text>;
};

export const RenderInline = React.memo(RenderInlineInternal);
