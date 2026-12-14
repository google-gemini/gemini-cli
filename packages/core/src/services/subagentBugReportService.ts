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
  AgentTerminateMode,
  isSubagentProgress,
  SubagentState,
  type SubagentActivityItem,
  type SubagentProgress,
} from '../agents/types.js';
import {
  AGENT_TOOL_NAME,
  GET_INTERNAL_DOCS_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  READ_MANY_FILES_TOOL_NAME,
  READ_MCP_RESOURCE_TOOL_NAME,
  SHELL_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
} from '../tools/tool-names.js';
import { CoreToolCallStatus } from '../scheduler/types.js';
import {
  isSensitiveKey,
  sanitizeErrorMessage,
} from '../utils/agent-sanitization-utils.js';
import { isRecord } from '../utils/markdownUtils.js';
import { homedir } from '../utils/paths.js';
import { validateAndSanitizeSessionId } from '../utils/sessionOperations.js';
import { isNodeError } from '../utils/errors.js';
import { debugLogger } from '../utils/debugLogger.js';

export const BUG_REPORT_SUBAGENT_SCHEMA_VERSION = 1;
export const MAX_BUG_REPORT_SUBAGENTS = 20;
export const MAX_BUG_REPORT_TRANSCRIPT_MESSAGES = 20;
export const MAX_BUG_REPORT_TEXT_LENGTH = 2000;

const MAX_BUG_REPORT_FAILED_TOOL_CALLS = 20;
const MAX_BUG_REPORT_TOUCHED_PATHS = 30;
const MAX_BUG_REPORT_ARG_STRING_LENGTH = 500;
const MAX_BUG_REPORT_ARG_ARRAY_LENGTH = 20;
const MAX_BUG_REPORT_ARG_KEYS = 30;
const MAX_BUG_REPORT_ARG_KEY_LENGTH = 100;
const MAX_BUG_REPORT_ARG_DEPTH = 5;
const MAX_BUG_REPORT_ARG_NODES = 200;
const MAX_BUG_REPORT_OBJECTIVE_LENGTH = 1000;
const MAX_BUG_REPORT_SUMMARY_INFO_ENTRIES = 5;
const MAX_BUG_REPORT_THOUGHTS_PER_MESSAGE = 10;
const MAX_BUG_REPORT_TOOL_CALLS_PER_MESSAGE = 20;
const MAX_BUG_REPORT_RESULT_PREVIEW_LENGTH = 500;
const MAX_BUG_REPORT_AGENT_NAME_LENGTH = 64;
const MAX_BUG_REPORT_MODEL_NAME_LENGTH = 80;
const MAX_BUG_REPORT_ARTIFACT_BYTES = 512 * 1024;
const MAX_BUG_REPORT_BY_NAME_FALLBACK_ENTRIES = 20;

const PATH_KEY_TOKENS: ReadonlySet<string> = new Set([
  'path',
  'paths',
  'file',
  'files',
  'filepath',
  'filepaths',
  'dir',
  'dirs',
  'directory',
  'directories',
  'cwd',
  'root',
  'folder',
  'folders',
]);

const SENSITIVE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
]);

const SAFE_ENV_TEMPLATES: ReadonlySet<string> = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);

const SENSITIVE_DIR_SEGMENTS: ReadonlySet<string> = new Set(['.ssh', '.gnupg']);

const SENSITIVE_BASENAMES: ReadonlySet<string> = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials.json',
  'service-account.json',
  'service_account.json',
  'google_accounts.json',
  'oauth_creds.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.htpasswd',
]);

const CONTENT_READING_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  READ_FILE_TOOL_NAME,
  READ_MANY_FILES_TOOL_NAME,
  SHELL_TOOL_NAME,
  GREP_TOOL_NAME,
  'search_file_content',
  WEB_FETCH_TOOL_NAME,
  GET_INTERNAL_DOCS_TOOL_NAME,
  READ_MCP_RESOURCE_TOOL_NAME,
]);

const OBJECTIVE_ARG_KEYS: readonly string[] = [
  'prompt',
  'objective',
  'request',
  'task',
  'query',
];
const FAILED_TOOL_STATUSES: ReadonlySet<string> = new Set<string>([
  CoreToolCallStatus.Error,
  CoreToolCallStatus.Cancelled,
  SubagentState.ERROR,
  SubagentState.CANCELLED,
]);

const TERMINATE_MODE_BY_VALUE: ReadonlyMap<string, AgentTerminateMode> =
  new Map<string, AgentTerminateMode>(
    Object.values(AgentTerminateMode).map((mode) => [mode, mode]),
  );
const CORE_TOOL_STATUS_BY_VALUE: ReadonlyMap<string, CoreToolCallStatus> =
  new Map<string, CoreToolCallStatus>(
    Object.values(CoreToolCallStatus).map((status) => [status, status]),
  );
const SUBAGENT_STATE_BY_VALUE: ReadonlyMap<string, SubagentState> = new Map<
  string,
  SubagentState
>(Object.values(SubagentState).map((state) => [state, state]));

export type BugReportToolStatus = CoreToolCallStatus | SubagentState;

export interface BugReportFailedToolCall {
  readonly id: string;
  readonly name: string;
  readonly status: BugReportToolStatus;
  readonly timestamp?: string;
  readonly args?: unknown;
  readonly error?: string;
}

export interface BugReportTranscriptToolCall {
  readonly id: string;
  readonly name: string;
  readonly status: BugReportToolStatus;
  readonly args?: unknown;
  readonly resultPreview?: string;
}

export interface BugReportTranscriptEntry {
  readonly id?: string;
  readonly type: MessageRecord['type'] | SubagentActivityItem['type'];
  readonly timestamp?: string;
  readonly model?: string;
  readonly content?: string;
  readonly thoughts?: ReadonlyArray<{
    readonly subject: string;
    readonly description: string;
  }>;
  readonly toolCalls?: readonly BugReportTranscriptToolCall[];
  readonly tokens?: TokensSummary | null;
}

export interface BugReportSubagentRedaction {
  readonly sanitized: boolean;
  readonly fullTranscriptOmitted: boolean;
  readonly totalMessages: number;
  readonly includedMessages: number;
  readonly omittedMessages: number;
  readonly truncatedFields: number;
  readonly sourceRecordingAvailable: boolean;
  readonly omissionNotice?: string;
}

export interface BugReportSubagentContext {
  readonly parentSessionId: string;
  readonly parentCallId?: string;
  readonly parentToolStatus?: CoreToolCallStatus;
  readonly agentId?: string;
  readonly agentName: string;
  readonly kind: 'local' | 'remote' | 'unknown';
  readonly objective?: string;
  readonly model?: string;
  readonly startTime?: string;
  readonly lastUpdated?: string;
  readonly terminateReason?: AgentTerminateMode;
  readonly error?: string;
  readonly turnCount?: number;
  readonly durationMs?: number;
  readonly summary?: string;
  readonly toolCalls: {
    readonly total: number;
    readonly failedTotal: number;
    readonly byStatus: Readonly<Record<string, number>>;
    readonly byName: Readonly<Record<string, number>>;
    readonly failed: readonly BugReportFailedToolCall[];
  };
  readonly touchedPaths: readonly string[];
  readonly transcriptTail: readonly BugReportTranscriptEntry[];
  readonly redaction: BugReportSubagentRedaction;
}

export interface BugReportSubagentArtifact {
  readonly schemaVersion: typeof BUG_REPORT_SUBAGENT_SCHEMA_VERSION;
  readonly exportedAt: string;
  readonly parentSessionId: string;
  readonly parentSessionIds: readonly string[];
  readonly totalSubagentsFound: number;
  readonly omittedSubagents: number;
  readonly subagents: readonly BugReportSubagentContext[];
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
  readonly homePatterns: readonly RegExp[];
}

interface ParentSubagentLink {
  parentCallId: string;
  parentToolStatus: CoreToolCallStatus;
  agentId?: string;
  agentName?: string;
  objective?: string;
  progress?: SubagentProgress;
  timestamp?: string;
  result?: PartListUnion | null;
  description?: string;
}

interface ChildRecordingMetadataEntry {
  parentSessionId: string;
  filePath: string;
  metadata: ConversationRecord;
}

interface SubagentCandidate {
  kind: 'child' | 'parentOnly';
  parentSessionId: string;
  startTime: string;
  isPrioritized: boolean;
  childEntry?: ChildRecordingMetadataEntry;
  parentLink?: ParentSubagentLink;
}

function getStringField(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  return typeof value === 'string' ? value : undefined;
}

function toAgentTerminateMode(value: unknown): AgentTerminateMode | undefined {
  return typeof value === 'string'
    ? TERMINATE_MODE_BY_VALUE.get(value)
    : undefined;
}

function toCoreToolCallStatus(value: unknown): CoreToolCallStatus | undefined {
  return typeof value === 'string'
    ? CORE_TOOL_STATUS_BY_VALUE.get(value)
    : undefined;
}

function toBugReportToolStatus(value: unknown): BugReportToolStatus {
  if (typeof value === 'string') {
    const core = CORE_TOOL_STATUS_BY_VALUE.get(value);
    if (core) return core;
    const sub = SUBAGENT_STATE_BY_VALUE.get(value);
    if (sub) return sub;
  }
  return CoreToolCallStatus.Error;
}

function incrementCount(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function countMapToRecord(map: Map<string, number>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [key, count] of map.entries()) {
    Object.defineProperty(result, key, {
      value: count,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildHomeDirPatterns(): readonly RegExp[] {
  const candidateHomes = new Set<string>();
  try {
    const configuredHome = homedir();
    if (configuredHome) candidateHomes.add(configuredHome);
  } catch (error) {
    debugLogger.warn('Failed to resolve configured home directory:', error);
  }
  try {
    const osHome = os.homedir();
    if (osHome) candidateHomes.add(osHome);
  } catch (error) {
    debugLogger.warn('Failed to resolve OS home directory:', error);
  }
  if (candidateHomes.size === 0) {
    return [];
  }

  const sortedHomes = Array.from(candidateHomes)
    .map((h) => h.replace(/[\\/]+$/, ''))
    .filter(
      (h) => h.length > 0 && h !== '/' && h !== '\\' && !/^[a-zA-Z]:$/.test(h),
    )
    .sort((a, b) => b.length - a.length);

  const patterns: RegExp[] = [];
  for (const home of sortedHomes) {
    const variants = new Set<string>([home, home.replace(/\\/g, '/')]);
    for (const variant of variants) {
      // Boundary-aware, case-insensitive replacement avoids prefix collisions
      // like /home/al matching inside /home/alice/repo and handles Windows/macOS casing.
      patterns.push(
        new RegExp(
          `(?<![A-Za-z0-9_])${escapeRegExp(variant)}(?=$|[/\\\\\\s"'\`<>|:,;)\\]])`,
          'gi',
        ),
      );
    }
  }
  return patterns;
}

function redactHomeDir(text: string, homePatterns: readonly RegExp[]): string {
  if (!text || homePatterns.length === 0) return text;

  let result = text;
  for (const pattern of homePatterns) {
    result = result.replace(pattern, '~');
  }
  return result;
}

function sanitizeAndBoundText(
  rawText: string,
  maxLength: number,
  tracker: TruncationTracker,
): string {
  const preLimit = Math.max(maxLength * 2, 4096);
  let working = rawText;
  let preOmitted = 0;
  if (working.length > preLimit) {
    preOmitted = working.length - preLimit;
    working = working.slice(0, preLimit);
  }

  const sanitized = sanitizeErrorMessage(
    redactHomeDir(working, tracker.homePatterns),
  );
  if (sanitized.length <= maxLength && preOmitted === 0) {
    return sanitized;
  }

  const sliceLen = Math.min(sanitized.length, maxLength);
  const omitted = Math.max(0, sanitized.length - sliceLen) + preOmitted;
  tracker.truncatedFields += 1;
  return `${sanitized.slice(0, sliceLen)} ... [TRUNCATED: ${omitted} chars omitted]`;
}

function sanitizeInlineLabel(
  rawValue: string,
  maxLength: number,
  homePatterns: readonly RegExp[],
): string {
  const cleaned = sanitizeErrorMessage(redactHomeDir(rawValue, homePatterns))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxLength - 3))}...`;
}

interface NodeBudget {
  remaining: number;
}

function sanitizeAndBoundValue(
  value: unknown,
  tracker: TruncationTracker,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
  nodeBudget: NodeBudget = { remaining: MAX_BUG_REPORT_ARG_NODES },
): unknown {
  if (nodeBudget.remaining <= 0) {
    tracker.truncatedFields += 1;
    return '[TRUNCATED: max nodes reached]';
  }
  nodeBudget.remaining -= 1;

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
  if (typeof value !== 'object') {
    return String(value);
  }
  if (seen.has(value)) {
    tracker.truncatedFields += 1;
    return '[TRUNCATED: circular reference]';
  }
  if (depth >= MAX_BUG_REPORT_ARG_DEPTH) {
    tracker.truncatedFields += 1;
    return '[TRUNCATED: max depth reached]';
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const limited: unknown[] = [];
      const maxItems = Math.min(value.length, MAX_BUG_REPORT_ARG_ARRAY_LENGTH);
      for (let idx = 0; idx < maxItems; idx++) {
        if (nodeBudget.remaining <= 0) {
          break;
        }
        limited.push(
          sanitizeAndBoundValue(
            value[idx],
            tracker,
            depth + 1,
            seen,
            nodeBudget,
          ),
        );
      }
      const omittedItems = value.length - limited.length;
      if (omittedItems > 0) {
        tracker.truncatedFields += 1;
        limited.push(`[TRUNCATED: ${omittedItems} items omitted]`);
      }
      return limited;
    }

    if (isRecord(value)) {
      const result: Record<string, unknown> = {};
      const entries = Object.entries(value);
      const maxEntries = Math.min(entries.length, MAX_BUG_REPORT_ARG_KEYS);
      let includedKeys = 0;
      for (let idx = 0; idx < maxEntries; idx++) {
        if (nodeBudget.remaining <= 0) {
          break;
        }
        const [rawKey, nested] = entries[idx];
        const safeKey = sanitizeAndBoundText(
          rawKey,
          MAX_BUG_REPORT_ARG_KEY_LENGTH,
          tracker,
        );
        let safeVal: unknown;
        if (isSensitiveKey(rawKey)) {
          nodeBudget.remaining -= 1;
          safeVal = '[REDACTED]';
        } else {
          safeVal = sanitizeAndBoundValue(
            nested,
            tracker,
            depth + 1,
            seen,
            nodeBudget,
          );
        }
        Object.defineProperty(result, safeKey, {
          value: safeVal,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        includedKeys += 1;
      }
      const omittedKeys = entries.length - includedKeys;
      if (omittedKeys > 0) {
        tracker.truncatedFields += 1;
        Object.defineProperty(result, '__truncatedKeys', {
          value: `[TRUNCATED: ${omittedKeys} keys omitted]`,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    }

    return String(value);
  } finally {
    seen.delete(value);
  }
}

function sanitizeAndBoundArgs(
  args: unknown,
  tracker: TruncationTracker,
): unknown {
  if (args === undefined || args === null) {
    return undefined;
  }
  return sanitizeAndBoundValue(args, tracker, 0);
}

function partListToReadableString(
  content: PartListUnion | null | undefined,
  tracker: TruncationTracker,
  omitContentReadingOutputs = true,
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
    if (!isRecord(part)) {
      continue;
    }
    const textValue = getStringField(part, 'text');
    if (textValue) {
      segments.push(textValue);
    } else if (isRecord(part['functionCall'])) {
      const name = getStringField(part['functionCall'], 'name') ?? 'unknown';
      segments.push(`[functionCall: ${name}]`);
    } else if (isRecord(part['functionResponse'])) {
      const funcName = getStringField(part['functionResponse'], 'name');
      const resp = part['functionResponse']['response'];
      if (isRecord(resp)) {
        const errStr = getStringField(resp, 'error');
        const outStr = getStringField(resp, 'output');
        if (errStr !== undefined) {
          segments.push(errStr);
        } else if (
          omitContentReadingOutputs &&
          funcName &&
          CONTENT_READING_TOOL_NAMES.has(funcName)
        ) {
          segments.push(`[functionResponse: ${funcName} (output omitted)]`);
        } else if (outStr !== undefined) {
          segments.push(outStr);
        } else {
          try {
            const sanitizedResp = sanitizeAndBoundValue(resp, tracker, 0);
            segments.push(JSON.stringify(sanitizedResp));
          } catch {
            segments.push('[unserializable functionResponse]');
          }
        }
      }
    } else if (isRecord(part['inlineData'])) {
      const mimeType =
        getStringField(part['inlineData'], 'mimeType') ??
        'application/octet-stream';
      segments.push(`[binary:${mimeType}]`);
    } else if (isRecord(part['fileData'])) {
      const mimeType =
        getStringField(part['fileData'], 'mimeType') ??
        'application/octet-stream';
      segments.push(`[fileData:${mimeType}]`);
    }
  }

  return segments.join('\n');
}

function extractToolCallError(
  toolCall: ToolCallRecord,
  tracker: TruncationTracker,
): string | undefined {
  const fromResult = partListToReadableString(toolCall.result, tracker, false);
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

function isPathLikeKey(key: string): boolean {
  if (isSensitiveKey(key)) {
    return false;
  }
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return tokens.length > 0 && PATH_KEY_TOKENS.has(tokens[tokens.length - 1]);
}

function isSensitiveFilePath(filePath: string): boolean {
  const normalized = path.posix.normalize(filePath.replace(/\\/g, '/'));
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) {
    return false;
  }

  const lowerSegments = segments.map((s) => s.toLowerCase());
  const basename = lowerSegments[lowerSegments.length - 1];
  const ext = path.posix.extname(basename);

  if (SENSITIVE_FILE_EXTENSIONS.has(ext)) {
    return true;
  }
  if (SENSITIVE_BASENAMES.has(basename)) {
    return true;
  }
  if (
    basename === '.env' ||
    (basename.startsWith('.env.') && !SAFE_ENV_TEMPLATES.has(basename))
  ) {
    return true;
  }
  for (const segment of lowerSegments) {
    if (SENSITIVE_DIR_SEGMENTS.has(segment)) {
      return true;
    }
  }
  for (let i = 0; i < lowerSegments.length - 1; i++) {
    const dir = lowerSegments[i];
    const next = lowerSegments[i + 1];
    if (
      (dir === '.aws' && (next === 'credentials' || next === 'config')) ||
      (dir === '.docker' && next === 'config.json') ||
      (dir === '.kube' && next === 'config')
    ) {
      return true;
    }
  }
  return false;
}

function normalizeTouchedPath(
  candidate: string,
  homePatterns: readonly RegExp[],
  projectRoot?: string,
): string | null {
  const trimmed = candidate.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 300 ||
    trimmed.includes('\n') ||
    trimmed.includes('\r') ||
    trimmed.includes('\0') ||
    (!trimmed.includes('/') &&
      !trimmed.includes('\\') &&
      !trimmed.startsWith('.') &&
      path.extname(trimmed).length === 0)
  ) {
    return null;
  }

  let normalized = trimmed;
  if (projectRoot) {
    if (!path.isAbsolute(trimmed) && /^[a-zA-Z]:[\\/]/.test(trimmed)) {
      return null;
    }
    const resolvedRoot = path.resolve(projectRoot);
    const resolvedTarget = path.resolve(
      resolvedRoot,
      path.isAbsolute(trimmed) ? trimmed : trimmed.replace(/\\/g, '/'),
    );
    const relative = path.relative(resolvedRoot, resolvedTarget);
    if (relative === '') {
      normalized = '.';
    } else if (
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      normalized = relative;
    } else {
      return null;
    }
  } else {
    const posixNormalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
    if (posixNormalized.split('/').includes('..')) {
      return null;
    }
    normalized = posixNormalized;
  }

  if (isSensitiveFilePath(normalized)) {
    return null;
  }

  normalized = redactHomeDir(normalized, homePatterns).replace(/\\/g, '/');
  if (isSensitiveFilePath(normalized)) {
    return null;
  }

  const sanitized = sanitizeErrorMessage(normalized);
  if (sanitized !== normalized || sanitized.length === 0) {
    return null;
  }
  return sanitized;
}

function collectTouchedPathsFromValue(
  value: unknown,
  paths: Set<string>,
  homePatterns: readonly RegExp[],
  projectRoot?: string,
  keyHint?: string,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>(),
): void {
  if (
    paths.size >= MAX_BUG_REPORT_TOUCHED_PATHS ||
    depth > MAX_BUG_REPORT_ARG_DEPTH
  ) {
    return;
  }

  if (typeof value === 'string') {
    if (!keyHint || !isPathLikeKey(keyHint)) {
      return;
    }
    const normalized = normalizeTouchedPath(value, homePatterns, projectRoot);
    if (normalized) {
      paths.add(normalized);
    }
    return;
  }

  if (typeof value !== 'object' || value === null) {
    return;
  }
  if (seen.has(value)) {
    return;
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        collectTouchedPathsFromValue(
          item,
          paths,
          homePatterns,
          projectRoot,
          keyHint,
          depth + 1,
          seen,
        );
        if (paths.size >= MAX_BUG_REPORT_TOUCHED_PATHS) {
          return;
        }
      }
      return;
    }

    if (!isRecord(value)) {
      return;
    }

    for (const [key, nested] of Object.entries(value)) {
      if (isSensitiveKey(key)) {
        continue;
      }
      collectTouchedPathsFromValue(
        nested,
        paths,
        homePatterns,
        projectRoot,
        key,
        depth + 1,
        seen,
      );
      if (paths.size >= MAX_BUG_REPORT_TOUCHED_PATHS) {
        return;
      }
    }
  } finally {
    seen.delete(value);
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

function extractTextFromPart(part: unknown): string | undefined {
  if (typeof part === 'string') {
    return part.trim() || undefined;
  }
  if (isRecord(part)) {
    const textVal = getStringField(part, 'text')?.trim();
    if (textVal) return textVal;
  }
  return undefined;
}

function extractFirstUserQuery(
  messages: readonly MessageRecord[],
  homePatterns: readonly RegExp[],
): string | undefined {
  const firstUser = messages.find((m) => m.type === 'user');
  if (!firstUser) return undefined;
  const content = firstUser.content;
  if (typeof content === 'string') {
    return content.trim() || undefined;
  }
  const localTracker: TruncationTracker = { truncatedFields: 0, homePatterns };
  if (Array.isArray(content)) {
    if (content.length === 0) {
      return undefined;
    }
    // LocalAgentExecutor appends the agent query as the final part after
    // optional environment memory (GEMINI.md) and steering hints. When
    // multiple parts exist, inspect only the final part so an empty or
    // whitespace query never falls back to content[0] (environmentMemory).
    if (content.length > 1) {
      return extractTextFromPart(content[content.length - 1]);
    }
    return (
      extractTextFromPart(content[0]) ??
      (partListToReadableString(content[0], localTracker).trim() || undefined)
    );
  }
  const fallback = partListToReadableString(content, localTracker).trim();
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
      const status =
        toCoreToolCallStatus(tc.status) ??
        previous?.parentToolStatus ??
        CoreToolCallStatus.Error;
      byCallId.set(tc.id, {
        parentCallId: tc.id,
        parentToolStatus: status,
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

async function loadChildMetadataForSessions(
  tempDir: string,
  sessionIds: readonly string[],
): Promise<ChildRecordingMetadataEntry[]> {
  const chatsDir = path.join(tempDir, 'chats');
  const results: ChildRecordingMetadataEntry[] = [];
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
        const metadata = await loadConversationRecord(filePath, {
          metadataOnly: true,
        });
        if (!metadata) continue;
        if (metadata.kind && metadata.kind !== 'subagent') continue;
        if (seenAgentIds.has(metadata.sessionId)) continue;
        seenAgentIds.add(metadata.sessionId);
        results.push({ parentSessionId, filePath, metadata });
      } catch (error) {
        debugLogger.warn(
          `Failed to load subagent recording metadata ${filePath}:`,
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
  isFirstUserMessage: boolean,
): BugReportTranscriptEntry {
  // On turn 0, LocalAgentExecutor prepends environmentMemory (GEMINI.md) and
  // steering hints before the actual agent query part. Export only the query
  // so user instructions/memory are not leaked into the bug report.
  const rawContent =
    isFirstUserMessage && Array.isArray(msg.content) && msg.content.length > 1
      ? (extractFirstUserQuery([msg], tracker.homePatterns) ?? '')
      : partListToReadableString(msg.content, tracker);

  const content =
    rawContent.trim().length > 0
      ? sanitizeAndBoundText(rawContent, MAX_BUG_REPORT_TEXT_LENGTH, tracker)
      : undefined;

  let model: string | undefined;
  let thoughts:
    | Array<{ readonly subject: string; readonly description: string }>
    | undefined;
  let toolCalls: BugReportTranscriptToolCall[] | undefined;
  let tokens: TokensSummary | null | undefined;

  if (msg.type === 'gemini') {
    if (msg.model) {
      model = msg.model;
    }
    if (msg.thoughts && msg.thoughts.length > 0) {
      const cappedThoughts =
        msg.thoughts.length > MAX_BUG_REPORT_THOUGHTS_PER_MESSAGE
          ? msg.thoughts.slice(-MAX_BUG_REPORT_THOUGHTS_PER_MESSAGE)
          : msg.thoughts;
      if (msg.thoughts.length > MAX_BUG_REPORT_THOUGHTS_PER_MESSAGE) {
        tracker.truncatedFields += 1;
      }
      thoughts = cappedThoughts.map((t) => ({
        subject: sanitizeAndBoundText(
          t.subject,
          MAX_BUG_REPORT_ARG_STRING_LENGTH,
          tracker,
        ),
        description: sanitizeAndBoundText(
          t.description,
          MAX_BUG_REPORT_TEXT_LENGTH,
          tracker,
        ),
      }));
    }
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      const cappedToolCalls =
        msg.toolCalls.length > MAX_BUG_REPORT_TOOL_CALLS_PER_MESSAGE
          ? msg.toolCalls.slice(-MAX_BUG_REPORT_TOOL_CALLS_PER_MESSAGE)
          : msg.toolCalls;
      if (msg.toolCalls.length > MAX_BUG_REPORT_TOOL_CALLS_PER_MESSAGE) {
        tracker.truncatedFields += 1;
      }
      toolCalls = cappedToolCalls.map((tc) => {
        const status = toBugReportToolStatus(tc.status);
        const isFailed = FAILED_TOOL_STATUSES.has(status);
        const omitRawOutput =
          !isFailed && CONTENT_READING_TOOL_NAMES.has(tc.name);
        const resultStr = omitRawOutput
          ? ''
          : partListToReadableString(tc.result, tracker, !isFailed).trim();
        return {
          id: tc.id,
          name: tc.name,
          status,
          ...(tc.args !== undefined
            ? { args: sanitizeAndBoundArgs(tc.args, tracker) }
            : {}),
          ...(resultStr
            ? {
                resultPreview: sanitizeAndBoundText(
                  resultStr,
                  MAX_BUG_REPORT_RESULT_PREVIEW_LENGTH,
                  tracker,
                ),
              }
            : {}),
        };
      });
    }
    if (msg.tokens) {
      tokens = msg.tokens;
    }
  }

  return {
    id: msg.id,
    type: msg.type,
    timestamp: msg.timestamp,
    ...(model !== undefined ? { model } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(thoughts !== undefined ? { thoughts } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
  };
}

function extractLatestNonToolActivityError(
  activity: readonly SubagentActivityItem[] | undefined,
): string | undefined {
  if (!activity) return undefined;
  for (let i = activity.length - 1; i >= 0; i--) {
    const item = activity[i];
    if (
      item.type !== 'tool_call' &&
      item.status === SubagentState.ERROR &&
      item.content.trim().length > 0
    ) {
      return item.content.trim();
    }
  }
  return undefined;
}

function isFailedSubagentOutcome(
  terminateReason: AgentTerminateMode | undefined,
  progressState: SubagentState | undefined,
  parentToolStatus: CoreToolCallStatus | undefined,
): boolean {
  if (
    terminateReason !== undefined &&
    terminateReason !== AgentTerminateMode.GOAL &&
    terminateReason !== AgentTerminateMode.ABORTED
  ) {
    return true;
  }
  if (terminateReason === AgentTerminateMode.GOAL) {
    return false;
  }
  if (progressState === SubagentState.ERROR) {
    return true;
  }
  if (parentToolStatus === CoreToolCallStatus.Error) {
    return true;
  }
  return false;
}

function buildOmissionNotice(
  omittedMessages: number,
  includedMessages: number,
  totalMessages: number,
  truncatedFields: number,
  extraNotice?: string,
): string | undefined {
  const parts: string[] = [];
  if (extraNotice) {
    parts.push(extraNotice);
  }
  if (omittedMessages > 0) {
    parts.push(
      `${omittedMessages} earlier message(s) omitted (keeping last ${includedMessages} of ${totalMessages})`,
    );
  }
  if (truncatedFields > 0) {
    parts.push(`${truncatedFields} oversized field(s) truncated`);
  }
  return parts.length > 0 ? parts.join('; ') : undefined;
}

function buildContextFromChildRecording(
  parentSessionId: string,
  record: ConversationRecord,
  parentLink: ParentSubagentLink | undefined,
  homePatterns: readonly RegExp[],
  projectRoot?: string,
  getAgentKind?: (agentName: string) => 'local' | 'remote' | undefined,
): BugReportSubagentContext {
  const tracker: TruncationTracker = { truncatedFields: 0, homePatterns };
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

  const byStatusMap = new Map<string, number>();
  const byNameMap = new Map<string, number>();
  const allFailedToolCalls: ToolCallRecord[] = [];
  const touchedPathsSet = new Set<string>();

  for (const tc of latestToolCalls.values()) {
    const status = tc.status ?? CoreToolCallStatus.Error;
    const name = tc.name?.trim() || 'generic_tool';
    incrementCount(byStatusMap, status);
    incrementCount(byNameMap, name);
    collectTouchedPathsFromValue(
      tc.args,
      touchedPathsSet,
      homePatterns,
      projectRoot,
    );

    if (FAILED_TOOL_STATUSES.has(status)) {
      allFailedToolCalls.push(tc);
    }
  }

  const failedTotal = allFailedToolCalls.length;
  const keptFailedCalls =
    failedTotal > MAX_BUG_REPORT_FAILED_TOOL_CALLS
      ? allFailedToolCalls.slice(-MAX_BUG_REPORT_FAILED_TOOL_CALLS)
      : allFailedToolCalls;
  if (failedTotal > MAX_BUG_REPORT_FAILED_TOOL_CALLS) {
    tracker.truncatedFields += 1;
  }

  const failed: BugReportFailedToolCall[] = keptFailedCalls.map((tc) => {
    const errorStr = extractToolCallError(tc, tracker);
    return {
      id: tc.id,
      name: tc.name?.trim() || 'generic_tool',
      status: toBugReportToolStatus(tc.status),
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
    };
  });

  const firstUserMessageIndex = messages.findIndex((m) => m.type === 'user');
  const totalMessages = messages.length;
  const tailStartIndex =
    totalMessages > MAX_BUG_REPORT_TRANSCRIPT_MESSAGES
      ? totalMessages - MAX_BUG_REPORT_TRANSCRIPT_MESSAGES
      : 0;
  const tailSlice = messages.slice(tailStartIndex);
  const omittedMessages = totalMessages - tailSlice.length;
  const transcriptTail = tailSlice.map((msg, idx) =>
    buildTranscriptEntry(
      msg,
      tracker,
      tailStartIndex + idx === firstUserMessageIndex,
    ),
  );

  const agentName = meta?.agentName ?? parentLink?.agentName ?? 'unknown';
  const rawObjective =
    meta?.objective ??
    parentLink?.objective ??
    extractFirstUserQuery(messages, homePatterns);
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

  const terminateReason =
    toAgentTerminateMode(meta?.terminateReason) ??
    parentLink?.progress?.terminateReason;

  let rawFatalError: string | undefined = meta?.error;
  if (
    !rawFatalError &&
    isFailedSubagentOutcome(
      terminateReason,
      parentLink?.progress?.state,
      parentLink?.parentToolStatus,
    )
  ) {
    rawFatalError =
      extractLatestNonToolActivityError(parentLink?.progress?.recentActivity) ??
      (parentLink?.progress?.state === SubagentState.ERROR ||
      parentLink?.parentToolStatus === CoreToolCallStatus.Error
        ? parentLink?.progress?.result?.trim() ||
          partListToReadableString(parentLink?.result, tracker).trim() ||
          undefined
        : undefined);
  }
  const error = rawFatalError
    ? sanitizeAndBoundText(rawFatalError, MAX_BUG_REPORT_TEXT_LENGTH, tracker)
    : undefined;

  const fullTranscriptOmitted =
    omittedMessages > 0 || tracker.truncatedFields > 0;
  const omissionNotice = buildOmissionNotice(
    omittedMessages,
    transcriptTail.length,
    totalMessages,
    tracker.truncatedFields,
  );

  return {
    parentSessionId: meta?.parentSessionId ?? parentSessionId,
    parentCallId: meta?.parentCallId ?? parentLink?.parentCallId,
    parentToolStatus: parentLink?.parentToolStatus,
    agentId: record.sessionId,
    agentName,
    kind: getAgentKind?.(agentName) ?? 'local',
    objective,
    model: meta?.model ?? lastModel,
    startTime: record.startTime,
    lastUpdated: record.lastUpdated,
    terminateReason,
    ...(error ? { error } : {}),
    turnCount:
      meta?.turnCount ?? (geminiTurnCount > 0 ? geminiTurnCount : undefined),
    durationMs: meta?.durationMs,
    summary,
    toolCalls: {
      total: latestToolCalls.size,
      failedTotal,
      byStatus: countMapToRecord(byStatusMap),
      byName: countMapToRecord(byNameMap),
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
      ...(omissionNotice ? { omissionNotice } : {}),
    },
  };
}

function buildContextFromParentOnlyLink(
  parentSessionId: string,
  link: ParentSubagentLink,
  homePatterns: readonly RegExp[],
  projectRoot?: string,
  getAgentKind?: (agentName: string) => 'local' | 'remote' | undefined,
): BugReportSubagentContext {
  const tracker: TruncationTracker = { truncatedFields: 0, homePatterns };
  const agentName = link.agentName ?? 'unknown';
  const activity: SubagentActivityItem[] = link.progress?.recentActivity ?? [];

  const byStatusMap = new Map<string, number>();
  const byNameMap = new Map<string, number>();
  const allFailedActivity: Array<{
    item: SubagentActivityItem;
    parsedArgs: unknown;
  }> = [];
  const touchedPathsSet = new Set<string>();
  let totalToolCalls = 0;

  for (const item of activity) {
    if (item.type !== 'tool_call') continue;
    totalToolCalls += 1;
    const status = item.status ?? SubagentState.ERROR;
    const name = item.content?.trim() || 'generic_tool';
    incrementCount(byStatusMap, status);
    incrementCount(byNameMap, name);

    let parsedArgs: unknown;
    if (item.args) {
      try {
        parsedArgs = JSON.parse(item.args) as unknown;
      } catch {
        parsedArgs = item.args;
      }
      collectTouchedPathsFromValue(
        parsedArgs,
        touchedPathsSet,
        homePatterns,
        projectRoot,
      );
    }

    if (FAILED_TOOL_STATUSES.has(status)) {
      allFailedActivity.push({ item, parsedArgs });
    }
  }

  const failedTotal = allFailedActivity.length;
  const keptFailedActivity =
    failedTotal > MAX_BUG_REPORT_FAILED_TOOL_CALLS
      ? allFailedActivity.slice(-MAX_BUG_REPORT_FAILED_TOOL_CALLS)
      : allFailedActivity;
  if (failedTotal > MAX_BUG_REPORT_FAILED_TOOL_CALLS) {
    tracker.truncatedFields += 1;
  }

  const failed: BugReportFailedToolCall[] = keptFailedActivity.map(
    ({ item, parsedArgs }) => ({
      id: item.id,
      name: item.content?.trim() || 'generic_tool',
      status: toBugReportToolStatus(item.status),
      ...(parsedArgs !== undefined
        ? { args: sanitizeAndBoundArgs(parsedArgs, tracker) }
        : {}),
    }),
  );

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
          ? item.content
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
    link.progress?.result ?? partListToReadableString(link.result, tracker);
  const summary = rawResult.trim()
    ? sanitizeAndBoundText(
        rawResult.trim(),
        MAX_BUG_REPORT_TEXT_LENGTH,
        tracker,
      )
    : undefined;

  const terminateReason = link.progress?.terminateReason;
  let rawFatalError: string | undefined;
  if (
    isFailedSubagentOutcome(
      terminateReason,
      link.progress?.state,
      link.parentToolStatus,
    )
  ) {
    rawFatalError =
      extractLatestNonToolActivityError(activity) ??
      (rawResult.trim() || undefined);
  }
  const error = rawFatalError
    ? sanitizeAndBoundText(rawFatalError, MAX_BUG_REPORT_TEXT_LENGTH, tracker)
    : undefined;

  const omissionNotice = buildOmissionNotice(
    omittedMessages,
    transcriptTail.length,
    activity.length,
    tracker.truncatedFields,
    'Full child session recording was unavailable; populated from parent tool call activity metadata.',
  );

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
    terminateReason,
    ...(error ? { error } : {}),
    summary,
    toolCalls: {
      total: totalToolCalls,
      failedTotal,
      byStatus: countMapToRecord(byStatusMap),
      byName: countMapToRecord(byNameMap),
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
      ...(omissionNotice ? { omissionNotice } : {}),
    },
  };
}

function isNonGoalOrFailed(ctx: BugReportSubagentContext): boolean {
  if (ctx.error) return true;
  if (ctx.toolCalls.failedTotal > 0) return true;
  if (ctx.parentToolStatus && FAILED_TOOL_STATUSES.has(ctx.parentToolStatus)) {
    return true;
  }
  if (ctx.terminateReason && ctx.terminateReason !== AgentTerminateMode.GOAL) {
    return true;
  }
  return false;
}

function isCandidatePrioritized(
  metadata: ConversationRecord | undefined,
  parentLink: ParentSubagentLink | undefined,
): boolean {
  const meta = metadata?.subagentMetadata;
  if (meta?.error) return true;
  const terminateReason =
    toAgentTerminateMode(meta?.terminateReason) ??
    parentLink?.progress?.terminateReason;
  if (terminateReason && terminateReason !== AgentTerminateMode.GOAL) {
    return true;
  }
  if (
    parentLink?.parentToolStatus &&
    FAILED_TOOL_STATUSES.has(parentLink.parentToolStatus)
  ) {
    return true;
  }
  if (
    parentLink?.progress?.state === SubagentState.ERROR ||
    parentLink?.progress?.state === SubagentState.CANCELLED
  ) {
    return true;
  }
  if (
    parentLink?.progress?.recentActivity?.some((item) =>
      FAILED_TOOL_STATUSES.has(item.status),
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Selects up to `maxCount` items prioritizing failing/abnormal entries first
 * (from most recent backward), then filling remaining slots with the most
 * recent entries, while preserving chronological order in the returned slice.
 */
function selectPrioritizedItems<T>(
  items: readonly T[],
  maxCount: number,
  getStartTime: (item: T) => string,
  isPrioritized: (item: T) => boolean,
): { included: T[]; omitted: number } {
  const sorted = [...items].sort((a, b) =>
    getStartTime(a).localeCompare(getStartTime(b)),
  );
  if (sorted.length <= maxCount) {
    return { included: sorted, omitted: 0 };
  }

  const selectedIndices = new Set<number>();
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (isPrioritized(sorted[i]) && selectedIndices.size < maxCount) {
      selectedIndices.add(i);
    }
  }
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (selectedIndices.size >= maxCount) break;
    selectedIndices.add(i);
  }

  const included = sorted.filter((_, idx) => selectedIndices.has(idx));
  return {
    included,
    omitted: sorted.length - included.length,
  };
}

function serializeSubagentBugReportArtifact(
  artifact: BugReportSubagentArtifact,
): string {
  return JSON.stringify(artifact, null, 2);
}

function measureArtifactBytes(artifact: BugReportSubagentArtifact): number {
  return Buffer.byteLength(
    serializeSubagentBugReportArtifact(artifact),
    'utf8',
  );
}

function enforceArtifactSizeBudget(
  artifact: BugReportSubagentArtifact,
  maxBytes = MAX_BUG_REPORT_ARTIFACT_BYTES,
): BugReportSubagentArtifact {
  if (measureArtifactBytes(artifact) <= maxBytes) {
    return artifact;
  }

  const subagents = [...artifact.subagents];
  let omittedSubagents = artifact.omittedSubagents;

  const makeArtifact = (): BugReportSubagentArtifact => ({
    ...artifact,
    omittedSubagents,
    subagents,
  });

  // Phase 1: Progressively trim transcript tails (non-failed runs first, then longest).
  while (measureArtifactBytes(makeArtifact()) > maxBytes) {
    let targetIdx = -1;
    let bestScore = -1;

    for (let i = 0; i < subagents.length; i++) {
      const len = subagents[i].transcriptTail.length;
      if (len === 0) continue;
      // Prefer trimming non-failed subagents first, then longer tails.
      const score = (isNonGoalOrFailed(subagents[i]) ? 0 : 1_000_000) + len;
      if (score > bestScore) {
        bestScore = score;
        targetIdx = i;
      }
    }

    if (targetIdx === -1) {
      break;
    }

    const current = subagents[targetIdx];
    const nextKeep = Math.floor(current.transcriptTail.length / 2);
    const nextTail =
      nextKeep > 0 ? current.transcriptTail.slice(-nextKeep) : [];
    const totalMessages = current.redaction.totalMessages;
    const omittedMessages = Math.max(0, totalMessages - nextTail.length);
    const extraNotice = current.redaction.sourceRecordingAvailable
      ? 'Artifact size limit reached; trimmed transcript tail.'
      : 'Full child session recording was unavailable; populated from parent tool call activity metadata; artifact size limit reached.';
    const omissionNotice = buildOmissionNotice(
      omittedMessages,
      nextTail.length,
      totalMessages,
      current.redaction.truncatedFields,
      extraNotice,
    );

    subagents[targetIdx] = {
      ...current,
      transcriptTail: nextTail,
      redaction: {
        ...current.redaction,
        fullTranscriptOmitted: true,
        includedMessages: nextTail.length,
        omittedMessages,
        ...(omissionNotice ? { omissionNotice } : {}),
      },
    };
  }

  // Phase 2: If still over budget, drop lowest-priority subagents (oldest non-failed first).
  while (
    subagents.length > 1 &&
    measureArtifactBytes(makeArtifact()) > maxBytes
  ) {
    const nonFailedIdx = subagents.findIndex((s) => !isNonGoalOrFailed(s));
    const dropIdx = nonFailedIdx !== -1 ? nonFailedIdx : 0;
    subagents.splice(dropIdx, 1);
    omittedSubagents += 1;
  }

  // Phase 3: Final fallback if a single remaining subagent still exceeds the
  // serialized byte budget (e.g. oversized failed tool args, huge byName maps,
  // or large summary/objective/error fields).
  if (
    subagents.length === 1 &&
    measureArtifactBytes(makeArtifact()) > maxBytes
  ) {
    const updateSingle = (
      updater: (
        current: BugReportSubagentContext,
      ) => Partial<BugReportSubagentContext>,
    ): void => {
      const current = subagents[0];
      const nextTruncatedFields = current.redaction.truncatedFields + 1;
      const extraNotice = current.redaction.sourceRecordingAvailable
        ? 'Artifact size limit reached; trimmed oversized subagent fields.'
        : 'Full child session recording was unavailable; populated from parent tool call activity metadata; artifact size limit reached; trimmed oversized subagent fields.';
      const omissionNotice = buildOmissionNotice(
        current.redaction.omittedMessages,
        current.redaction.includedMessages,
        current.redaction.totalMessages,
        nextTruncatedFields,
        extraNotice,
      );
      subagents[0] = {
        ...current,
        ...updater(current),
        redaction: {
          ...current.redaction,
          fullTranscriptOmitted: true,
          truncatedFields: nextTruncatedFields,
          ...(omissionNotice ? { omissionNotice } : {}),
        },
      };
    };

    // 3a. Strip args from failed tool calls while preserving error messages.
    if (subagents[0].toolCalls.failed.some((tc) => tc.args !== undefined)) {
      updateSingle((current) => ({
        toolCalls: {
          ...current.toolCalls,
          failed: current.toolCalls.failed.map((tc) => ({
            id: tc.id,
            name: tc.name,
            status: tc.status,
            ...(tc.timestamp !== undefined ? { timestamp: tc.timestamp } : {}),
            ...(tc.error !== undefined ? { error: tc.error } : {}),
          })),
        },
      }));
    }

    // 3b. Progressively halve failed tool call entries (keeping most recent).
    while (
      subagents[0].toolCalls.failed.length > 0 &&
      measureArtifactBytes(makeArtifact()) > maxBytes
    ) {
      const nextKeep = Math.floor(subagents[0].toolCalls.failed.length / 2);
      updateSingle((current) => ({
        toolCalls: {
          ...current.toolCalls,
          failed: nextKeep > 0 ? current.toolCalls.failed.slice(-nextKeep) : [],
        },
      }));
    }

    // 3c. Cap oversized byName map to top entries (+ __other), or clear if still over.
    if (
      measureArtifactBytes(makeArtifact()) > maxBytes &&
      Object.keys(subagents[0].toolCalls.byName).length >
        MAX_BUG_REPORT_BY_NAME_FALLBACK_ENTRIES
    ) {
      updateSingle((current) => {
        const sortedEntries = Object.entries(current.toolCalls.byName).sort(
          (a, b) => b[1] - a[1],
        );
        const topEntries = sortedEntries.slice(
          0,
          MAX_BUG_REPORT_BY_NAME_FALLBACK_ENTRIES,
        );
        const otherCount = sortedEntries
          .slice(MAX_BUG_REPORT_BY_NAME_FALLBACK_ENTRIES)
          .reduce((sum, [, count]) => sum + count, 0);
        const compactMap = new Map<string, number>(topEntries);
        if (otherCount > 0) {
          compactMap.set(
            '__other',
            (compactMap.get('__other') ?? 0) + otherCount,
          );
        }
        return {
          toolCalls: {
            ...current.toolCalls,
            byName: countMapToRecord(compactMap),
          },
        };
      });
    }

    if (
      measureArtifactBytes(makeArtifact()) > maxBytes &&
      Object.keys(subagents[0].toolCalls.byName).length > 0
    ) {
      updateSingle((current) => ({
        toolCalls: {
          ...current.toolCalls,
          byName: {},
        },
      }));
    }

    // 3d. Clear touchedPaths, summary, objective, and error if still over budget.
    if (
      measureArtifactBytes(makeArtifact()) > maxBytes &&
      subagents[0].touchedPaths.length > 0
    ) {
      updateSingle(() => ({ touchedPaths: [] }));
    }
    if (
      measureArtifactBytes(makeArtifact()) > maxBytes &&
      subagents[0].summary !== undefined
    ) {
      updateSingle(() => ({ summary: undefined }));
    }
    if (
      measureArtifactBytes(makeArtifact()) > maxBytes &&
      subagents[0].objective !== undefined
    ) {
      updateSingle(() => ({ objective: undefined }));
    }
    if (
      measureArtifactBytes(makeArtifact()) > maxBytes &&
      subagents[0].error !== undefined
    ) {
      updateSingle(() => ({ error: undefined }));
    }
  }

  return makeArtifact();
}

/**
 * Collects linked, bounded, and best-effort redacted subagent diagnostic
 * context for `/bug`. Returns `null` when no subagents were invoked in the
 * session.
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
  const childMetadataEntries = await loadChildMetadataForSessions(
    options.tempDir,
    uniqueSessionIds,
  );

  if (parentLinks.length === 0 && childMetadataEntries.length === 0) {
    return null;
  }

  // Two-pass parent-child matching: prefer exact agentId matches first, then
  // fall back to parentCallId among remaining unmatched links.
  const matchedParentCallIds = new Set<string>();
  const matchedLinkByChildIndex = new Map<number, ParentSubagentLink>();

  for (let i = 0; i < childMetadataEntries.length; i++) {
    const childSessionId = childMetadataEntries[i].metadata.sessionId;
    const exactMatch = parentLinks.find(
      (link) =>
        !matchedParentCallIds.has(link.parentCallId) &&
        link.agentId !== undefined &&
        link.agentId === childSessionId,
    );
    if (exactMatch) {
      matchedParentCallIds.add(exactMatch.parentCallId);
      matchedLinkByChildIndex.set(i, exactMatch);
    }
  }

  for (let i = 0; i < childMetadataEntries.length; i++) {
    if (matchedLinkByChildIndex.has(i)) continue;
    const metaParentCallId =
      childMetadataEntries[i].metadata.subagentMetadata?.parentCallId;
    if (!metaParentCallId) continue;
    const callIdMatch = parentLinks.find(
      (link) =>
        !matchedParentCallIds.has(link.parentCallId) &&
        link.agentId === undefined &&
        link.parentCallId === metaParentCallId,
    );
    if (callIdMatch) {
      matchedParentCallIds.add(callIdMatch.parentCallId);
      matchedLinkByChildIndex.set(i, callIdMatch);
    }
  }

  const candidates: SubagentCandidate[] = [];
  for (let i = 0; i < childMetadataEntries.length; i++) {
    const childEntry = childMetadataEntries[i];
    const parentLink = matchedLinkByChildIndex.get(i);
    candidates.push({
      kind: 'child',
      parentSessionId: childEntry.parentSessionId,
      startTime: childEntry.metadata.startTime ?? parentLink?.timestamp ?? '',
      isPrioritized: isCandidatePrioritized(childEntry.metadata, parentLink),
      childEntry,
      parentLink,
    });
  }

  for (const link of parentLinks) {
    if (matchedParentCallIds.has(link.parentCallId)) {
      continue;
    }
    candidates.push({
      kind: 'parentOnly',
      parentSessionId: primaryParentSessionId,
      startTime: link.timestamp ?? '',
      isPrioritized: isCandidatePrioritized(undefined, link),
      parentLink: link,
    });
  }

  if (candidates.length === 0) {
    return null;
  }

  const { included: selectedCandidates, omitted } = selectPrioritizedItems(
    candidates,
    MAX_BUG_REPORT_SUBAGENTS,
    (c) => c.startTime,
    (c) => c.isPrioritized,
  );

  // Load full messages only for the selected child recordings, one at a time,
  // so unbounded child JSONL transcripts are not held in memory simultaneously.
  // Resolve and compile home-directory redaction patterns once per collection call.
  const homePatterns = buildHomeDirPatterns();
  const contexts: BugReportSubagentContext[] = [];
  for (const candidate of selectedCandidates) {
    if (candidate.kind === 'child' && candidate.childEntry) {
      let fullRecord: ConversationRecord | null = null;
      try {
        fullRecord = await loadConversationRecord(
          candidate.childEntry.filePath,
        );
      } catch (error) {
        debugLogger.warn(
          `Failed to load subagent recording ${candidate.childEntry.filePath}:`,
          error,
        );
      }
      const recordToUse = fullRecord ?? candidate.childEntry.metadata;
      contexts.push(
        buildContextFromChildRecording(
          candidate.childEntry.parentSessionId,
          recordToUse,
          candidate.parentLink,
          homePatterns,
          options.projectRoot,
          options.getAgentKind,
        ),
      );
    } else if (candidate.parentLink) {
      contexts.push(
        buildContextFromParentOnlyLink(
          candidate.parentSessionId,
          candidate.parentLink,
          homePatterns,
          options.projectRoot,
          options.getAgentKind,
        ),
      );
    }
  }

  if (contexts.length === 0) {
    return null;
  }

  const artifact: BugReportSubagentArtifact = {
    schemaVersion: BUG_REPORT_SUBAGENT_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    parentSessionId: primaryParentSessionId,
    parentSessionIds: uniqueSessionIds,
    totalSubagentsFound: candidates.length,
    omittedSubagents: omitted,
    subagents: contexts,
  };

  return enforceArtifactSizeBudget(artifact);
}

/**
 * Formats a compact, URL-safe markdown summary of subagent runs for `/bug`'s
 * prefilled GitHub issue `info` section, prioritizing failing and most-recent
 * runs.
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
  const { included: shown } = selectPrioritizedItems(
    artifact.subagents,
    MAX_BUG_REPORT_SUMMARY_INFO_ENTRIES,
    (sub) => sub.startTime ?? '',
    isNonGoalOrFailed,
  );

  const homePatterns = buildHomeDirPatterns();
  for (const sub of shown) {
    const shortId = sub.agentId ? sub.agentId.slice(0, 8) : 'unlinked';
    const safeAgentName = sanitizeInlineLabel(
      sub.agentName,
      MAX_BUG_REPORT_AGENT_NAME_LENGTH,
      homePatterns,
    );
    const details: string[] = [`id: ${shortId}`];
    if (sub.model) {
      details.push(
        `model: ${sanitizeInlineLabel(sub.model, MAX_BUG_REPORT_MODEL_NAME_LENGTH, homePatterns)}`,
      );
    }
    if (sub.terminateReason) {
      details.push(`reason: ${sub.terminateReason}`);
    } else if (sub.parentToolStatus) {
      details.push(`status: ${sub.parentToolStatus}`);
    }
    details.push(`tools: ${sub.toolCalls.total}`);
    const failedCount = sub.toolCalls.failedTotal;
    if (failedCount > 0) {
      details.push(`failed: ${failedCount}`);
    }
    lines.push(`  * ${safeAgentName} (${details.join(', ')})`);
  }

  const remaining = artifact.totalSubagentsFound - shown.length;
  if (remaining > 0) {
    lines.push(`  * ... and ${remaining} more (see subagent report artifact)`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Writes the bounded subagent bug-report artifact to disk as formatted JSON
 * with owner-only permissions (`0o600`).
 */
export async function writeSubagentBugReportFile(
  artifact: BugReportSubagentArtifact,
  filePath: string,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(filePath, serializeSubagentBugReportArtifact(artifact), {
    encoding: 'utf-8',
    mode: 0o600,
  });
}
