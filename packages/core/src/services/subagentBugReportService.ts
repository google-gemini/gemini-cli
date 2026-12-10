/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import path from 'node:path';
import type { PartListUnion } from '@google/genai';
import {
  loadConversationRecord,
  type ConversationRecord,
  type MessageRecord,
  type SubagentRecordingMetadata,
  type TokensSummary,
  type ToolCallRecord,
} from './chatRecordingService.js';
import {
  isSubagentProgress,
  type SubagentActivityItem,
  type SubagentProgress,
} from '../agents/types.js';
import { AGENT_TOOL_NAME } from '../tools/tool-names.js';
import { CoreToolCallStatus } from '../scheduler/types.js';
import {
  sanitizeErrorMessage,
  sanitizeThoughtContent,
  sanitizeToolArgs,
} from '../utils/agent-sanitization-utils.js';
import { validateAndSanitizeSessionId } from '../utils/sessionOperations.js';
import { isNodeError } from '../utils/errors.js';
import { debugLogger } from '../utils/debugLogger.js';

export const BUG_REPORT_SUBAGENT_SCHEMA_VERSION = 1;
export const MAX_BUG_REPORT_SUBAGENTS = 20;
export const MAX_BUG_REPORT_TRANSCRIPT_MESSAGES = 20;
export const MAX_BUG_REPORT_FAILED_TOOL_CALLS = 20;
export const MAX_BUG_REPORT_TOUCHED_PATHS = 30;
export const MAX_BUG_REPORT_TEXT_LENGTH = 2000;
export const MAX_BUG_REPORT_ARG_STRING_LENGTH = 500;
export const MAX_BUG_REPORT_ARG_ARRAY_LENGTH = 20;
export const MAX_BUG_REPORT_ARG_DEPTH = 5;
export const MAX_BUG_REPORT_OBJECTIVE_LENGTH = 1000;
export const MAX_BUG_REPORT_SUMMARY_INFO_ENTRIES = 5;

const PATH_KEY_REGEX = /(path|file|dir|directory|cwd|root)/i;
const OBJECTIVE_ARG_KEYS = ['prompt', 'objective', 'request', 'task', 'query'];
const FAILED_TOOL_STATUSES = new Set<string>([
  CoreToolCallStatus.Error,
  CoreToolCallStatus.Cancelled,
  'error',
  'cancelled',
]);

export interface BugReportFailedToolCall {
  id: string;
  name: string;
  status: string;
  timestamp?: string;
  args?: unknown;
  error?: string;
}

export interface BugReportTranscriptToolCall {
  id: string;
  name: string;
  status: string;
  args?: unknown;
  resultPreview?: string;
}

export interface BugReportTranscriptEntry {
  id?: string;
  type: string;
  timestamp?: string;
  model?: string;
  content?: string;
  thoughts?: Array<{ subject: string; description: string }>;
  toolCalls?: BugReportTranscriptToolCall[];
  tokens?: TokensSummary | null;
}

export interface BugReportSubagentRedaction {
  sanitized: boolean;
  fullTranscriptOmitted: boolean;
  totalMessages: number;
  includedMessages: number;
  omittedMessages: number;
  truncatedFields: number;
  sourceRecordingAvailable: boolean;
  omissionNotice?: string;
}

export interface BugReportSubagentContext {
  parentSessionId: string;
  parentCallId?: string;
  parentToolStatus?: string;
  agentId?: string;
  agentName: string;
  kind: 'local' | 'remote' | 'unknown';
  objective?: string;
  model?: string;
  startTime?: string;
  lastUpdated?: string;
  terminateReason?: string;
  error?: string;
  turnCount?: number;
  durationMs?: number;
  summary?: string;
  toolCalls: {
    total: number;
    byStatus: Record<string, number>;
    byName: Record<string, number>;
    failed: BugReportFailedToolCall[];
  };
  touchedPaths: string[];
  transcriptTail: BugReportTranscriptEntry[];
  redaction: BugReportSubagentRedaction;
}

export interface BugReportSubagentArtifact {
  schemaVersion: typeof BUG_REPORT_SUBAGENT_SCHEMA_VERSION;
  exportedAt: string;
  parentSessionId: string;
  parentSessionIds: string[];
  totalSubagentsFound: number;
  omittedSubagents: number;
  subagents: BugReportSubagentContext[];
}

export interface CollectSubagentBugReportOptions {
  tempDir: string;
  sessionIds: readonly string[];
  parentConversation?: ConversationRecord | null;
  projectRoot?: string;
  getAgentKind?: (agentName: string) => 'local' | 'remote' | undefined;
}

interface TruncationTracker {
  truncatedFields: number;
}

interface ParentSubagentLink {
  parentCallId: string;
  parentToolStatus: string;
  agentId?: string;
  agentName?: string;
  objective?: string;
  progress?: SubagentProgress;
  timestamp?: string;
  result?: PartListUnion | null;
  description?: string;
}

interface LoadedChildRecording {
  parentSessionId: string;
  record: ConversationRecord;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getStringField(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  return typeof value === 'string' ? value : undefined;
}

function redactHomeDir(text: string): string {
  const home = os.homedir();
  if (!home || home === '/' || home === '\\') {
    return text;
  }
  const normalizedHome = home.replace(/\\/g, '/');
  let result = text.split(home).join('~');
  if (normalizedHome !== home) {
    result = result.split(normalizedHome).join('~');
  }
  return result;
}

function sanitizeAndBoundText(
  rawText: string,
  maxLength: number,
  tracker: TruncationTracker,
): string {
  const sanitized = sanitizeErrorMessage(redactHomeDir(rawText));
  if (sanitized.length <= maxLength) {
    return sanitized;
  }
  const omitted = sanitized.length - maxLength;
  tracker.truncatedFields += 1;
  return `${sanitized.slice(0, maxLength)} ... [TRUNCATED: ${omitted} chars omitted]`;
}

function boundSanitizedValue(
  value: unknown,
  tracker: TruncationTracker,
  depth = 0,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeAndBoundText(
      value,
      MAX_BUG_REPORT_ARG_STRING_LENGTH,
      tracker,
    );
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (depth >= MAX_BUG_REPORT_ARG_DEPTH) {
    tracker.truncatedFields += 1;
    return '[TRUNCATED: max depth reached]';
  }
  if (Array.isArray(value)) {
    const limited = value
      .slice(0, MAX_BUG_REPORT_ARG_ARRAY_LENGTH)
      .map((item) => boundSanitizedValue(item, tracker, depth + 1));
    if (value.length > MAX_BUG_REPORT_ARG_ARRAY_LENGTH) {
      tracker.truncatedFields += 1;
      limited.push(
        `[TRUNCATED: ${value.length - MAX_BUG_REPORT_ARG_ARRAY_LENGTH} items omitted]`,
      );
    }
    return limited;
  }
  if (isPlainRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      result[key] = boundSanitizedValue(nested, tracker, depth + 1);
    }
    return result;
  }
  return String(value);
}

function sanitizeAndBoundArgs(
  args: unknown,
  tracker: TruncationTracker,
): unknown {
  if (args === undefined || args === null) {
    return undefined;
  }
  const sanitized = sanitizeToolArgs(args);
  return boundSanitizedValue(sanitized, tracker, 0);
}

function partListToReadableString(
  content: PartListUnion | null | undefined,
): string {
  if (content === null || content === undefined) {
    return '';
  }
  if (typeof content === 'string') {
    return content;
  }
  const parts = Array.isArray(content) ? content : [content];
  const segments: string[] = [];

  for (const part of parts) {
    if (typeof part === 'string') {
      if (part) segments.push(part);
      continue;
    }
    if (!isPlainRecord(part)) {
      continue;
    }
    const textValue = getStringField(part, 'text');
    if (textValue) {
      segments.push(textValue);
    } else if (isPlainRecord(part['functionCall'])) {
      const name = getStringField(part['functionCall'], 'name') ?? 'unknown';
      segments.push(`[functionCall: ${name}]`);
    } else if (isPlainRecord(part['functionResponse'])) {
      const resp = part['functionResponse']['response'];
      if (isPlainRecord(resp)) {
        const errStr = getStringField(resp, 'error');
        const outStr = getStringField(resp, 'output');
        if (errStr !== undefined) {
          segments.push(errStr);
        } else if (outStr !== undefined) {
          segments.push(outStr);
        } else {
          try {
            segments.push(JSON.stringify(resp));
          } catch {
            segments.push('[unserializable functionResponse]');
          }
        }
      }
    } else if (isPlainRecord(part['inlineData'])) {
      const mimeType =
        getStringField(part['inlineData'], 'mimeType') ??
        'application/octet-stream';
      segments.push(`[binary:${mimeType}]`);
    } else if (isPlainRecord(part['fileData'])) {
      const mimeType =
        getStringField(part['fileData'], 'mimeType') ??
        'application/octet-stream';
      segments.push(`[fileData:${mimeType}]`);
    }
  }

  return segments.join('\n');
}

function extractToolCallError(toolCall: ToolCallRecord): string | undefined {
  const fromResult = partListToReadableString(toolCall.result);
  if (fromResult.trim().length > 0) {
    return fromResult.trim();
  }
  if (
    typeof toolCall.resultDisplay === 'string' &&
    toolCall.resultDisplay.trim().length > 0
  ) {
    return toolCall.resultDisplay.trim();
  }
  return undefined;
}

function normalizeTouchedPath(
  candidate: string,
  projectRoot?: string,
): string | null {
  const trimmed = candidate.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 300 ||
    trimmed.includes('\n') ||
    (!trimmed.includes('/') &&
      !trimmed.includes('\\') &&
      !trimmed.startsWith('.') &&
      path.extname(trimmed).length === 0)
  ) {
    return null;
  }

  let normalized = trimmed;
  if (projectRoot && path.isAbsolute(trimmed)) {
    const relative = path.relative(projectRoot, trimmed);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      normalized = relative;
    }
  }

  normalized = redactHomeDir(normalized).replace(/\\/g, '/');
  normalized = sanitizeErrorMessage(normalized);
  return normalized.length > 0 ? normalized : null;
}

function collectTouchedPathsFromValue(
  value: unknown,
  paths: Set<string>,
  projectRoot?: string,
  keyHint?: string,
  depth = 0,
): void {
  if (
    paths.size >= MAX_BUG_REPORT_TOUCHED_PATHS ||
    depth > MAX_BUG_REPORT_ARG_DEPTH
  ) {
    return;
  }

  if (typeof value === 'string') {
    if (!keyHint || !PATH_KEY_REGEX.test(keyHint)) {
      return;
    }
    const normalized = normalizeTouchedPath(value, projectRoot);
    if (normalized) {
      paths.add(normalized);
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectTouchedPathsFromValue(
        item,
        paths,
        projectRoot,
        keyHint,
        depth + 1,
      );
      if (paths.size >= MAX_BUG_REPORT_TOUCHED_PATHS) {
        return;
      }
    }
    return;
  }

  if (!isPlainRecord(value)) {
    return;
  }

  for (const [key, nested] of Object.entries(value)) {
    collectTouchedPathsFromValue(nested, paths, projectRoot, key, depth + 1);
    if (paths.size >= MAX_BUG_REPORT_TOUCHED_PATHS) {
      return;
    }
  }
}

function extractObjectiveFromArgs(
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (!args) return undefined;
  for (const key of OBJECTIVE_ARG_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function extractFirstUserQuery(
  messages: readonly MessageRecord[],
): string | undefined {
  const firstUser = messages.find((m) => m.type === 'user');
  if (!firstUser) return undefined;
  const content = firstUser.content;
  if (typeof content === 'string') {
    return content.trim() || undefined;
  }
  if (Array.isArray(content)) {
    // LocalAgentExecutor appends the agent query as the final text part after
    // optional environment memory and steering hints.
    for (let i = content.length - 1; i >= 0; i--) {
      const part = content[i];
      if (typeof part === 'string' && part.trim()) {
        return part.trim();
      }
      if (isPlainRecord(part)) {
        const textVal = getStringField(part, 'text')?.trim();
        if (textVal) return textVal;
      }
    }
  }
  const fallback = partListToReadableString(content).trim();
  return fallback || undefined;
}

function extractParentSubagentLinks(
  parentConversation?: ConversationRecord | null,
): ParentSubagentLink[] {
  if (!parentConversation?.messages) {
    return [];
  }

  const byCallId = new Map<string, ParentSubagentLink>();
  for (const msg of parentConversation.messages) {
    if (msg.type !== 'gemini' || !msg.toolCalls) {
      continue;
    }
    for (const tc of msg.toolCalls) {
      const progress = isSubagentProgress(tc.resultDisplay)
        ? tc.resultDisplay
        : undefined;
      const isSubagentCall =
        tc.name === AGENT_TOOL_NAME ||
        tc.agentId !== undefined ||
        progress !== undefined;
      if (!isSubagentCall) {
        continue;
      }

      const argAgentName = tc.args
        ? getStringField(tc.args, 'agent_name')
        : undefined;
      const rawAgentName =
        tc.name === AGENT_TOOL_NAME && argAgentName
          ? argAgentName
          : (progress?.agentName ??
            (tc.name !== AGENT_TOOL_NAME ? tc.name : undefined));

      const previous = byCallId.get(tc.id);
      byCallId.set(tc.id, {
        parentCallId: tc.id,
        parentToolStatus: tc.status,
        agentId: tc.agentId ?? previous?.agentId,
        agentName: rawAgentName ?? previous?.agentName,
        objective: extractObjectiveFromArgs(tc.args) ?? previous?.objective,
        progress: progress ?? previous?.progress,
        timestamp: tc.timestamp ?? previous?.timestamp,
        result: tc.result ?? previous?.result,
        description: tc.description ?? previous?.description,
      });
    }
  }

  return Array.from(byCallId.values());
}

async function loadChildRecordingsForSessions(
  tempDir: string,
  sessionIds: readonly string[],
): Promise<LoadedChildRecording[]> {
  const chatsDir = path.join(tempDir, 'chats');
  const results: LoadedChildRecording[] = [];
  const seenAgentIds = new Set<string>();

  for (const parentSessionId of sessionIds) {
    let safeParentId: string;
    try {
      safeParentId = validateAndSanitizeSessionId(parentSessionId);
    } catch {
      continue;
    }

    const subagentDir = path.join(chatsDir, safeParentId);
    if (!subagentDir.startsWith(chatsDir + path.sep)) {
      continue;
    }

    let entries;
    try {
      entries = await fs.readdir(subagentDir, { withFileTypes: true });
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        continue;
      }
      debugLogger.warn(
        `Failed to read subagent recordings directory ${subagentDir}:`,
        error,
      );
      continue;
    }

    for (const entry of entries) {
      if (
        !entry.isFile() ||
        (!entry.name.endsWith('.jsonl') && !entry.name.endsWith('.json'))
      ) {
        continue;
      }
      const filePath = path.join(subagentDir, entry.name);
      try {
        const record = await loadConversationRecord(filePath);
        if (!record) continue;
        if (record.kind && record.kind !== 'subagent') continue;
        if (seenAgentIds.has(record.sessionId)) continue;
        seenAgentIds.add(record.sessionId);
        results.push({ parentSessionId, record });
      } catch (error) {
        debugLogger.warn(
          `Failed to load subagent recording ${filePath}:`,
          error,
        );
      }
    }
  }

  return results;
}

function buildTranscriptEntry(
  msg: MessageRecord,
  tracker: TruncationTracker,
): BugReportTranscriptEntry {
  const rawContent = partListToReadableString(msg.content);
  const entry: BugReportTranscriptEntry = {
    id: msg.id,
    type: msg.type,
    timestamp: msg.timestamp,
  };

  if (rawContent.trim().length > 0) {
    entry.content = sanitizeAndBoundText(
      rawContent,
      MAX_BUG_REPORT_TEXT_LENGTH,
      tracker,
    );
  }

  if (msg.type === 'gemini') {
    if (msg.model) {
      entry.model = msg.model;
    }
    if (msg.thoughts && msg.thoughts.length > 0) {
      entry.thoughts = msg.thoughts.map((t) => ({
        subject: sanitizeAndBoundText(
          sanitizeThoughtContent(t.subject),
          MAX_BUG_REPORT_ARG_STRING_LENGTH,
          tracker,
        ),
        description: sanitizeAndBoundText(
          sanitizeThoughtContent(t.description),
          MAX_BUG_REPORT_TEXT_LENGTH,
          tracker,
        ),
      }));
    }
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      entry.toolCalls = msg.toolCalls.map((tc) => {
        const resultStr = partListToReadableString(tc.result).trim();
        return {
          id: tc.id,
          name: tc.name,
          status: tc.status,
          ...(tc.args !== undefined
            ? { args: sanitizeAndBoundArgs(tc.args, tracker) }
            : {}),
          ...(resultStr
            ? {
                resultPreview: sanitizeAndBoundText(
                  resultStr,
                  MAX_BUG_REPORT_TEXT_LENGTH,
                  tracker,
                ),
              }
            : {}),
        };
      });
    }
    if (msg.tokens) {
      entry.tokens = msg.tokens;
    }
  }

  return entry;
}

function buildContextFromChildRecording(
  child: LoadedChildRecording,
  parentLink: ParentSubagentLink | undefined,
  projectRoot?: string,
  getAgentKind?: (agentName: string) => 'local' | 'remote' | undefined,
): BugReportSubagentContext {
  const tracker: TruncationTracker = { truncatedFields: 0 };
  const record = child.record;
  const meta: SubagentRecordingMetadata | undefined = record.subagentMetadata;
  const messages = record.messages ?? [];

  // Deduplicate tool calls by ID keeping their latest state across messages.
  const latestToolCalls = new Map<string, ToolCallRecord>();
  let lastModel: string | undefined;
  let geminiTurnCount = 0;

  for (const msg of messages) {
    if (msg.type === 'gemini') {
      geminiTurnCount += 1;
      if (msg.model) {
        lastModel = msg.model;
      }
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          latestToolCalls.set(tc.id, tc);
        }
      }
    }
  }

  const byStatus: Record<string, number> = {};
  const byName: Record<string, number> = {};
  const failed: BugReportFailedToolCall[] = [];
  const touchedPathsSet = new Set<string>();

  for (const tc of latestToolCalls.values()) {
    byStatus[tc.status] = (byStatus[tc.status] ?? 0) + 1;
    byName[tc.name] = (byName[tc.name] ?? 0) + 1;
    collectTouchedPathsFromValue(tc.args, touchedPathsSet, projectRoot);

    if (
      FAILED_TOOL_STATUSES.has(tc.status) &&
      failed.length < MAX_BUG_REPORT_FAILED_TOOL_CALLS
    ) {
      const errorStr = extractToolCallError(tc);
      failed.push({
        id: tc.id,
        name: tc.name,
        status: tc.status,
        timestamp: tc.timestamp,
        args: sanitizeAndBoundArgs(tc.args, tracker),
        ...(errorStr
          ? {
              error: sanitizeAndBoundText(
                errorStr,
                MAX_BUG_REPORT_TEXT_LENGTH,
                tracker,
              ),
            }
          : {}),
      });
    }
  }

  const totalMessages = messages.length;
  const tailSlice =
    totalMessages > MAX_BUG_REPORT_TRANSCRIPT_MESSAGES
      ? messages.slice(-MAX_BUG_REPORT_TRANSCRIPT_MESSAGES)
      : messages;
  const omittedMessages = totalMessages - tailSlice.length;
  const transcriptTail = tailSlice.map((msg) =>
    buildTranscriptEntry(msg, tracker),
  );

  const agentName = meta?.agentName ?? parentLink?.agentName ?? 'unknown';
  const rawObjective =
    meta?.objective ?? parentLink?.objective ?? extractFirstUserQuery(messages);
  const objective = rawObjective
    ? sanitizeAndBoundText(
        rawObjective,
        MAX_BUG_REPORT_OBJECTIVE_LENGTH,
        tracker,
      )
    : undefined;
  const summary = record.summary
    ? sanitizeAndBoundText(record.summary, MAX_BUG_REPORT_TEXT_LENGTH, tracker)
    : undefined;
  const latestActivityError = parentLink?.progress?.recentActivity
    ?.slice()
    .reverse()
    .find((item) => item.status === 'error')?.content;
  const rawFatalError =
    meta?.error ??
    latestActivityError ??
    (parentLink?.progress?.state === 'error'
      ? partListToReadableString(parentLink.result).trim() || undefined
      : undefined);
  const error = rawFatalError
    ? sanitizeAndBoundText(rawFatalError, MAX_BUG_REPORT_TEXT_LENGTH, tracker)
    : undefined;

  const fullTranscriptOmitted =
    omittedMessages > 0 || tracker.truncatedFields > 0;
  const omissionNoticeParts: string[] = [];
  if (omittedMessages > 0) {
    omissionNoticeParts.push(
      `${omittedMessages} earlier message(s) omitted (keeping last ${tailSlice.length} of ${totalMessages})`,
    );
  }
  if (tracker.truncatedFields > 0) {
    omissionNoticeParts.push(
      `${tracker.truncatedFields} oversized field(s) truncated`,
    );
  }

  return {
    parentSessionId: meta?.parentSessionId ?? child.parentSessionId,
    parentCallId: meta?.parentCallId ?? parentLink?.parentCallId,
    parentToolStatus: parentLink?.parentToolStatus,
    agentId: record.sessionId,
    agentName,
    kind: getAgentKind?.(agentName) ?? 'local',
    objective,
    model: meta?.model ?? lastModel,
    startTime: record.startTime,
    lastUpdated: record.lastUpdated,
    terminateReason:
      meta?.terminateReason ?? parentLink?.progress?.terminateReason,
    ...(error ? { error } : {}),
    turnCount:
      meta?.turnCount ?? (geminiTurnCount > 0 ? geminiTurnCount : undefined),
    durationMs: meta?.durationMs,
    summary,
    toolCalls: {
      total: latestToolCalls.size,
      byStatus,
      byName,
      failed,
    },
    touchedPaths: Array.from(touchedPathsSet),
    transcriptTail,
    redaction: {
      sanitized: true,
      fullTranscriptOmitted,
      totalMessages,
      includedMessages: transcriptTail.length,
      omittedMessages,
      truncatedFields: tracker.truncatedFields,
      sourceRecordingAvailable: true,
      ...(omissionNoticeParts.length > 0
        ? { omissionNotice: omissionNoticeParts.join('; ') }
        : {}),
    },
  };
}

function buildContextFromParentOnlyLink(
  parentSessionId: string,
  link: ParentSubagentLink,
  projectRoot?: string,
  getAgentKind?: (agentName: string) => 'local' | 'remote' | undefined,
): BugReportSubagentContext {
  const tracker: TruncationTracker = { truncatedFields: 0 };
  const agentName = link.agentName ?? 'unknown';
  const activity: SubagentActivityItem[] = link.progress?.recentActivity ?? [];

  const byStatus: Record<string, number> = {};
  const byName: Record<string, number> = {};
  const failed: BugReportFailedToolCall[] = [];
  const touchedPathsSet = new Set<string>();
  let totalToolCalls = 0;

  for (const item of activity) {
    if (item.type !== 'tool_call') continue;
    totalToolCalls += 1;
    byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
    byName[item.content] = (byName[item.content] ?? 0) + 1;

    let parsedArgs: unknown;
    if (item.args) {
      try {
        parsedArgs = JSON.parse(item.args) as unknown;
        collectTouchedPathsFromValue(parsedArgs, touchedPathsSet, projectRoot);
      } catch {
        parsedArgs = item.args;
      }
    }

    if (
      FAILED_TOOL_STATUSES.has(item.status) &&
      failed.length < MAX_BUG_REPORT_FAILED_TOOL_CALLS
    ) {
      failed.push({
        id: item.id,
        name: item.content,
        status: item.status,
        ...(parsedArgs !== undefined
          ? { args: sanitizeAndBoundArgs(parsedArgs, tracker) }
          : {}),
      });
    }
  }

  const tailActivity =
    activity.length > MAX_BUG_REPORT_TRANSCRIPT_MESSAGES
      ? activity.slice(-MAX_BUG_REPORT_TRANSCRIPT_MESSAGES)
      : activity;
  const omittedMessages = activity.length - tailActivity.length;
  const transcriptTail: BugReportTranscriptEntry[] = tailActivity.map(
    (item) => ({
      id: item.id,
      type: item.type,
      content: sanitizeAndBoundText(
        item.type === 'thought'
          ? sanitizeThoughtContent(item.content)
          : `${item.content} [${item.status}]${item.description ? `: ${item.description}` : ''}`,
        MAX_BUG_REPORT_TEXT_LENGTH,
        tracker,
      ),
    }),
  );

  const inferredKind =
    getAgentKind?.(agentName) ??
    (link.description?.startsWith('Calling remote agent')
      ? 'remote'
      : 'unknown');

  const rawResult =
    link.progress?.result ?? partListToReadableString(link.result);
  const summary = rawResult.trim()
    ? sanitizeAndBoundText(
        rawResult.trim(),
        MAX_BUG_REPORT_TEXT_LENGTH,
        tracker,
      )
    : undefined;
  const latestActivityError = activity
    .slice()
    .reverse()
    .find((item) => item.status === 'error')?.content;
  const rawFatalError =
    latestActivityError ??
    (link.progress?.state === 'error' ||
    FAILED_TOOL_STATUSES.has(link.parentToolStatus)
      ? rawResult.trim() || undefined
      : undefined);
  const error = rawFatalError
    ? sanitizeAndBoundText(rawFatalError, MAX_BUG_REPORT_TEXT_LENGTH, tracker)
    : undefined;

  return {
    parentSessionId,
    parentCallId: link.parentCallId,
    parentToolStatus: link.parentToolStatus,
    agentId: link.agentId,
    agentName,
    kind: inferredKind,
    objective: link.objective
      ? sanitizeAndBoundText(
          link.objective,
          MAX_BUG_REPORT_OBJECTIVE_LENGTH,
          tracker,
        )
      : undefined,
    startTime: link.timestamp,
    terminateReason: link.progress?.terminateReason,
    ...(error ? { error } : {}),
    summary,
    toolCalls: {
      total: totalToolCalls,
      byStatus,
      byName,
      failed,
    },
    touchedPaths: Array.from(touchedPathsSet),
    transcriptTail,
    redaction: {
      sanitized: true,
      fullTranscriptOmitted: true,
      totalMessages: activity.length,
      includedMessages: transcriptTail.length,
      omittedMessages,
      truncatedFields: tracker.truncatedFields,
      sourceRecordingAvailable: false,
      omissionNotice:
        'Full child session recording was unavailable; populated from parent tool call activity metadata.',
    },
  };
}

function isNonGoalOrFailed(ctx: BugReportSubagentContext): boolean {
  if (ctx.error) return true;
  if (ctx.toolCalls.failed.length > 0) return true;
  if (ctx.parentToolStatus && FAILED_TOOL_STATUSES.has(ctx.parentToolStatus)) {
    return true;
  }
  if (ctx.terminateReason && ctx.terminateReason !== 'GOAL') {
    return true;
  }
  return false;
}

function boundSubagentList(subagents: BugReportSubagentContext[]): {
  included: BugReportSubagentContext[];
  omitted: number;
} {
  const sorted = [...subagents].sort((a, b) =>
    (a.startTime ?? '').localeCompare(b.startTime ?? ''),
  );
  if (sorted.length <= MAX_BUG_REPORT_SUBAGENTS) {
    return { included: sorted, omitted: 0 };
  }

  // Keep failing/abnormal subagent runs first, then fill remaining slots with
  // the most recent runs, preserving chronological order in the final output.
  const selectedIndices = new Set<number>();
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (
      isNonGoalOrFailed(sorted[i]) &&
      selectedIndices.size < MAX_BUG_REPORT_SUBAGENTS
    ) {
      selectedIndices.add(i);
    }
  }
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (selectedIndices.size >= MAX_BUG_REPORT_SUBAGENTS) break;
    selectedIndices.add(i);
  }

  const included = sorted.filter((_, idx) => selectedIndices.has(idx));
  return {
    included,
    omitted: sorted.length - included.length,
  };
}

/**
 * Collects linked, bounded, and sanitized subagent diagnostic context for `/bug`.
 * Returns `null` when no subagents were invoked in the session.
 */
export async function collectSubagentBugReportContext(
  options: CollectSubagentBugReportOptions,
): Promise<BugReportSubagentArtifact | null> {
  const uniqueSessionIds = Array.from(
    new Set(options.sessionIds.filter((id) => id.trim().length > 0)),
  );
  if (uniqueSessionIds.length === 0) {
    return null;
  }

  const primaryParentSessionId =
    options.parentConversation?.sessionId || uniqueSessionIds[0];
  const parentLinks = extractParentSubagentLinks(options.parentConversation);
  const childRecordings = await loadChildRecordingsForSessions(
    options.tempDir,
    uniqueSessionIds,
  );

  if (parentLinks.length === 0 && childRecordings.length === 0) {
    return null;
  }

  const matchedParentCallIds = new Set<string>();
  const contexts: BugReportSubagentContext[] = [];

  for (const child of childRecordings) {
    const metaParentCallId = child.record.subagentMetadata?.parentCallId;
    const matchedLink = parentLinks.find(
      (link) =>
        (link.agentId && link.agentId === child.record.sessionId) ||
        (metaParentCallId && link.parentCallId === metaParentCallId),
    );
    if (matchedLink) {
      matchedParentCallIds.add(matchedLink.parentCallId);
    }
    contexts.push(
      buildContextFromChildRecording(
        child,
        matchedLink,
        options.projectRoot,
        options.getAgentKind,
      ),
    );
  }

  for (const link of parentLinks) {
    if (matchedParentCallIds.has(link.parentCallId)) {
      continue;
    }
    contexts.push(
      buildContextFromParentOnlyLink(
        primaryParentSessionId,
        link,
        options.projectRoot,
        options.getAgentKind,
      ),
    );
  }

  if (contexts.length === 0) {
    return null;
  }

  const { included, omitted } = boundSubagentList(contexts);

  return {
    schemaVersion: BUG_REPORT_SUBAGENT_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    parentSessionId: primaryParentSessionId,
    parentSessionIds: uniqueSessionIds,
    totalSubagentsFound: contexts.length,
    omittedSubagents: omitted,
    subagents: included,
  };
}

/**
 * Formats a compact, URL-safe markdown summary of subagent runs for `/bug`'s
 * prefilled GitHub issue `info` section.
 */
export function formatSubagentSummaryForBugInfo(
  artifact: BugReportSubagentArtifact,
): string {
  if (artifact.subagents.length === 0) {
    return '';
  }

  const lines: string[] = [
    `* **Subagents Run:** ${artifact.totalSubagentsFound}`,
  ];
  const shown = artifact.subagents.slice(
    0,
    MAX_BUG_REPORT_SUMMARY_INFO_ENTRIES,
  );

  for (const sub of shown) {
    const shortId = sub.agentId ? sub.agentId.slice(0, 8) : 'unlinked';
    const details: string[] = [`id: ${shortId}`];
    if (sub.model) {
      details.push(`model: ${sub.model}`);
    }
    if (sub.terminateReason) {
      details.push(`reason: ${sub.terminateReason}`);
    } else if (sub.parentToolStatus) {
      details.push(`status: ${sub.parentToolStatus}`);
    }
    details.push(`tools: ${sub.toolCalls.total}`);
    if (sub.toolCalls.failed.length > 0) {
      details.push(`failed: ${sub.toolCalls.failed.length}`);
    }
    lines.push(`  * ${sub.agentName} (${details.join(', ')})`);
  }

  const remaining = artifact.totalSubagentsFound - shown.length;
  if (remaining > 0) {
    lines.push(`  * ... and ${remaining} more (see subagent report artifact)`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Writes the bounded subagent bug-report artifact to disk as formatted JSON.
 */
export async function writeSubagentBugReportFile(
  artifact: BugReportSubagentArtifact,
  filePath: string,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(artifact, null, 2), 'utf-8');
}
