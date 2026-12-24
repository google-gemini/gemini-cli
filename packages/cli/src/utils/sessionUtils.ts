/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  checkExhaustive,
  partListUnionToString,
  sanitizeFilenamePart,
  SESSION_FILE_PREFIX,
  CoreToolCallStatus,
  type Storage,
  type ConversationRecord,
  type MessageRecord,
  loadConversationRecord,
} from '@google/gemini-cli-core';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { stripUnsafeCharacters } from '../ui/utils/textUtils.js';
import { MessageType, type HistoryItemWithoutId } from '../ui/types.js';

/**
 * Constant for the resume "latest" identifier.
 * Used when --resume is passed without a value to select the most recent session.
 */
export const RESUME_LATEST = 'latest';

/**
 * Error codes for session-related errors.
 */
export type SessionErrorCode =
  | 'NO_SESSIONS_FOUND'
  | 'INVALID_SESSION_IDENTIFIER';

/**
 * Error thrown for session-related failures.
 * Uses a code field to differentiate between error types.
 */
export class SessionError extends Error {
  constructor(
    readonly code: SessionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SessionError';
  }

  /**
   * Creates an error for when no sessions exist for the current project.
   */
  static noSessionsFound(): SessionError {
    return new SessionError(
      'NO_SESSIONS_FOUND',
      'No previous sessions found for this project.',
    );
  }

  /**
   * Creates an error for when a session identifier is invalid.
   */
  static invalidSessionIdentifier(
    identifier: string,
    chatsDir?: string,
  ): SessionError {
    const dirInfo = chatsDir ? ` in ${chatsDir}` : '';
    return new SessionError(
      'INVALID_SESSION_IDENTIFIER',
      `Invalid session identifier "${identifier}".\n  Searched for sessions${dirInfo}.\n  Use --list-sessions to see available sessions, then use --resume {number}, --resume {uuid}, or --resume latest.`,
    );
  }
}

/**
 * Represents a text match found during search with surrounding context.
 */
export interface TextMatch {
  /** Text content before the match (with ellipsis if truncated) */
  before: string;
  /** The exact matched text */
  match: string;
  /** Text content after the match (with ellipsis if truncated) */
  after: string;
  /** Role of the message author where the match was found */
  role: 'user' | 'assistant';
}

/**
 * Session information for display and selection purposes.
 */
export interface SessionInfo {
  /** Unique session identifier (filename without .json) */
  id: string;
  /** Filename without extension */
  file: string;
  /** Full filename including .json extension */
  fileName: string;
  /** ISO timestamp when session started */
  startTime: string;
  /** Total number of messages in the session */
  messageCount: number;
  /** ISO timestamp when session was last updated */
  lastUpdated: string;
  /** Display name for the session (typically first user message) */
  displayName: string;
  /** Cleaned first user message content */
  firstUserMessage: string;
  /** Whether this is the currently active session */
  isCurrentSession: boolean;
  /** Display index in the list */
  index: number;
  /** AI-generated summary of the session (if available) */
  summary?: string;
  /** Full concatenated content (only loaded when needed for search) */
  fullContent?: string;
  /** Processed messages with normalized roles (only loaded when needed) */
  messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
  /** Search result snippets when filtering */
  matchSnippets?: TextMatch[];
  /** Total number of matches found in this session */
  matchCount?: number;
}

/**
 * Classification of a scanned session file.
 */
export type SessionFileStatus =
  | 'valid'
  | 'non_resumable'
  | 'subagent'
  | 'corrupted';

/**
 * Represents a session file, which may be valid or corrupted.
 */
export interface SessionFileEntry {
  /** Full filename including .json extension */
  fileName: string;
  /** Parsed session info if valid, null if corrupted or non-resumable/subagent */
  sessionInfo: SessionInfo | null;
  /** Classification of the session file */
  status?: SessionFileStatus;
  /** File modification timestamp in milliseconds */
  mtimeMs?: number;
  /** Parsed session ID when available */
  sessionId?: string;
  /** ISO timestamp of last activity when available */
  lastUpdated?: string;
  /** Whether this entry belongs to the current active session */
  isCurrentSession?: boolean;
}

/**
 * Result of resolving a session selection argument.
 */
export interface SessionSelectionResult {
  sessionPath: string;
  sessionData: ConversationRecord;
  displayInfo: string;
}

/**
 * Cleans and sanitizes message content for display by:
 * - Stripping unsafe terminal control sequences (ANSI, C0/C1, VT sequences)
 * - Collapsing multiple whitespace and newlines to single spaces
 * - Trimming leading/trailing whitespace
 * @param message - The raw message content to clean
 * @returns Sanitized message suitable for display
 */
export const cleanMessage = (message: string): string =>
  stripUnsafeCharacters(message).replace(/\s+/g, ' ').trim();

/**
 * Extracts the first meaningful user message from conversation messages.
 */
export const extractFirstUserMessage = (messages: MessageRecord[]): string => {
  const userMessage = messages
    // First try filtering out slash commands.
    .filter((msg) => {
      const content = partListUnionToString(msg.content);
      return (
        !content.startsWith('/') &&
        !content.startsWith('?') &&
        content.trim().length > 0
      );
    })
    .find((msg) => msg.type === 'user');

  let content: string;

  if (!userMessage) {
    // Fallback to first user message even if it's a slash command
    const firstMsg = messages.find((msg) => msg.type === 'user');
    if (!firstMsg) return 'Empty conversation';
    content = cleanMessage(partListUnionToString(firstMsg.content));
  } else {
    content = cleanMessage(partListUnionToString(userMessage.content));
  }

  return content;
};

/**
 * Formats a timestamp as relative time.
 * @param timestamp - The timestamp to format
 * @param style - 'long' (e.g. "2 hours ago") or 'short' (e.g. "2h")
 */
export const formatRelativeTime = (
  timestamp: string,
  style: 'long' | 'short' = 'long',
): string => {
  const now = new Date();
  const time = new Date(timestamp);
  const diffMs = now.getTime() - time.getTime();
  const diffSeconds = Math.floor(diffMs / 1000);
  const diffMinutes = Math.floor(diffSeconds / 60);
  const diffHours = Math.floor(diffMinutes / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (style === 'short') {
    if (diffSeconds < 1) return 'now';
    if (diffSeconds < 60) return `${diffSeconds}s`;
    if (diffMinutes < 60) return `${diffMinutes}m`;
    if (diffHours < 24) return `${diffHours}h`;
    if (diffDays < 30) return `${diffDays}d`;
    const diffMonths = Math.floor(diffDays / 30);
    return diffMonths < 12
      ? `${diffMonths}mo`
      : `${Math.floor(diffMonths / 12)}y`;
  } else {
    if (diffDays > 0) {
      return `${diffDays} day${diffDays === 1 ? '' : 's'} ago`;
    } else if (diffHours > 0) {
      return `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;
    } else if (diffMinutes > 0) {
      return `${diffMinutes} minute${diffMinutes === 1 ? '' : 's'} ago`;
    } else {
      return 'Just now';
    }
  }
};

export interface GetSessionOptions {
  /** Whether to load full message content (needed for search) */
  includeFullContent?: boolean;
  /** Whether to stat every session file to populate mtimeMs */
  includeStats?: boolean;
}

/**
 * Options for resolving sessions.
 */
export interface ResolveSessionOptions {
  /**
   * Whether to allow resolving sessions that have no resumable content yet
   * (e.g., newly established ACP sessions).
   */
  allowEmpty?: boolean;
}

/**
 * Loads all session files (including corrupted ones) from the chats directory.
 * @returns Array of session file entries, with sessionInfo null for corrupted files
 */
export const getAllSessionFiles = async (
  chatsDir: string,
  currentSessionId?: string,
  options: GetSessionOptions = {},
): Promise<SessionFileEntry[]> => {
  try {
    const files = await fs.readdir(chatsDir);
    const sessionFiles = files
      .filter(
        (f) =>
          f.startsWith(SESSION_FILE_PREFIX) &&
          (f.endsWith('.json') || f.endsWith('.jsonl')),
      )
      .sort(); // Sort by filename, which includes timestamp

    const safeCurrentShortId = currentSessionId
      ? sanitizeFilenamePart(currentSessionId).slice(0, 8)
      : '';
    const isFallbackCurrentSession = (file: string): boolean =>
      Boolean(
        safeCurrentShortId.length === 8 &&
          (file.endsWith(`-${safeCurrentShortId}.json`) ||
            file.endsWith(`-${safeCurrentShortId}.jsonl`)),
      );

    const sessionPromises = sessionFiles.map(
      async (file): Promise<SessionFileEntry> => {
        const filePath = path.join(chatsDir, file);
        const fileStat = options.includeStats
          ? await fs.stat(filePath).catch(() => undefined)
          : undefined;
        const mtimeMs = fileStat?.mtimeMs;
        try {
          const content = await loadConversationRecord(filePath, {
            metadataOnly: !options.includeFullContent,
          });
          if (!content || !content.sessionId) {
            // Missing file/content or required fields - treat as corrupted
            return {
              fileName: file,
              sessionInfo: null,
              status: 'corrupted',
              mtimeMs,
              isCurrentSession: isFallbackCurrentSession(file),
            };
          }

          const isCurrentSession = Boolean(
            currentSessionId && content.sessionId === currentSessionId,
          );

          // Skip subagent sessions - these are implementation details of a tool call
          // and shouldn't be surfaced for resumption in the main agent history.
          // Check before !hasResumableContent so empty subagent files keep status 'subagent'.
          if (content.kind === 'subagent') {
            return {
              fileName: file,
              sessionInfo: null,
              status: 'subagent',
              mtimeMs,
              sessionId: content.sessionId,
              lastUpdated: content.lastUpdated || content.startTime,
              isCurrentSession,
            };
          }

          // Skip sessions with no resumable conversation content, including
          // startup-only, system-only, command-only, and internal-context-only
          // sessions.
          if (!content.hasResumableContent) {
            return {
              fileName: file,
              sessionInfo: null,
              status: 'non_resumable',
              mtimeMs,
              sessionId: content.sessionId,
              lastUpdated: content.lastUpdated || content.startTime,
              isCurrentSession,
            };
          }

          const fileTimestamp =
            !content.startTime || !content.lastUpdated
              ? (
                  fileStat ??
                  (!options.includeStats
                    ? await fs.stat(filePath).catch(() => undefined)
                    : undefined)
                )?.mtime.toISOString()
              : undefined;
          const fallbackTimestamp = fileTimestamp ?? new Date().toISOString();
          const startTime =
            content.startTime || content.lastUpdated || fallbackTimestamp;
          const lastUpdated =
            content.lastUpdated || content.startTime || fallbackTimestamp;

          const firstUserMessage = content.firstUserMessage
            ? cleanMessage(content.firstUserMessage)
            : extractFirstUserMessage(content.messages);

          let fullContent: string | undefined;
          let messages:
            | Array<{ role: 'user' | 'assistant'; content: string }>
            | undefined;

          if (options.includeFullContent) {
            fullContent = content.messages
              .map((msg) => partListUnionToString(msg.content))
              .join(' ');
            messages = content.messages.map((msg) => ({
              role:
                msg.type === 'user'
                  ? ('user' as const)
                  : ('assistant' as const),
              content: partListUnionToString(msg.content),
            }));
          }

          const sessionInfo: SessionInfo = {
            id: content.sessionId,
            file: file.replace(/\.jsonl?$/, ''),
            fileName: file,
            startTime,
            lastUpdated,
            messageCount: content.messageCount ?? content.messages.length,
            displayName: content.summary
              ? stripUnsafeCharacters(content.summary)
              : firstUserMessage,
            firstUserMessage,
            isCurrentSession,
            index: 0, // Will be set after sorting valid sessions
            summary: content.summary,
            fullContent,
            messages,
          };

          return {
            fileName: file,
            sessionInfo,
            status: 'valid',
            mtimeMs,
            sessionId: content.sessionId,
            lastUpdated,
            isCurrentSession,
          };
        } catch {
          // File is corrupted (can't read or parse JSON)
          return {
            fileName: file,
            sessionInfo: null,
            status: 'corrupted',
            mtimeMs,
            isCurrentSession: isFallbackCurrentSession(file),
          };
        }
      },
    );

    return await Promise.all(sessionPromises);
  } catch (error) {
    // It's expected that the directory might not exist, which is not an error.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    // For other errors (e.g., permissions), re-throw to be handled by the caller.
    throw error;
  }
};

/**
 * Loads all valid session files from the chats directory and converts them to SessionInfo.
 * Corrupted files are automatically filtered out.
 */
export const getSessionFiles = async (
  chatsDir: string,
  currentSessionId?: string,
  options: GetSessionOptions = {},
): Promise<SessionInfo[]> => {
  const allFiles = await getAllSessionFiles(
    chatsDir,
    currentSessionId,
    options,
  );

  // Filter out corrupted files and extract SessionInfo
  const validSessions = allFiles
    .filter(
      (entry): entry is SessionFileEntry & { sessionInfo: SessionInfo } =>
        entry.sessionInfo !== null,
    )
    .map((entry) => entry.sessionInfo);

  // Deduplicate sessions by ID
  const uniqueSessionsMap = new Map<string, SessionInfo>();
  for (const session of validSessions) {
    // If duplicate exists, keep the one with the later lastUpdated timestamp
    if (
      !uniqueSessionsMap.has(session.id) ||
      new Date(session.lastUpdated).getTime() >
        new Date(uniqueSessionsMap.get(session.id)!.lastUpdated).getTime()
    ) {
      uniqueSessionsMap.set(session.id, session);
    }
  }
  const uniqueSessions = Array.from(uniqueSessionsMap.values());

  // Sort by startTime (oldest first) for stable session numbering
  uniqueSessions.sort(
    (a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime(),
  );

  // Set the correct 1-based indexes after sorting
  uniqueSessions.forEach((session, index) => {
    session.index = index + 1;
  });

  return uniqueSessions;
};

/**
 * Utility class for session discovery and selection.
 */
export class SessionSelector {
  constructor(private storage: Storage) {}

  /**
   * Checks if a session with the given ID already exists on disk.
   */
  async sessionExists(id: string): Promise<boolean> {
    const chatsDir = path.join(this.storage.getProjectTempDir(), 'chats');
    const files = await fs.readdir(chatsDir).catch(() => []);

    // The filename format is `session-<TIMESTAMP>-<ID_SLICE(0,8)>.jsonl`
    const shortId = id.slice(0, 8);
    const candidateFiles = files.filter(
      (f) =>
        f.startsWith(SESSION_FILE_PREFIX) &&
        (f.endsWith(`-${shortId}.json`) || f.endsWith(`-${shortId}.jsonl`)),
    );

    for (const fileName of candidateFiles) {
      try {
        const sessionPath = path.join(chatsDir, fileName);
        const sessionData = await loadConversationRecord(sessionPath);
        if (sessionData && sessionData.sessionId === id) {
          return true;
        }
      } catch {
        // Ignore unparseable files
      }
    }

    return false;
  }

  /**
   * Lists all available sessions for the current project.
   */
  async listSessions(): Promise<SessionInfo[]> {
    const chatsDir = path.join(this.storage.getProjectTempDir(), 'chats');
    return getSessionFiles(chatsDir);
  }

  /**
   * Finds a session by identifier (UUID or numeric index).
   *
   * @param identifier - Can be a full UUID or an index number (1-based)
   * @returns Promise resolving to the found SessionInfo
   * @throws Error if the session is not found or identifier is invalid
   */
  async findSession(identifier: string): Promise<SessionInfo> {
    const trimmedIdentifier = identifier.trim();
    const sessions = await this.listSessions();

    if (sessions.length === 0) {
      throw SessionError.noSessionsFound();
    }

    // Sort by startTime (oldest first, so newest sessions get highest numbers)
    const sortedSessions = sessions.sort(
      (a, b) =>
        new Date(a.startTime).getTime() - new Date(b.startTime).getTime(),
    );

    // Try to find by UUID first
    const sessionByUuid = sortedSessions.find(
      (session) => session.id === trimmedIdentifier,
    );
    if (sessionByUuid) {
      return sessionByUuid;
    }

    // Parse as index number (1-based) - only allow numeric indexes
    const index = parseInt(trimmedIdentifier, 10);
    if (
      !isNaN(index) &&
      index.toString() === trimmedIdentifier &&
      index > 0 &&
      index <= sortedSessions.length
    ) {
      return sortedSessions[index - 1];
    }

    const chatsDir = path.join(this.storage.getProjectTempDir(), 'chats');
    throw SessionError.invalidSessionIdentifier(trimmedIdentifier, chatsDir);
  }

  /**
   * Resolves a session directly by its full UUID, bypassing interactive terminal list
   * filtering (such as `hasResumableContent: false`).
   *
   * @param id - Full session UUID
   * @returns Promise resolving to session selection result
   * @throws SessionError if the session file does not exist or is invalid
   */
  async resolveSessionById(id: string): Promise<SessionSelectionResult> {
    const trimmedId = id.trim();
    const chatsDir = path.join(this.storage.getProjectTempDir(), 'chats');
    const files = await fs.readdir(chatsDir).catch(() => []);

    const shortId = trimmedId.slice(0, 8);
    const candidateFiles = files.filter(
      (f) =>
        f.startsWith(SESSION_FILE_PREFIX) &&
        (f.endsWith(`-${shortId}.json`) || f.endsWith(`-${shortId}.jsonl`)),
    );

    const matches: Array<{
      filePath: string;
      sessionData: ConversationRecord;
    }> = [];

    for (const fileName of candidateFiles) {
      try {
        const sessionPath = path.join(chatsDir, fileName);
        const sessionData = await loadConversationRecord(sessionPath);
        if (
          sessionData &&
          sessionData.sessionId === trimmedId &&
          sessionData.kind !== 'subagent'
        ) {
          matches.push({ filePath: sessionPath, sessionData });
        }
      } catch {
        // Ignore unparseable files
      }
    }

    if (matches.length === 0) {
      throw SessionError.invalidSessionIdentifier(trimmedId, chatsDir);
    }

    // If duplicate records exist, choose the most recently updated one
    matches.sort((a, b) => {
      const getTime = (dateStr: string | undefined) => {
        if (!dateStr) return 0;
        const t = new Date(dateStr).getTime();
        return isNaN(t) ? 0 : t;
      };
      const timeA = getTime(
        a.sessionData.lastUpdated?.trim() || a.sessionData.startTime,
      );
      const timeB = getTime(
        b.sessionData.lastUpdated?.trim() || b.sessionData.startTime,
      );
      return timeB - timeA;
    });

    const { filePath, sessionData } = matches[0];
    const messages = sessionData.messages ?? [];
    const firstUserMsg = extractFirstUserMessage(messages);
    const messageCount = messages.length;
    const timestamp =
      sessionData.lastUpdated?.trim() ||
      sessionData.startTime?.trim() ||
      new Date().toISOString();
    const displayInfo = `Session ${sessionData.sessionId}: ${firstUserMsg} (${messageCount} messages, ${formatRelativeTime(timestamp)})`;

    return {
      sessionPath: filePath,
      sessionData,
      displayInfo,
    };
  }

  /**
   * Resolves a resume argument to a specific session.
   *
   * @param resumeArg - Can be "latest", a full UUID, or an index number (1-based)
   * @param options - Optional resolution options (e.g. allowEmpty to bypass resumable content filtering for exact UUIDs)
   * @returns Promise resolving to session selection result
   */
  async resolveSession(
    resumeArg: string,
    options?: ResolveSessionOptions,
  ): Promise<SessionSelectionResult> {
    const trimmedResumeArg = resumeArg.trim();

    const isIndex = /^\d+$/.test(trimmedResumeArg);
    if (options?.allowEmpty && trimmedResumeArg !== RESUME_LATEST && !isIndex) {
      return this.resolveSessionById(trimmedResumeArg);
    }

    let selectedSession: SessionInfo;

    if (trimmedResumeArg === RESUME_LATEST) {
      const sessions = await this.listSessions();

      if (sessions.length === 0) {
        throw SessionError.noSessionsFound();
      }

      // Sort by lastUpdated (oldest first, so most recently active session is last).
      // Fall back to startTime if lastUpdated timestamps are identical.
      // Defensively fall back to 0 if getTime() returns NaN to prevent unstable sort behavior.
      sessions.sort((a, b) => {
        const timeA = new Date(a.lastUpdated).getTime() || 0;
        const timeB = new Date(b.lastUpdated).getTime() || 0;
        if (timeA !== timeB) {
          return timeA - timeB;
        }
        const startA = new Date(a.startTime).getTime() || 0;
        const startB = new Date(b.startTime).getTime() || 0;
        return startA - startB;
      });

      selectedSession = sessions[sessions.length - 1];
    } else {
      try {
        selectedSession = await this.findSession(trimmedResumeArg);
      } catch (error) {
        // SessionError already has detailed messages - just rethrow
        if (error instanceof SessionError) {
          throw error;
        }
        // Wrap unexpected errors with context
        throw new Error(
          `Failed to find session "${trimmedResumeArg}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return this.selectSession(selectedSession);
  }

  /**
   * Loads session data for a selected session.
   */
  private async selectSession(
    sessionInfo: SessionInfo,
  ): Promise<SessionSelectionResult> {
    const chatsDir = path.join(this.storage.getProjectTempDir(), 'chats');
    const sessionPath = path.join(chatsDir, sessionInfo.fileName);

    try {
      const sessionData = await loadConversationRecord(sessionPath);
      if (!sessionData) {
        throw new Error('Failed to load session data');
      }
      const normalizedSessionData = {
        ...sessionData,
        startTime: sessionData.startTime || sessionInfo.startTime,
        lastUpdated: sessionData.lastUpdated || sessionInfo.lastUpdated,
      };

      const displayInfo = `Session ${sessionInfo.index}: ${sessionInfo.firstUserMessage} (${sessionInfo.messageCount} messages, ${formatRelativeTime(sessionInfo.lastUpdated)})`;

      return {
        sessionPath,
        sessionData: normalizedSessionData,
        displayInfo,
      };
    } catch (error) {
      throw new Error(
        `Failed to load session ${sessionInfo.id}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }
}

/**
 * Converts session/conversation data into UI history format.
 */
export function convertSessionToHistoryFormats(
  messages: ConversationRecord['messages'],
): {
  uiHistory: HistoryItemWithoutId[];
} {
  const uiHistory: HistoryItemWithoutId[] = [];

  for (const msg of messages) {
    // Add thoughts if present
    if (msg.type === 'gemini' && msg.thoughts && msg.thoughts.length > 0) {
      for (const thought of msg.thoughts) {
        uiHistory.push({
          type: 'thinking',
          thought: {
            subject: thought.subject,
            description: thought.description,
          },
        });
      }
    }

    // Add the message only if it has content
    const displayContentString = msg.displayContent
      ? partListUnionToString(msg.displayContent)
      : undefined;
    const contentString = partListUnionToString(msg.content);
    const uiText = displayContentString || contentString;

    // Skip internal context messages in the UI history
    const trimmedText = uiText.trim();
    if (
      trimmedText.startsWith('<session_context>') ||
      trimmedText.startsWith('<hook_context>')
    ) {
      continue;
    }

    if (trimmedText) {
      let messageType: MessageType;
      switch (msg.type) {
        case 'user':
          messageType = MessageType.USER;
          break;
        case 'info':
          messageType = MessageType.INFO;
          break;
        case 'error':
          messageType = MessageType.ERROR;
          break;
        case 'warning':
          messageType = MessageType.WARNING;
          break;
        case 'gemini':
          messageType = MessageType.GEMINI;
          break;
        default:
          checkExhaustive(msg);
          messageType = MessageType.GEMINI;
          break;
      }

      uiHistory.push({
        type: messageType,
        text: uiText,
      });
    }

    // Add tool calls if present
    if (
      msg.type !== 'user' &&
      'toolCalls' in msg &&
      msg.toolCalls &&
      msg.toolCalls.length > 0
    ) {
      uiHistory.push({
        type: 'tool_group',
        tools: msg.toolCalls.map((tool) => ({
          callId: tool.id,
          name: tool.displayName || tool.name,
          args: tool.args,
          description: tool.description || '',
          renderOutputAsMarkdown: tool.renderOutputAsMarkdown ?? true,
          status:
            tool.status === 'success'
              ? CoreToolCallStatus.Success
              : CoreToolCallStatus.Error,
          resultDisplay: tool.resultDisplay,
          confirmationDetails: undefined,
        })),
      });
    }
  }

  return {
    uiHistory,
  };
}
