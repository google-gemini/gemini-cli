/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import type { PartListUnion, PartUnion } from '@google/genai';
import type { AnyToolInvocation, Config } from '@google/gemini-cli-core';
import {
  coreEvents,
  debugLogger,
  getErrorMessage,
  unescapePath,
  resolveToRealPath,
  fileExists,
  ReadManyFilesTool,
  REFERENCE_CONTENT_START,
  REFERENCE_CONTENT_END,
  CoreToolCallStatus,
  resolveAtCommandPath,
  stripLineNumberSuffix,
} from '@google/gemini-cli-core';
import { Buffer } from 'node:buffer';
import type {
  HistoryItemToolGroup,
  IndividualToolCallDisplay,
  SensitiveFileMatch,
} from '../types.js';
export type { SensitiveFileMatch };
import type { UseHistoryManagerReturn } from './useHistoryManager.js';

const REF_CONTENT_HEADER = `\n${REFERENCE_CONTENT_START}`;
const REF_CONTENT_FOOTER = `\n${REFERENCE_CONTENT_END}`;

/**
 * Escapes unescaped @ symbols so they are not interpreted as @path commands.
 */
export function escapeAtSymbols(text: string): string {
  return text.replace(/(?<!\\)@/g, '\\@');
}

/**
 * Unescapes \@ back to @ correctly, preserving \\@ sequences.
 */
export function unescapeLiteralAt(text: string): string {
  return text.replace(/\\@/g, (match, offset, full) => {
    let backslashCount = 0;
    for (let i = offset - 1; i >= 0 && full[i] === '\\'; i--) {
      backslashCount++;
    }
    return backslashCount % 2 === 0 ? '@' : '\\@';
  });
}

/**
 * Lookbehind + '@' prefix that prevents matching escaped '\@' sequences as well
 * as mid-word '@' symbols in shell prompts (`user@host`) and email addresses
 * (`alice@example.com`), while still matching '@' at start-of-string, after
 * whitespace, or after punctuation (e.g. `check:@file.py`, `(@file.py)`).
 */
export const AT_COMMAND_PREFIX_REGEX_SOURCE = '(?<![\\\\\\w])@';

/**
 * Regex source for the path/command part of an @ reference.
 * It uses strict ASCII whitespace delimiters to allow Unicode characters like NNBSP in filenames.
 *
 * Either:
 * 1. "(?:[^"\n\r]*)" - a double-quoted string (for paths with spaces, e.g. on Windows) without internal newlines.
 * 2. An unquoted path consisting of escaped characters or non-delimiter characters (excluding quotes).
 * 3. \.(?!$|[ \t\n\r]) matches a period ONLY if it is NOT followed by whitespace or end-of-string.
 *
 * Notably, a quoted string cannot be extended by unquoted characters, and unquoted paths cannot contain unescaped quotes.
 * This prevents catastrophic multi-line matches when code like `import { x } from "@scope/pkg";` is processed (#29434).
 */
export const AT_COMMAND_PATH_REGEX_SOURCE =
  '(?:(?:"[^"\\n\\r]*")|(?:\\\\.|[^ \\t\\n\\r,;!?()\\[\\]{}."\'`]|\\.(?!$|[ \\t\\n\\r]))+)';

const SENSITIVE_DIRECTORIES = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.azure',
  '.gcloud',
]);

const SENSITIVE_EXACT_FILENAMES = new Set([
  '.netrc',
  '_netrc',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  '.my.cnf',
  '.htpasswd',
  'credentials',
  'credentials.json',
  'application_default_credentials.json',
  'service-account.json',
]);

const SAFE_ENV_FILENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);

const SENSITIVE_FILE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.kdbx',
  '.pkcs12',
  '.ppk',
]);

const PRIVATE_SSH_KEY_NAME_REGEX = /^id_(rsa|ed25519|ecdsa|dsa)([._-].*)?$/;

function getSensitivePathReason(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/');
  const segments = normalized
    .split('/')
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  if (segments.length === 0) {
    return null;
  }

  const dirSegments = segments.slice(0, -1);
  for (let i = 0; i < dirSegments.length; i++) {
    const seg = dirSegments[i];
    if (SENSITIVE_DIRECTORIES.has(seg)) {
      return `in ${seg} directory`;
    }
    if (seg === '.config' && dirSegments[i + 1] === 'gcloud') {
      return 'in .config/gcloud directory';
    }
  }

  const basename = segments[segments.length - 1];
  if (dirSegments.includes('.docker') && basename === 'config.json') {
    return 'in .docker directory';
  }
  if (SENSITIVE_EXACT_FILENAMES.has(basename)) {
    return `sensitive filename (${basename})`;
  }
  if (
    basename === '.env' ||
    (basename.startsWith('.env.') && !SAFE_ENV_FILENAMES.has(basename))
  ) {
    return `sensitive filename (${basename})`;
  }
  if (PRIVATE_SSH_KEY_NAME_REGEX.test(basename) && !basename.endsWith('.pub')) {
    return `private key filename (${basename})`;
  }
  const ext = path.extname(basename);
  if (ext && SENSITIVE_FILE_EXTENSIONS.has(ext)) {
    return `sensitive file extension (${ext})`;
  }

  return null;
}

/**
 * Checks whether a file path or its POSIX permissions indicate a sensitive file
 * (such as SSH private keys, credential files, or owner-only 0600/0400 files).
 * Returns a human-readable reason string if sensitive, or null otherwise.
 */
export async function getSensitiveFileReason(
  canonicalPath: string,
  stats?: { isFile(): boolean; mode?: number },
  originalPath?: string,
): Promise<string | null> {
  const reasons: string[] = [];

  const pathReason =
    getSensitivePathReason(canonicalPath) ??
    (originalPath && originalPath !== canonicalPath
      ? getSensitivePathReason(originalPath)
      : null);
  if (pathReason) {
    reasons.push(pathReason);
  }

  if (process.platform !== 'win32') {
    let fileStats = stats;
    if (!fileStats || typeof fileStats.mode !== 'number') {
      try {
        fileStats = await fsPromises.stat(canonicalPath);
      } catch {
        fileStats = undefined;
      }
    }
    if (fileStats && fileStats.isFile() && typeof fileStats.mode === 'number') {
      const perms = fileStats.mode & 0o777;
      if ((perms & 0o077) === 0) {
        reasons.push(
          `restrictive permissions (${perms.toString(8).padStart(4, '0')})`,
        );
      }
    }
  }

  return reasons.length > 0 ? reasons.join(', ') : null;
}

interface HandleAtCommandParams {
  query: string;
  config: Config;
  addItem: UseHistoryManagerReturn['addItem'];
  onDebugMessage: (message: string) => void;
  messageId: number;
  signal: AbortSignal;
  escapePastedAtSymbols?: boolean;
  approvedSensitiveFiles?: ReadonlySet<string>;
}

interface HandleAtCommandResult {
  processedQuery: PartListUnion | null;
  error?: string;
}

interface AtCommandPart {
  type: 'text' | 'atPath';
  content: string;
}

/**
 * Parses a query string to find all '@<path>' commands and text segments.
 * Handles \ escaped spaces within paths.
 */
function parseAllAtCommands(
  query: string,
  escapePastedAtSymbols = false,
): AtCommandPart[] {
  const parts: AtCommandPart[] = [];
  let lastIndex = 0;

  // Create a new RegExp instance for each call to avoid shared state/lastIndex issues.
  const atCommandRegex = new RegExp(
    `${AT_COMMAND_PREFIX_REGEX_SOURCE}${AT_COMMAND_PATH_REGEX_SOURCE}`,
    'g',
  );

  let match: RegExpExecArray | null;

  while ((match = atCommandRegex.exec(query)) !== null) {
    const matchIndex = match.index;
    const fullMatch = match[0];

    // Add text before @
    if (matchIndex > lastIndex) {
      parts.push({
        type: 'text',
        content: escapePastedAtSymbols
          ? unescapeLiteralAt(query.substring(lastIndex, matchIndex))
          : query.substring(lastIndex, matchIndex),
      });
    }

    // We strip the @ before unescaping so that unescapePath can handle quoted paths correctly on Windows.
    const atPath = '@' + unescapePath(fullMatch.substring(1));
    parts.push({ type: 'atPath', content: atPath });

    lastIndex = matchIndex + fullMatch.length;
  }

  // Add remaining text
  if (lastIndex < query.length) {
    parts.push({
      type: 'text',
      content: escapePastedAtSymbols
        ? unescapeLiteralAt(query.substring(lastIndex))
        : query.substring(lastIndex),
    });
  }

  // Filter out empty text parts that might result from consecutive @paths or leading/trailing spaces
  return parts.filter(
    (part) => !(part.type === 'text' && part.content.trim() === ''),
  );
}

function categorizeAtCommands(
  commandParts: AtCommandPart[],
  config: Config,
): {
  agentParts: AtCommandPart[];
  resourceParts: AtCommandPart[];
  fileParts: AtCommandPart[];
} {
  const agentParts: AtCommandPart[] = [];
  const resourceParts: AtCommandPart[] = [];
  const fileParts: AtCommandPart[] = [];

  const agentRegistry = config.getAgentRegistry?.();
  const resourceRegistry = config.getResourceRegistry();

  for (const part of commandParts) {
    if (part.type !== 'atPath' || part.content === '@') {
      continue;
    }

    const name = part.content.substring(1);

    if (agentRegistry?.getDefinition(name)) {
      agentParts.push(part);
    } else if (resourceRegistry.findResourceByUri(name)) {
      resourceParts.push(part);
    } else {
      fileParts.push(part);
    }
  }

  return { agentParts, resourceParts, fileParts };
}

/**
 * Checks if the query contains any file paths that require read permission.
 * Returns an array of such paths.
 */
export async function checkPermissions(
  query: string,
  config: Config,
): Promise<string[]> {
  const commandParts = parseAllAtCommands(query);
  const { fileParts } = categorizeAtCommands(commandParts, config);
  const permissionsRequired: string[] = [];

  for (const part of fileParts) {
    const pathName = part.content.substring(1);
    if (!pathName) continue;

    let resolvedPathName: string;
    try {
      resolvedPathName = resolveToRealPath(
        path.resolve(config.getTargetDir(), pathName),
      );
    } catch {
      const strippedPath = stripLineNumberSuffix(pathName);
      if (!strippedPath) {
        continue;
      }
      try {
        resolvedPathName = resolveToRealPath(
          path.resolve(config.getTargetDir(), strippedPath),
        );
      } catch {
        // skip if resolveToRealPath errors out
        continue;
      }
    }

    if (config.validatePathAccess(resolvedPathName, 'read')) {
      if (await fileExists(resolvedPathName)) {
        permissionsRequired.push(resolvedPathName);
      }
    }
  }
  return permissionsRequired;
}

/**
 * Checks if the query directly references any existing regular files that appear
 * sensitive (e.g., owner-only 0600/0400 permissions or files in `.ssh`, `.aws`,
 * `.gnupg`, `.pem`/`.key` files) and require explicit user confirmation before
 * uploading their contents to the model.
 */
export async function checkSensitiveFiles(
  query: string,
  config: Config,
): Promise<SensitiveFileMatch[]> {
  const commandParts = parseAllAtCommands(query);
  const { fileParts } = categorizeAtCommands(commandParts, config);
  const fileDiscovery = config.getFileService?.();
  const respectFileIgnore = config.getFileFilteringOptions?.();
  const workspaceDirs = config.getWorkspaceContext?.().getDirectories() ?? [
    config.getTargetDir(),
  ];

  const seenPaths = new Set<string>();
  const sensitiveMatches: SensitiveFileMatch[] = [];

  for (const part of fileParts) {
    const pathName = part.content.substring(1);
    if (!pathName) continue;

    const basePathName = stripLineNumberSuffix(pathName) ?? pathName;

    if (fileDiscovery && respectFileIgnore) {
      const gitIgnored =
        respectFileIgnore.respectGitIgnore &&
        (fileDiscovery.shouldIgnoreFile(pathName, {
          respectGitIgnore: true,
          respectGeminiIgnore: false,
        }) ||
          (basePathName !== pathName &&
            fileDiscovery.shouldIgnoreFile(basePathName, {
              respectGitIgnore: true,
              respectGeminiIgnore: false,
            })));
      const geminiIgnored =
        respectFileIgnore.respectGeminiIgnore &&
        (fileDiscovery.shouldIgnoreFile(pathName, {
          respectGitIgnore: false,
          respectGeminiIgnore: true,
        }) ||
          (basePathName !== pathName &&
            fileDiscovery.shouldIgnoreFile(basePathName, {
              respectGitIgnore: false,
              respectGeminiIgnore: true,
            })));
      if (gitIgnored || geminiIgnored) {
        continue;
      }
    }

    const candidates = path.isAbsolute(pathName)
      ? [pathName, ...(basePathName !== pathName ? [basePathName] : [])]
      : [
          ...workspaceDirs.map((dir) => path.resolve(dir, pathName)),
          ...(basePathName !== pathName
            ? workspaceDirs.map((dir) => path.resolve(dir, basePathName))
            : []),
        ];

    for (const candidatePath of candidates) {
      let stats: fs.Stats;
      try {
        stats = await fsPromises.stat(candidatePath);
      } catch {
        continue;
      }
      if (!stats.isFile()) {
        continue;
      }
      let canonicalPath: string;
      try {
        canonicalPath = resolveToRealPath(candidatePath);
      } catch {
        canonicalPath = candidatePath;
      }
      if (seenPaths.has(canonicalPath)) {
        break;
      }
      const reason = await getSensitiveFileReason(
        canonicalPath,
        stats,
        candidatePath,
      );
      if (reason) {
        seenPaths.add(canonicalPath);
        sensitiveMatches.push({ path: canonicalPath, reason });
      }
      break;
    }
  }

  return sensitiveMatches;
}

interface ResolvedFile {
  part: AtCommandPart;
  pathSpec: string;
  displayLabel: string;
  absolutePath?: string;
  isDirectory?: boolean;
}

interface SkippedSensitiveFile {
  path: string;
  canonicalPath: string;
  reason: string;
}

interface IgnoredFile {
  path: string;
  reason: 'git' | 'gemini' | 'both';
}

/**
 * Resolves file paths from @ commands, handling globs, recursion, and ignores.
 */
async function resolveFilePaths(
  fileParts: AtCommandPart[],
  config: Config,
  onDebugMessage: (message: string) => void,
  signal: AbortSignal,
  approvedSensitiveFiles?: ReadonlySet<string>,
): Promise<{
  resolvedFiles: ResolvedFile[];
  ignoredFiles: IgnoredFile[];
  skippedSensitiveFiles: SkippedSensitiveFile[];
}> {
  const fileDiscovery = config.getFileService();
  const respectFileIgnore = config.getFileFilteringOptions();
  const toolRegistry = config.getToolRegistry();
  const globTool = toolRegistry.getTool('glob');

  const resolvedFiles: ResolvedFile[] = [];
  const ignoredFiles: IgnoredFile[] = [];
  const skippedSensitiveFiles: SkippedSensitiveFile[] = [];

  for (const part of fileParts) {
    const originalAtPath = part.content;
    const pathName = originalAtPath.substring(1);

    if (!pathName) {
      continue;
    }

    const basePathName = stripLineNumberSuffix(pathName) ?? pathName;
    const gitIgnored =
      respectFileIgnore.respectGitIgnore &&
      (fileDiscovery.shouldIgnoreFile(pathName, {
        respectGitIgnore: true,
        respectGeminiIgnore: false,
      }) ||
        (basePathName !== pathName &&
          fileDiscovery.shouldIgnoreFile(basePathName, {
            respectGitIgnore: true,
            respectGeminiIgnore: false,
          })));
    const geminiIgnored =
      respectFileIgnore.respectGeminiIgnore &&
      (fileDiscovery.shouldIgnoreFile(pathName, {
        respectGitIgnore: false,
        respectGeminiIgnore: true,
      }) ||
        (basePathName !== pathName &&
          fileDiscovery.shouldIgnoreFile(basePathName, {
            respectGitIgnore: false,
            respectGeminiIgnore: true,
          })));

    if (gitIgnored || geminiIgnored) {
      const reason =
        gitIgnored && geminiIgnored ? 'both' : gitIgnored ? 'git' : 'gemini';
      ignoredFiles.push({ path: pathName, reason });
      const reasonText =
        reason === 'both'
          ? 'ignored by both git and gemini'
          : reason === 'git'
            ? 'git-ignored'
            : 'gemini-ignored';
      onDebugMessage(`Path ${pathName} is ${reasonText} and will be skipped.`);
      continue;
    }

    const result = await resolveAtCommandPath(pathName, config, onDebugMessage);

    if (result.status === 'resolved') {
      const { absolutePath, relativePath, stats } = result.resolved;
      const isDirectory = stats.isDirectory();
      if (!isDirectory) {
        let canonicalPath: string;
        try {
          canonicalPath = resolveToRealPath(absolutePath);
        } catch {
          canonicalPath = absolutePath;
        }
        const sensitiveReason = await getSensitiveFileReason(
          canonicalPath,
          stats,
          absolutePath,
        );
        if (
          sensitiveReason &&
          !approvedSensitiveFiles?.has(canonicalPath) &&
          !approvedSensitiveFiles?.has(absolutePath)
        ) {
          skippedSensitiveFiles.push({
            path: pathName,
            canonicalPath,
            reason: sensitiveReason,
          });
          continue;
        }
      }
      const normalizedRelativePath = relativePath || '.';
      resolvedFiles.push({
        part,
        pathSpec: normalizedRelativePath,
        displayLabel: path.isAbsolute(pathName)
          ? normalizedRelativePath
          : pathName,
        absolutePath,
        isDirectory,
      });
      onDebugMessage(
        `Path ${pathName} resolved to ${isDirectory ? 'directory' : 'file'}: ${absolutePath}, using relative path: ${normalizedRelativePath}`,
      );
    } else if (
      result.status === 'not_found' ||
      result.status === 'unauthorized'
    ) {
      // If direct resolution fails, we attempt glob search if enabled.
      // We also allow glob fallback for "unauthorized" results from resolveAtCommandPath,
      // as they might represent a relative path that matched an unauthorized file in one directory
      // but might have a valid match (via glob) in another.
      const MAX_GLOB_SEARCH_PATH_LENGTH = 255;
      const isPathSuitableForGlob =
        pathName.length > 0 &&
        pathName.length <= MAX_GLOB_SEARCH_PATH_LENGTH &&
        !path.isAbsolute(pathName) &&
        !pathName.includes('..') &&
        !/[\r\n\t\0{}*?[\]]/.test(pathName);

      if (
        config.getEnableRecursiveFileSearch() &&
        globTool &&
        isPathSuitableForGlob
      ) {
        onDebugMessage(
          `Path ${pathName} not found directly, attempting glob search.`,
        );

        let matchedViaGlob = false;
        for (const dir of config.getWorkspaceContext().getDirectories()) {
          try {
            const globResult = await globTool.buildAndExecute(
              {
                pattern: `**/*${basePathName}*`,
                path: dir,
              },
              signal,
            );
            if (
              globResult.llmContent &&
              typeof globResult.llmContent === 'string' &&
              !globResult.llmContent.startsWith('No files found') &&
              !globResult.llmContent.startsWith('Error:')
            ) {
              const candidateLines = globResult.llmContent
                .split('\n')
                .slice(1)
                .map((line) => line.trim())
                .filter(Boolean);
              if (candidateLines.length > 0) {
                for (const rawMatch of candidateLines) {
                  let candidateAbsolute: string;
                  try {
                    candidateAbsolute = resolveToRealPath(rawMatch);
                  } catch {
                    candidateAbsolute = rawMatch;
                  }
                  const sensitiveReason = await getSensitiveFileReason(
                    candidateAbsolute,
                    undefined,
                    rawMatch,
                  );
                  if (sensitiveReason) {
                    onDebugMessage(
                      `Glob search skipped sensitive file ${candidateAbsolute} (${sensitiveReason}) for ${pathName}.`,
                    );
                    continue;
                  }
                  const pathSpec = path.relative(dir, candidateAbsolute);
                  resolvedFiles.push({
                    part,
                    pathSpec,
                    displayLabel: path.isAbsolute(pathName)
                      ? pathSpec
                      : pathName,
                    absolutePath: candidateAbsolute,
                  });
                  onDebugMessage(
                    `Glob search for ${pathName} found ${candidateAbsolute}, using relative path: ${pathSpec}`,
                  );
                  matchedViaGlob = true;
                  break;
                }
                if (matchedViaGlob) {
                  break;
                }
              } else {
                onDebugMessage(
                  `Glob search for '**/*${basePathName}*' did not return a usable path. Path ${pathName} will be skipped.`,
                );
              }
            } else {
              onDebugMessage(
                `Glob search for '**/*${basePathName}*' found no files or an error. Path ${pathName} will be skipped.`,
              );
            }
          } catch (globError) {
            debugLogger.warn(
              `Error during glob search for ${pathName}: ${getErrorMessage(globError)}`,
            );
          }
        }
      } else {
        if (!config.getEnableRecursiveFileSearch() || !globTool) {
          onDebugMessage(
            `Glob tool not found. Path ${pathName} will be skipped.`,
          );
        }
      }
    }
  }

  return { resolvedFiles, ignoredFiles, skippedSensitiveFiles };
}

/**
 * Rebuilds the user query, replacing @ commands with their resolved path specs or agent/resource names.
 */
function constructInitialQuery(
  commandParts: AtCommandPart[],
  resolvedFiles: ResolvedFile[],
): string {
  const replacementMap = new Map<AtCommandPart, string>();
  for (const rf of resolvedFiles) {
    replacementMap.set(rf.part, rf.pathSpec);
  }

  let result = '';
  for (let i = 0; i < commandParts.length; i++) {
    const part = commandParts[i];
    let content = part.content;

    if (part.type === 'atPath') {
      const resolved = replacementMap.get(part);
      content = resolved ? `@${resolved}` : part.content;

      if (i > 0 && result.length > 0 && !result.endsWith(' ')) {
        result += ' ';
      }
    }

    result += content;
  }
  return result.trim();
}

/**
 * Reads content from MCP resources.
 */
async function readMcpResources(
  resourceParts: AtCommandPart[],
  config: Config,
  signal: AbortSignal,
): Promise<{
  parts: PartUnion[];
  displays: IndividualToolCallDisplay[];
  error?: string;
}> {
  const resourceRegistry = config.getResourceRegistry();
  const mcpClientManager = config.getMcpClientManager();
  const parts: PartUnion[] = [];
  const displays: IndividualToolCallDisplay[] = [];

  const resourcePromises = resourceParts.map(async (part) => {
    const uri = part.content.substring(1);
    const resource = resourceRegistry.findResourceByUri(uri);
    if (!resource) {
      // Should not happen as it was categorized as a resource
      return { success: false, parts: [], uri };
    }

    const client = mcpClientManager?.getClient(resource.serverName);
    try {
      if (!client) {
        throw new Error(
          `MCP client for server '${resource.serverName}' is not available or not connected.`,
        );
      }
      const response = await client.readResource(resource.uri, { signal });
      const resourceParts = convertResourceContentsToParts(response);
      return {
        success: true,
        parts: resourceParts,
        uri: resource.uri,
        display: {
          callId: `mcp-resource-${resource.serverName}-${resource.uri}`,
          name: `resources/read (${resource.serverName})`,
          description: resource.uri,
          status: CoreToolCallStatus.Success,
          isClientInitiated: true,
          resultDisplay: `Successfully read resource ${resource.uri}`,
          confirmationDetails: undefined,
        } as IndividualToolCallDisplay,
      };
    } catch (error) {
      return {
        success: false,
        parts: [],
        uri: resource.uri,
        display: {
          callId: `mcp-resource-${resource.serverName}-${resource.uri}`,
          name: `resources/read (${resource.serverName})`,
          description: resource.uri,
          status: CoreToolCallStatus.Error,
          isClientInitiated: true,
          resultDisplay: `Error reading resource ${resource.uri}: ${getErrorMessage(error)}`,
          confirmationDetails: undefined,
        } as IndividualToolCallDisplay,
      };
    }
  });

  const resourceResults = await Promise.all(resourcePromises);
  let hasError = false;

  for (const result of resourceResults) {
    if (result.display) {
      displays.push(result.display);
    }
    if (result.success) {
      parts.push({ text: `\nContent from @${result.uri}:\n` });
      parts.push(...result.parts);
    } else {
      hasError = true;
    }
  }

  if (hasError) {
    const firstError = displays.find(
      (d) => d.status === CoreToolCallStatus.Error,
    );
    return {
      parts: [],
      displays,
      error: `Exiting due to an error processing the @ command: ${firstError?.resultDisplay}`,
    };
  }

  return { parts, displays };
}

/**
 * Reads content from local files using the ReadManyFilesTool.
 */
async function readLocalFiles(
  resolvedFiles: ResolvedFile[],
  config: Config,
  signal: AbortSignal,
  userMessageTimestamp: number,
): Promise<{
  parts: PartUnion[];
  display?: IndividualToolCallDisplay;
  error?: string;
}> {
  const filesToRead = resolvedFiles.filter((rf) => !(rf.isDirectory ?? false));
  if (filesToRead.length === 0) {
    return { parts: [] };
  }

  const readManyFilesTool = new ReadManyFilesTool(
    config,
    config.getMessageBus(),
  );

  const pathSpecsToRead = filesToRead.map(
    (rf) => rf.absolutePath ?? rf.pathSpec,
  );
  const fileLabelsForDisplay = filesToRead.map((rf) => rf.displayLabel);
  const respectFileIgnore = config.getFileFilteringOptions();

  const toolArgs = {
    include: pathSpecsToRead,
    file_filtering_options: {
      respect_git_ignore: respectFileIgnore.respectGitIgnore,
      respect_gemini_ignore: respectFileIgnore.respectGeminiIgnore,
    },
  };

  let invocation: AnyToolInvocation | undefined = undefined;
  try {
    invocation = readManyFilesTool.build(toolArgs);
    const result = await invocation.execute({ abortSignal: signal });
    const display: IndividualToolCallDisplay = {
      callId: `client-read-${userMessageTimestamp}`,
      name: readManyFilesTool.displayName,
      description: invocation.getDescription(),
      status: CoreToolCallStatus.Success,
      isClientInitiated: true,
      resultDisplay:
        result.returnDisplay ||
        `Successfully read: ${fileLabelsForDisplay.join(', ')}`,
      confirmationDetails: undefined,
    };

    const parts: PartUnion[] = [];
    if (Array.isArray(result.llmContent)) {
      const fileContentRegex = /^--- (.*?) ---\n\n([\s\S]*?)\n\n$/;
      for (const part of result.llmContent) {
        if (typeof part === 'string') {
          const match = fileContentRegex.exec(part);
          if (match) {
            const filePathSpecInContent = match[1];
            const fileActualContent = match[2];

            // Find the display label for this path
            const resolvedFile = filesToRead.find(
              (rf) =>
                rf.absolutePath === filePathSpecInContent ||
                rf.pathSpec === filePathSpecInContent,
            );

            let displayPath = resolvedFile?.displayLabel;

            if (!displayPath) {
              // Fallback: if no mapping found, try to convert absolute path to relative
              for (const dir of config.getWorkspaceContext().getDirectories()) {
                if (filePathSpecInContent.startsWith(dir)) {
                  displayPath = path.relative(dir, filePathSpecInContent);
                  break;
                }
              }
            }

            displayPath = displayPath || filePathSpecInContent;

            parts.push({
              text: `\nContent from @${displayPath}:\n`,
            });
            if (fileActualContent !== '') {
              parts.push({ text: fileActualContent });
            }
          } else {
            parts.push({ text: part });
          }
        } else {
          parts.push(part);
        }
      }
    }

    return { parts, display };
  } catch (error: unknown) {
    const errorDisplay: IndividualToolCallDisplay = {
      callId: `client-read-${userMessageTimestamp}`,
      name: readManyFilesTool.displayName,
      description:
        invocation?.getDescription() ??
        'Error attempting to execute tool to read files',
      status: CoreToolCallStatus.Error,
      isClientInitiated: true,
      resultDisplay: `Error reading files (${fileLabelsForDisplay.join(', ')}): ${getErrorMessage(error)}`,
      confirmationDetails: undefined,
    };
    return {
      parts: [],
      display: errorDisplay,
      error: `Exiting due to an error processing the @ command: ${errorDisplay.resultDisplay}`,
    };
  }
}

/**
 * Reports ignored files to the debug log and debug message callback.
 */
function reportIgnoredFiles(
  ignoredFiles: IgnoredFile[],
  onDebugMessage: (message: string) => void,
): void {
  const totalIgnored = ignoredFiles.length;
  if (totalIgnored === 0) {
    return;
  }

  const ignoredByReason: Record<string, string[]> = {
    git: [],
    gemini: [],
    both: [],
  };

  for (const file of ignoredFiles) {
    ignoredByReason[file.reason].push(file.path);
  }

  const messages = [];
  if (ignoredByReason['git'].length) {
    messages.push(`Git-ignored: ${ignoredByReason['git'].join(', ')}`);
  }
  if (ignoredByReason['gemini'].length) {
    messages.push(`Gemini-ignored: ${ignoredByReason['gemini'].join(', ')}`);
  }
  if (ignoredByReason['both'].length) {
    messages.push(`Ignored by both: ${ignoredByReason['both'].join(', ')}`);
  }

  const message = `Ignored ${totalIgnored} files:\n${messages.join('\n')}`;
  debugLogger.log(message);
  onDebugMessage(message);
}

/**
 * Surfaces a visible warning (in interactive UI history and on stderr in
 * non-interactive mode) when direct @ references to sensitive files are skipped
 * without explicit approval.
 */
function reportSkippedSensitiveFiles(
  skippedFiles: SkippedSensitiveFile[],
  onDebugMessage: (message: string) => void,
): void {
  if (skippedFiles.length === 0) {
    return;
  }

  const details = skippedFiles
    .map((file) => {
      const label =
        file.path === file.canonicalPath
          ? file.canonicalPath
          : `${file.path} (${file.canonicalPath})`;
      return `- ${label}: ${file.reason}`;
    })
    .join('\n');
  const message =
    `Skipped ${skippedFiles.length} sensitive @-referenced file${skippedFiles.length === 1 ? '' : 's'} without reading (explicit confirmation required):\n${details}\n` +
    'Re-run interactively to approve access (files with owner-only permissions such as 0600, including on umask 077 systems, also require interactive confirmation).';
  debugLogger.warn(message);
  onDebugMessage(message);
  coreEvents.emitFeedback('warning', message);
}

/**
 * Processes user input containing one or more '@<path>' commands.
 * - Workspace file paths are read via the 'read_many_files' tool.
 * - Workspace directory paths are resolved to relative paths in the query without eagerly reading their contents.
 * - MCP resource URIs are read via each server's `resources/read`.
 * The user query is updated with inline content blocks so the LLM receives the
 * referenced context directly.
 *
 * @returns An object indicating whether the main hook should proceed with an
 *          LLM call and the processed query parts (including file/resource content).
 */
export async function handleAtCommand({
  query,
  config,
  addItem,
  onDebugMessage,
  messageId: userMessageTimestamp,
  signal,
  escapePastedAtSymbols = false,
  approvedSensitiveFiles,
}: HandleAtCommandParams): Promise<HandleAtCommandResult> {
  const commandParts = parseAllAtCommands(query, escapePastedAtSymbols);

  const { agentParts, resourceParts, fileParts } = categorizeAtCommands(
    commandParts,
    config,
  );

  const { resolvedFiles, ignoredFiles, skippedSensitiveFiles } =
    await resolveFilePaths(
      fileParts,
      config,
      onDebugMessage,
      signal,
      approvedSensitiveFiles,
    );

  reportIgnoredFiles(ignoredFiles, onDebugMessage);
  reportSkippedSensitiveFiles(skippedSensitiveFiles, onDebugMessage);

  if (
    resolvedFiles.length === 0 &&
    resourceParts.length === 0 &&
    agentParts.length === 0
  ) {
    onDebugMessage(
      'No valid file paths, resources, or agents found in @ commands.',
    );
    return {
      processedQuery: [
        {
          text: escapePastedAtSymbols ? unescapeLiteralAt(query) : query,
        },
      ],
    };
  }

  const initialQueryText = constructInitialQuery(commandParts, resolvedFiles);

  const processedQueryParts: PartListUnion = [{ text: initialQueryText }];

  if (agentParts.length > 0) {
    const agentNames = agentParts.map((p) => p.content.substring(1));
    const toolsList = agentNames.map((agent) => `'${agent}'`).join(', ');
    const agentNudge = `\n<system_note>\nThe user has explicitly selected the following agent(s): ${agentNames.join(
      ', ',
    )}. Please use the following tool(s) to delegate the task: ${toolsList}.\n</system_note>\n`;
    processedQueryParts.push({ text: agentNudge });
  }

  const [mcpResult, fileResult] = await Promise.all([
    readMcpResources(resourceParts, config, signal),
    readLocalFiles(resolvedFiles, config, signal, userMessageTimestamp),
  ]);

  const hasContent = mcpResult.parts.length > 0 || fileResult.parts.length > 0;
  if (hasContent) {
    processedQueryParts.push({ text: REF_CONTENT_HEADER });
    processedQueryParts.push(...mcpResult.parts);
    processedQueryParts.push(...fileResult.parts);

    // Only add footer if we didn't read local files (because ReadManyFilesTool adds it)
    // AND we read MCP resources (so we need to close the block).
    if (fileResult.parts.length === 0 && mcpResult.parts.length > 0) {
      processedQueryParts.push({ text: REF_CONTENT_FOOTER });
    }
  }

  const allDisplays = [
    ...mcpResult.displays,
    ...(fileResult.display ? [fileResult.display] : []),
  ];

  if (allDisplays.length > 0) {
    addItem(
      {
        type: 'tool_group',
        tools: allDisplays,
      } as HistoryItemToolGroup,
      userMessageTimestamp,
    );
  }

  if (mcpResult.error) {
    debugLogger.error(mcpResult.error);
    return { processedQuery: null, error: mcpResult.error };
  }
  if (fileResult.error) {
    debugLogger.error(fileResult.error);
    return { processedQuery: null, error: fileResult.error };
  }

  return { processedQuery: processedQueryParts };
}

function convertResourceContentsToParts(response: {
  contents?: Array<{
    text?: string;
    blob?: string;
    mimeType?: string;
    resource?: {
      text?: string;
      blob?: string;
      mimeType?: string;
    };
  }>;
}): PartUnion[] {
  return (response.contents ?? []).flatMap((content) => {
    const candidate = content.resource ?? content;
    if (candidate.text) {
      return [{ text: candidate.text }];
    }
    if (candidate.blob) {
      const sizeBytes = Buffer.from(candidate.blob, 'base64').length;
      const mimeType = candidate.mimeType ?? 'application/octet-stream';
      return [
        {
          text: `[Binary resource content ${mimeType}, ${sizeBytes} bytes]`,
        },
      ];
    }
    return [];
  });
}
