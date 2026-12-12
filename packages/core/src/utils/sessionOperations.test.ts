/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import * as os from 'node:os';
import {
  deleteSessionArtifactsAsync,
  deleteSessionFileAndArtifacts,
  deleteStoredSession,
  deleteSubagentSessionDirAndArtifactsAsync,
  validateAndSanitizeSessionId,
} from './sessionOperations.js';
import type { Config } from '../config/config.js';

describe('sessionOperations', () => {
  let tempDir: string;
  let chatsDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    // Create a real temporary directory for each test
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-ops-test-'));
    chatsDir = path.join(tempDir, 'chats');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    // Clean up the temporary directory
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  describe('validateAndSanitizeSessionId', () => {
    it('should throw for empty or dangerous IDs', () => {
      expect(() => validateAndSanitizeSessionId('')).toThrow(
        'Invalid sessionId',
      );
      expect(() => validateAndSanitizeSessionId('.')).toThrow(
        'Invalid sessionId',
      );
      expect(() => validateAndSanitizeSessionId('..')).toThrow(
        'Invalid sessionId',
      );
    });

    it('should sanitize valid IDs', () => {
      expect(validateAndSanitizeSessionId('abc/def')).toBe('abc_def');
      expect(validateAndSanitizeSessionId('valid-id')).toBe('valid-id');
    });
  });

  describe('deleteSessionArtifactsAsync', () => {
    it('should delete logs and tool outputs', async () => {
      const sessionId = 'test-session';
      const logsDir = path.join(tempDir, 'logs');
      const toolOutputsDir = path.join(
        tempDir,
        'tool-outputs',
        `session-${sessionId}`,
      );
      const sessionDir = path.join(tempDir, sessionId);

      await fs.mkdir(logsDir, { recursive: true });
      await fs.mkdir(toolOutputsDir, { recursive: true });
      await fs.mkdir(sessionDir, { recursive: true });

      const logFile = path.join(logsDir, `session-${sessionId}.jsonl`);
      await fs.writeFile(logFile, '{}');

      // Verify files exist before call
      expect(await fs.stat(logFile)).toBeTruthy();
      expect(await fs.stat(toolOutputsDir)).toBeTruthy();
      expect(await fs.stat(sessionDir)).toBeTruthy();

      await deleteSessionArtifactsAsync(sessionId, tempDir);

      // Verify files are deleted
      await expect(fs.stat(logFile)).rejects.toThrow();
      await expect(fs.stat(toolOutputsDir)).rejects.toThrow();
      await expect(fs.stat(sessionDir)).rejects.toThrow();
    });

    it('should ignore ENOENT errors during deletion', async () => {
      // Don't create any files. Calling delete on non-existent files should not throw.
      await expect(
        deleteSessionArtifactsAsync('non-existent', tempDir),
      ).resolves.toBeUndefined();
    });
  });

  describe('deleteSubagentSessionDirAndArtifactsAsync', () => {
    it('should iterate subagent files and delete their artifacts', async () => {
      const parentSessionId = 'parent-123';
      const subDir = path.join(chatsDir, parentSessionId);
      await fs.mkdir(subDir, { recursive: true });

      await fs.writeFile(path.join(subDir, 'sub1.json'), '{}');
      await fs.writeFile(path.join(subDir, 'sub2.json'), '{}');

      const logsDir = path.join(tempDir, 'logs');
      await fs.mkdir(logsDir, { recursive: true });
      await fs.writeFile(path.join(logsDir, 'session-sub1.jsonl'), '{}');
      await fs.writeFile(path.join(logsDir, 'session-sub2.jsonl'), '{}');

      await deleteSubagentSessionDirAndArtifactsAsync(
        parentSessionId,
        chatsDir,
        tempDir,
      );

      // Verify subagent directory is deleted
      await expect(fs.stat(subDir)).rejects.toThrow();

      // Verify artifacts are deleted
      await expect(
        fs.stat(path.join(logsDir, 'session-sub1.jsonl')),
      ).rejects.toThrow();
      await expect(
        fs.stat(path.join(logsDir, 'session-sub2.jsonl')),
      ).rejects.toThrow();
    });

    it('should resolve for safe path even if input contains traversals (due to sanitization)', async () => {
      // Should sanitize '../unsafe' to '.._unsafe' and resolve (directory won't exist, so readdir returns [] naturally)
      await expect(
        deleteSubagentSessionDirAndArtifactsAsync(
          '../unsafe',
          chatsDir,
          tempDir,
        ),
      ).resolves.toBeUndefined();
    });

    it('should handle ENOENT for readdir gracefully', async () => {
      // Non-existent directory should not throw
      await expect(
        deleteSubagentSessionDirAndArtifactsAsync(
          'non-existent-parent',
          chatsDir,
          tempDir,
        ),
      ).resolves.toBeUndefined();
    });
  });

  describe('deleteSessionFileAndArtifacts & deleteStoredSession error propagation (#30583)', () => {
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'should propagate non-ENOENT error when unlinking the primary session file fails',
      async () => {
        await fs.mkdir(chatsDir, { recursive: true });
        const file = 'session-2026-12-01T00-00-12345678.json';
        const filePath = path.join(chatsDir, file);
        await fs.writeFile(
          filePath,
          JSON.stringify({ sessionId: '12345678-aaaa-bbbb-cccc-ddddeeeeffff' }),
        );

        await fs.chmod(chatsDir, 0o555);
        try {
          await expect(
            deleteSessionFileAndArtifacts(chatsDir, file, tempDir),
          ).rejects.toThrow(/EACCES|EPERM|permission denied/i);
        } finally {
          await fs.chmod(chatsDir, 0o755);
        }
      },
    );

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'should still clean subagent dir, keep primary file on artifact failure, and succeed on retry',
      async () => {
        await fs.mkdir(chatsDir, { recursive: true });
        const logsDir = path.join(tempDir, 'logs');
        await fs.mkdir(logsDir, { recursive: true });
        const sessionId = '12345678-aaaa-bbbb-cccc-ddddeeeeffff';
        const subagentDir = path.join(chatsDir, sessionId);
        await fs.mkdir(subagentDir, { recursive: true });
        await fs.writeFile(
          path.join(subagentDir, 'subagent-1.json'),
          JSON.stringify({ sessionId: 'sub-1' }),
        );
        const file = 'session-2026-12-01T00-00-12345678.json';
        const filePath = path.join(chatsDir, file);
        const logFile = path.join(logsDir, `session-${sessionId}.jsonl`);
        await fs.writeFile(filePath, JSON.stringify({ sessionId }));
        await fs.writeFile(logFile, '{}');

        const mockConfig = {
          storage: { getProjectTempDir: () => tempDir },
        } as unknown as Config;

        await fs.chmod(logsDir, 0o555);
        try {
          await expect(deleteStoredSession(mockConfig, file)).rejects.toThrow(
            /EACCES|EPERM|permission denied/i,
          );
          // Subagent cleanup still ran even though artifact deletion failed.
          await expect(fs.stat(subagentDir)).rejects.toThrow();
          // Primary session file is preserved so a retry can finish cleanup.
          await expect(fs.stat(filePath)).resolves.toBeDefined();
        } finally {
          await fs.chmod(logsDir, 0o755);
        }

        // Retrying after permissions recover completes the deletion cleanly.
        await expect(
          deleteStoredSession(mockConfig, file),
        ).resolves.toBeUndefined();
        await expect(fs.stat(logFile)).rejects.toThrow();
        await expect(fs.stat(filePath)).rejects.toThrow();
      },
    );

    it('should still ignore ENOENT when session file was concurrently removed', async () => {
      await fs.mkdir(chatsDir, { recursive: true });
      await expect(
        deleteSessionFileAndArtifacts(
          chatsDir,
          'session-2026-12-01T00-00-deadbeef.json',
          tempDir,
        ),
      ).resolves.toBeUndefined();
    });
  });
});
