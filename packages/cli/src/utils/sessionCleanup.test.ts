/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import { existsSync, unlinkSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  type Config,
  debugLogger,
  TOOL_OUTPUTS_DIR,
  Storage,
} from '@google/gemini-cli-core';
import type { Settings } from '../config/settings.js';
import {
  cleanupExpiredSessions,
  cleanupToolOutputFiles,
  identifySessionsToDelete,
} from './sessionCleanup.js';
import type { SessionFileEntry } from './sessionUtils.js';

vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    debugLogger: {
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
    },
  };
});

describe('Session Cleanup (Refactored)', () => {
  let testTempDir: string;
  let chatsDir: string;
  let logsDir: string;
  let toolOutputsDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    testTempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gemini-cli-cleanup-test-'),
    );
    chatsDir = path.join(testTempDir, 'chats');
    logsDir = path.join(testTempDir, 'logs');
    toolOutputsDir = path.join(testTempDir, TOOL_OUTPUTS_DIR);

    await fs.mkdir(chatsDir, { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });
    await fs.mkdir(toolOutputsDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (testTempDir && existsSync(testTempDir)) {
      await fs.rm(testTempDir, { recursive: true, force: true });
    }
  });

  function createMockConfig(overrides: Partial<Config> = {}): Config {
    return {
      storage: {
        getProjectTempDir: () => testTempDir,
      },
      getSessionId: () => 'current123',
      getDebugMode: () => false,
      getExperimentalGemma: () => false,
      initialize: async () => {},
      ...overrides,
    } as unknown as Config;
  }

  async function writeSessionFile(session: {
    id: string;
    fileName: string;
    lastUpdated: string;
  }) {
    const filePath = path.join(chatsDir, session.fileName);
    await fs.writeFile(
      filePath,
      JSON.stringify({
        sessionId: session.id,
        lastUpdated: session.lastUpdated,
        startTime: session.lastUpdated,
        messages: [{ type: 'user', content: 'hello' }],
      }),
    );
    const mtime = new Date(session.lastUpdated);
    if (Number.isFinite(mtime.getTime())) {
      await fs.utimes(filePath, mtime, mtime);
    }
  }

  async function writeArtifacts(sessionId: string) {
    // Log file
    await fs.writeFile(
      path.join(logsDir, `session-${sessionId}.jsonl`),
      'log content',
    );
    // Tool output directory
    const sessionOutputDir = path.join(toolOutputsDir, `session-${sessionId}`);
    await fs.mkdir(sessionOutputDir, { recursive: true });
    await fs.writeFile(
      path.join(sessionOutputDir, 'output.txt'),
      'tool output',
    );
    // Session directory
    await fs.mkdir(path.join(testTempDir, sessionId), { recursive: true });
    // Subagent chats directory
    await fs.mkdir(path.join(chatsDir, sessionId), { recursive: true });
  }

  async function seedSessions() {
    const now = new Date();
    const twoWeeksAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
    const oneMonthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const sessions = [
      {
        id: 'current123',
        fileName: 'session-20250101-current1.json',
        lastUpdated: now.toISOString(),
      },
      {
        id: 'old789abc',
        fileName: 'session-20250110-old789ab.json',
        lastUpdated: twoWeeksAgo.toISOString(),
      },
      {
        id: 'ancient12',
        fileName: 'session-20241225-ancient1.json',
        lastUpdated: oneMonthAgo.toISOString(),
      },
    ];

    for (const session of sessions) {
      await writeSessionFile(session);
      await writeArtifacts(session.id);
    }
    return sessions;
  }

  describe('Configuration boundaries & early exits', () => {
    it('should return early when cleanup is disabled', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: false } },
      };
      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(true);
      expect(result.scanned).toBe(0);
      expect(result.deleted).toBe(0);
      expect(result.skipped).toBe(0);
      expect(result.failed).toBe(0);
    });

    it('should return early when sessionRetention is not configured', async () => {
      const config = createMockConfig();
      const settings: Settings = { general: {} };
      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(true);
      expect(result.scanned).toBe(0);
      expect(result.deleted).toBe(0);
      expect(result.skipped).toBe(0);
      expect(result.failed).toBe(0);
    });

    it('should require either maxAge or maxCount', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true } },
      };
      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(true);
      expect(debugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Either maxAge or maxCount must be specified'),
      );
    });

    it.each([0, -1, -5])(
      'should validate maxCount range (rejecting %i)',
      async (invalidCount) => {
        const config = createMockConfig();
        const settings: Settings = {
          general: {
            sessionRetention: { enabled: true, maxCount: invalidCount },
          },
        };
        const result = await cleanupExpiredSessions(config, settings);
        expect(result.disabled).toBe(true);
        expect(debugLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining('maxCount must be at least 1'),
        );
      },
    );

    it('should reject if both maxAge and maxCount are invalid', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: { enabled: true, maxAge: 'invalid', maxCount: 0 },
        },
      };
      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(true);
      expect(debugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Invalid retention period format'),
      );
    });

    it('should reject if maxAge is invalid even when maxCount is valid', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: { enabled: true, maxAge: 'invalid', maxCount: 5 },
        },
      };
      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(true);
      expect(debugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Invalid retention period format'),
      );
    });
  });

  describe('Logging and Debug Mode', () => {
    it('should log debug information when enabled', async () => {
      await seedSessions();
      const config = createMockConfig({
        getDebugMode: vi.fn().mockReturnValue(true),
      });
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxCount: 1 } },
      };

      const debugSpy = vi
        .spyOn(debugLogger, 'debug')
        .mockImplementation(() => {});
      await cleanupExpiredSessions(config, settings);

      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining('Session cleanup: deleted'),
      );
      debugSpy.mockRestore();
    });
  });

  describe('Basic retention rules', () => {
    it('should delete sessions older than maxAge', async () => {
      const sessions = await seedSessions();
      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: '10d',
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.scanned).toBe(3);
      expect(result.deleted).toBe(2);
      expect(result.skipped).toBe(1);
      expect(result.failed).toBe(0);
      expect(existsSync(path.join(chatsDir, sessions[0].fileName))).toBe(true);
      expect(existsSync(path.join(chatsDir, sessions[1].fileName))).toBe(false);
      expect(existsSync(path.join(chatsDir, sessions[2].fileName))).toBe(false);

      // Verify artifacts for an old session are gone
      expect(
        existsSync(path.join(logsDir, `session-${sessions[1].id}.jsonl`)),
      ).toBe(false);
      expect(
        existsSync(path.join(toolOutputsDir, `session-${sessions[1].id}`)),
      ).toBe(false);
      expect(existsSync(path.join(testTempDir, sessions[1].id))).toBe(false); // Session directory should be deleted
      expect(existsSync(path.join(chatsDir, sessions[1].id))).toBe(false); // Subagent chats directory should be deleted
    });

    it('should delete legacy pretty-printed session files and their artifacts', async () => {
      const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      const sessionId = 'legacy-uuid';
      const shortId = 'legacy12';
      const fileName = `session-20250110-${shortId}.json`;
      const filePath = path.join(chatsDir, fileName);

      // Write pretty-printed JSON
      await fs.writeFile(
        filePath,
        JSON.stringify(
          {
            sessionId,
            lastUpdated: twoWeeksAgo.toISOString(),
            startTime: twoWeeksAgo.toISOString(),
            messages: [{ type: 'user', content: 'hello legacy' }],
          },
          null,
          2,
        ),
      );
      await fs.utimes(filePath, twoWeeksAgo, twoWeeksAgo);

      await writeArtifacts(sessionId);

      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '10d' } },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(1);
      expect(existsSync(filePath)).toBe(false);
      // Artifacts should be gone because we extracted sessionId from legacy JSON
      expect(
        existsSync(path.join(toolOutputsDir, `session-${sessionId}`)),
      ).toBe(false);
    });

    it('should delete expired JSONL session files and their artifacts', async () => {
      const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      const sessionId = 'jsonl-uuid';
      const shortId = 'jsonl123';
      const fileName = `session-20250110-${shortId}.jsonl`;
      const filePath = path.join(chatsDir, fileName);

      // Write JSONL
      const metadata = {
        sessionId,
        projectHash: 'test-hash',
        lastUpdated: twoWeeksAgo.toISOString(),
        startTime: twoWeeksAgo.toISOString(),
        kind: 'main',
      };
      const message = { id: '1', type: 'user', content: 'hello jsonl' };
      await fs.writeFile(
        filePath,
        JSON.stringify(metadata) + '\n' + JSON.stringify(message) + '\n',
      );
      await fs.utimes(filePath, twoWeeksAgo, twoWeeksAgo);

      await writeArtifacts(sessionId);

      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '10d' } },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(1);
      expect(existsSync(filePath)).toBe(false);
      // Artifacts should be gone because we extracted sessionId from JSONL first line
      expect(
        existsSync(path.join(toolOutputsDir, `session-${sessionId}`)),
      ).toBe(false);
    });

    it('should delete corrupted session files even if sessionId cannot be extracted', async () => {
      const shortId = 'corrupt1';
      const fileName = `session-20250110-${shortId}.json`;
      const filePath = path.join(chatsDir, fileName);

      await fs.writeFile(filePath, 'completely invalid json');
      const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      await fs.utimes(filePath, twoWeeksAgo, twoWeeksAgo);

      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '10d' } },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(1);
      expect(existsSync(filePath)).toBe(false);
    });

    it('should NOT delete sessions within the cutoff date', async () => {
      const sessions = await seedSessions(); // [current, 14d, 30d]
      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '60d' } },
      };

      // 60d cutoff should keep everything that was seeded
      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(0);
      expect(result.skipped).toBe(3);
      for (const session of sessions) {
        expect(existsSync(path.join(chatsDir, session.fileName))).toBe(true);
      }
    });

    it('should handle count-based retention (keeping N most recent)', async () => {
      const sessions = await seedSessions(); // [current, 14d, 30d]

      // Seed two additional granular files to prove sorting works
      const now = new Date();
      const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
      const fiveDaysAgo = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);

      await writeSessionFile({
        id: 'recent3',
        fileName: 'session-20250117-recent3.json',
        lastUpdated: threeDaysAgo.toISOString(),
      });
      await writeArtifacts('recent3');
      await writeSessionFile({
        id: 'recent5',
        fileName: 'session-20250115-recent5.json',
        lastUpdated: fiveDaysAgo.toISOString(),
      });
      await writeArtifacts('recent5');

      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxCount: 3, // Keep current + 2 most recent (which should be 3d and 5d)
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.scanned).toBe(5);
      expect(result.deleted).toBe(2); // Should only delete the 14d and 30d old sessions
      expect(result.skipped).toBe(3);
      expect(result.failed).toBe(0);

      // Verify specifically WHICH files survived
      expect(existsSync(path.join(chatsDir, sessions[0].fileName))).toBe(true); // current
      expect(
        existsSync(path.join(chatsDir, 'session-20250117-recent3.json')),
      ).toBe(true); // 3d
      expect(
        existsSync(path.join(chatsDir, 'session-20250115-recent5.json')),
      ).toBe(true); // 5d

      // Verify the older ones were deleted
      expect(existsSync(path.join(chatsDir, sessions[1].fileName))).toBe(false); // 14d
      expect(existsSync(path.join(chatsDir, sessions[2].fileName))).toBe(false); // 30d
    });

    it('should delete subagent files sharing the same shortId', async () => {
      const now = new Date();
      const twoWeeksAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

      // Parent session (expired)
      await writeSessionFile({
        id: 'parent-uuid',
        fileName: 'session-20250110-abc12345.json',
        lastUpdated: twoWeeksAgo.toISOString(),
      });
      await writeArtifacts('parent-uuid');

      // Subagent session (different UUID, same shortId)
      await writeSessionFile({
        id: 'sub-uuid',
        fileName: 'session-20250110-subagent-abc12345.json',
        lastUpdated: twoWeeksAgo.toISOString(),
      });
      await writeArtifacts('sub-uuid');

      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '10d' } },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(2); // Both files should be deleted
      expect(
        existsSync(path.join(chatsDir, 'session-20250110-abc12345.json')),
      ).toBe(false);
      expect(
        existsSync(
          path.join(chatsDir, 'session-20250110-subagent-abc12345.json'),
        ),
      ).toBe(false);

      // Artifacts for both should be gone
      expect(existsSync(path.join(logsDir, 'session-parent-uuid.jsonl'))).toBe(
        false,
      );
      expect(existsSync(path.join(logsDir, 'session-sub-uuid.jsonl'))).toBe(
        false,
      );
    });

    it('should delete corrupted session files', async () => {
      // Write a corrupted file (invalid JSON)
      const corruptPath = path.join(chatsDir, 'session-corrupt.json');
      await fs.writeFile(corruptPath, 'invalid json');
      const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      await fs.utimes(corruptPath, twoWeeksAgo, twoWeeksAgo);

      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '10d' } },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(1);
      expect(existsSync(corruptPath)).toBe(false);
    });

    it('should safely delete 8-character sessions containing invalid JSON', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '1d' } },
      };

      const badJsonPath = path.join(chatsDir, 'session-20241225-badjson1.json');
      await fs.writeFile(badJsonPath, 'This is raw text, not JSON');
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      await fs.utimes(badJsonPath, twoDaysAgo, twoDaysAgo);

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(1);
      expect(result.failed).toBe(0);
      expect(existsSync(badJsonPath)).toBe(false);
    });

    it('should safely delete legacy non-8-character sessions', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '1d' } },
      };

      const legacyPath = path.join(chatsDir, 'session-20241225-legacy.json');
      // Create valid JSON so the parser succeeds, but shortId derivation fails
      await fs.writeFile(
        legacyPath,
        JSON.stringify({
          sessionId: 'legacy-session-id',
          lastUpdated: '2024-12-25T00:00:00.000Z',
          messages: [],
        }),
      );
      const legacyDate = new Date('2024-12-25T00:00:00.000Z');
      await fs.utimes(legacyPath, legacyDate, legacyDate);

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(1);
      expect(result.failed).toBe(0);
      expect(existsSync(legacyPath)).toBe(false);
    });

    it('should silently ignore ENOENT if file is already deleted before unlink', async () => {
      await seedSessions(); // Seeds older 2024 and 2025 sessions
      const targetFile = path.join(chatsDir, 'session-20241225-ancient1.json');
      let getSessionIdCalls = 0;

      const config = createMockConfig({
        getSessionId: () => {
          getSessionIdCalls++;
          // First call is for `getAllSessionFiles`.
          // Subsequent calls are right before `fs.unlink`!
          if (getSessionIdCalls > 1) {
            try {
              unlinkSync(targetFile);
            } catch {
              /* ignore */
            }
          }
          return 'mock-session-id';
        },
      });
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '1d' } },
      };

      const result = await cleanupExpiredSessions(config, settings);

      // `failed` should not increment because ENOENT is silently swallowed
      expect(result.failed).toBe(0);
    });

    it('should respect minRetention configuration', async () => {
      await seedSessions();
      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: '12h', // Less than 1 day minRetention
            minRetention: '1d',
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      // Should return early and not delete anything
      expect(result.disabled).toBe(true);
      expect(result.deleted).toBe(0);
    });

    it('should handle combined maxAge and maxCount (most restrictive wins)', async () => {
      const sessions = await seedSessions(); // [current, 14d, 30d]

      // Seed 3d and 5d to mirror the granular sorting test
      const now = new Date();
      const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
      const fiveDaysAgo = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);

      await writeSessionFile({
        id: 'recent3',
        fileName: 'session-20250117-recent3.json',
        lastUpdated: threeDaysAgo.toISOString(),
      });
      await writeArtifacts('recent3');
      await writeSessionFile({
        id: 'recent5',
        fileName: 'session-20250115-recent5.json',
        lastUpdated: fiveDaysAgo.toISOString(),
      });
      await writeArtifacts('recent5');

      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            // 20d deletes 30d.
            // maxCount: 2 keeps current and 3d.
            // Restrictive wins: 30d deleted by maxAge. 14d, 5d deleted by maxCount.
            maxAge: '20d',
            maxCount: 2,
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.scanned).toBe(5);
      expect(result.deleted).toBe(3); // deletes 5d, 14d, 30d
      expect(result.skipped).toBe(2); // keeps current, 3d
      expect(result.failed).toBe(0);

      // Assert kept
      expect(existsSync(path.join(chatsDir, sessions[0].fileName))).toBe(true); // current
      expect(
        existsSync(path.join(chatsDir, 'session-20250117-recent3.json')),
      ).toBe(true); // 3d

      // Assert deleted
      expect(
        existsSync(path.join(chatsDir, 'session-20250115-recent5.json')),
      ).toBe(false); // 5d
      expect(existsSync(path.join(chatsDir, sessions[1].fileName))).toBe(false); // 14d
      expect(existsSync(path.join(chatsDir, sessions[2].fileName))).toBe(false); // 30d
    });

    it('should handle empty sessions directory', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '30d' } },
      };
      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(false);
      expect(result.scanned).toBe(0);
      expect(result.deleted).toBe(0);
      expect(result.skipped).toBe(0);
      expect(result.failed).toBe(0);
    });
  });

  describe('Error handling & resilience', () => {
    it.skipIf(process.platform === 'win32')(
      'should handle file system errors gracefully (e.g., EACCES)',
      async () => {
        const sessions = await seedSessions();
        const config = createMockConfig();
        const settings: Settings = {
          general: { sessionRetention: { enabled: true, maxAge: '1d' } },
        };

        // Make one of the files read-only and its parent directory read-only to simulate EACCES during unlink
        const targetFile = path.join(chatsDir, sessions[1].fileName);
        await fs.chmod(targetFile, 0o444);
        // Wait we want unlink to fail, so we make the directory read-only temporarily
        await fs.chmod(chatsDir, 0o555);

        try {
          const result = await cleanupExpiredSessions(config, settings);

          // It shouldn't crash
          expect(result.disabled).toBe(false);
          // It should have tried and failed to delete the old session
          expect(result.failed).toBeGreaterThan(0);
        } finally {
          // Restore permissions so cleanup can proceed in afterEach
          await fs.chmod(chatsDir, 0o777);
          await fs.chmod(targetFile, 0o666);
        }
      },
    );

    it.skipIf(process.platform === 'win32')(
      'should handle global read errors gracefully',
      async () => {
        const config = createMockConfig();
        const settings: Settings = {
          general: { sessionRetention: { enabled: true, maxAge: '1d' } },
        };

        // Make the chats directory unreadable
        await fs.chmod(chatsDir, 0o000);

        try {
          const result = await cleanupExpiredSessions(config, settings);

          // It shouldn't crash, but it should fail
          expect(result.disabled).toBe(false);
          expect(result.failed).toBe(1);
          expect(debugLogger.warn).toHaveBeenCalledWith(
            expect.stringContaining('Session cleanup failed'),
          );
        } finally {
          await fs.chmod(chatsDir, 0o777);
        }
      },
    );

    it('should NOT delete tempDir if safeSessionId is empty', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '1d' } },
      };

      const sessions = await seedSessions();
      const targetFile = path.join(chatsDir, sessions[1].fileName);

      // Write a session ID that sanitizeFilenamePart will turn into an empty string ""
      await fs.writeFile(targetFile, JSON.stringify({ sessionId: '../../..' }));
      const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      await fs.utimes(targetFile, twoWeeksAgo, twoWeeksAgo);

      const tempDir = config.storage.getProjectTempDir();
      expect(existsSync(tempDir)).toBe(true);

      await cleanupExpiredSessions(config, settings);

      // It must NOT delete the tempDir root
      expect(existsSync(tempDir)).toBe(true);
    });

    it('should handle unexpected errors without throwing (e.g. string errors)', async () => {
      await seedSessions();
      const config = createMockConfig({
        getSessionId: () => {
          const stringError = 'String error' as unknown as Error;
          throw stringError; // Throw a non-Error string without triggering no-restricted-syntax
        },
      });
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxCount: 1 } },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.disabled).toBe(false);
      expect(result.failed).toBeGreaterThan(0);
    });

    it('should never run on the current session', async () => {
      await seedSessions();
      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxCount: 1, // Keep only 1 session (which will be the current one)
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(2);
      expect(result.skipped).toBe(1); // The current session
      const currentSessionFile = (await fs.readdir(chatsDir)).find((f) =>
        f.includes('current1'),
      );
      expect(currentSessionFile).toBeDefined();
    });
  });

  describe('Format parsing & validation', () => {
    // Valid formats
    it.each([
      ['1h'],
      ['24h'],
      ['168h'],
      ['1d'],
      ['7d'],
      ['30d'],
      ['365d'],
      ['1w'],
      ['2w'],
      ['4w'],
      ['52w'],
      ['1m'],
      ['3m'],
      ['12m'],
      ['9999d'],
    ])('should accept valid maxAge format %s', async (input) => {
      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: input,
            minRetention: '1h',
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(false);
      expect(result.failed).toBe(0);
    });

    it('should accept maxAge equal to minRetention', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: { enabled: true, maxAge: '1d', minRetention: '1d' },
        },
      };
      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(false);
    });

    it('should accept maxCount = 1000 (maximum valid)', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxCount: 1000 } },
      };
      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(false);
    });

    it('should reject maxAge less than default minRetention (1d)', async () => {
      await seedSessions();
      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: '12h',
            // Note: No minRetention provided here, should default to 1d
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.disabled).toBe(true);
      expect(debugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('maxAge cannot be less than minRetention'),
      );
    });

    it('should reject maxAge less than custom minRetention', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: '2d',
            minRetention: '3d', // maxAge < minRetention
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(true);
      expect(debugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('maxAge cannot be less than minRetention (3d)'),
      );
    });

    it('should reject zero value with a specific error message', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '0d' } },
      };

      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(true);
      expect(debugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Value must be greater than 0'),
      );
    });

    // Invalid formats
    it.each([
      ['30'],
      ['30x'],
      ['d'],
      ['1.5d'],
      ['-5d'],
      ['1 d'],
      ['1dd'],
      ['abc'],
      ['30s'],
      ['30y'],
    ])('should reject invalid maxAge format %s', async (input) => {
      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: input } },
      };

      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(true);
      expect(debugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Invalid retention period format: ${input}`),
      );
    });

    it('should reject empty string for maxAge', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '' } },
      };

      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(true);
      expect(debugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Either maxAge or maxCount must be specified'),
      );
    });

    it('should validate minRetention format', async () => {
      const config = createMockConfig();
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: '5d',
            minRetention: 'invalid-format',
          },
        },
      };

      // Should fall back to default minRetention and proceed
      const result = await cleanupExpiredSessions(config, settings);
      expect(result.disabled).toBe(false);
    });
  });

  describe('Tool Output Cleanup', () => {
    let toolOutputDir: string;

    beforeEach(async () => {
      toolOutputDir = path.join(testTempDir, TOOL_OUTPUTS_DIR);
      await fs.mkdir(toolOutputDir, { recursive: true });
    });

    async function seedToolOutputs() {
      const now = new Date();
      const oldTime = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000); // 10 days ago

      const file1 = path.join(toolOutputDir, 'output1.json');
      await fs.writeFile(file1, '{}');

      const file2 = path.join(toolOutputDir, 'output2.json');
      await fs.writeFile(file2, '{}');

      // Manually backdate file1
      await fs.utimes(file1, oldTime, oldTime);

      // Create an old session subdirectory
      const oldSubdir = path.join(toolOutputDir, 'session-old');
      await fs.mkdir(oldSubdir);
      await fs.utimes(oldSubdir, oldTime, oldTime);

      return { file1, file2, oldSubdir };
    }

    it('should return early if cleanup is disabled', async () => {
      const settings: Settings = {
        general: { sessionRetention: { enabled: false } },
      };
      const result = await cleanupToolOutputFiles(settings, false, testTempDir);

      expect(result.disabled).toBe(true);
      expect(result.scanned).toBe(0);
      expect(result.deleted).toBe(0);
    });

    it('should gracefully handle missing tool-outputs directory', async () => {
      await fs.rm(toolOutputDir, { recursive: true, force: true });
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '1d' } },
      };

      const result = await cleanupToolOutputFiles(settings, false, testTempDir);

      expect(result.disabled).toBe(false);
      expect(result.scanned).toBe(0);
    });

    it('should delete flat files and subdirectories based on maxAge', async () => {
      const { file1, file2, oldSubdir } = await seedToolOutputs();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '5d' } },
      };

      const result = await cleanupToolOutputFiles(settings, false, testTempDir);

      // file1 and oldSubdir should be deleted.
      expect(result.deleted).toBe(2);
      expect(existsSync(file1)).toBe(false);
      expect(existsSync(oldSubdir)).toBe(false);
      expect(existsSync(file2)).toBe(true);
    });

    it('should delete oldest-first flat files based on maxCount when maxAge does not hit', async () => {
      const { file1, file2 } = await seedToolOutputs();
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxCount: 1 } },
      };

      const result = await cleanupToolOutputFiles(settings, false, testTempDir);

      // Excess is 1. Oldest is file1. So file1 is deleted.
      expect(result.deleted).toBe(1);
      expect(existsSync(file1)).toBe(false);
      expect(existsSync(file2)).toBe(true);
    });

    it('should skip tool-output subdirectories with unsafe names', async () => {
      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '1d' } },
      };

      // Create a directory with a name that is semantically unsafe for sanitization rules
      const unsafeSubdir = path.join(toolOutputDir, 'session-unsafe@name');
      await fs.mkdir(unsafeSubdir);

      // Backdate it so it WOULD be deleted if it were safely named
      const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      await fs.utimes(unsafeSubdir, oldTime, oldTime);

      const result = await cleanupToolOutputFiles(settings, false, testTempDir);

      // Must be scanned but actively skipped from deletion due to sanitization mismatch
      expect(result.deleted).toBe(0);
      expect(existsSync(unsafeSubdir)).toBe(true);
    });

    it('should initialize Storage when projectTempDir is not explicitly provided', async () => {
      const getProjectTempDirSpy = vi
        .spyOn(Storage.prototype, 'getProjectTempDir')
        .mockReturnValue(testTempDir);
      const initializeSpy = vi
        .spyOn(Storage.prototype, 'initialize')
        .mockResolvedValue(undefined);

      const settings: Settings = {
        general: { sessionRetention: { enabled: true, maxAge: '1d' } },
      };
      const { oldSubdir } = await seedToolOutputs();

      // Call explicitly without third parameter
      const result = await cleanupToolOutputFiles(settings, false);

      expect(initializeSpy).toHaveBeenCalled();
      expect(result.deleted).toBeGreaterThan(0);
      expect(existsSync(oldSubdir)).toBe(false);

      getProjectTempDirSpy.mockRestore();
      initializeSpy.mockRestore();
    });
  });

  describe('Concurrent active session protection (#30869)', () => {
    async function writeJsonlSession(options: {
      fileName: string;
      sessionId: string;
      lastUpdated: string;
      kind?: 'main' | 'subagent';
      messages?: Array<{
        id: string;
        type: 'user' | 'gemini' | 'info';
        content: string;
      }>;
      mtime?: Date;
    }): Promise<string> {
      const filePath = path.join(chatsDir, options.fileName);
      const metadata = {
        sessionId: options.sessionId,
        projectHash: 'test-hash',
        startTime: options.lastUpdated,
        lastUpdated: options.lastUpdated,
        kind: options.kind ?? 'main',
      };
      const lines = [JSON.stringify(metadata)];
      for (const msg of options.messages ?? []) {
        lines.push(
          JSON.stringify({
            ...msg,
            timestamp: options.lastUpdated,
          }),
        );
      }
      await fs.writeFile(filePath, lines.join('\n') + '\n');
      if (options.mtime) {
        await fs.utimes(filePath, options.mtime, options.mtime);
      }
      return filePath;
    }

    it('protects fresh non_resumable sessions (startup-only / internal-context-only) within minRetention', async () => {
      const now = new Date();
      const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);

      // Fresh startup-only session (no messages yet)
      const freshStartupFile = await writeJsonlSession({
        fileName: 'session-20261218-fresh111.jsonl',
        sessionId: 'fresh111-concurrent',
        lastUpdated: now.toISOString(),
        messages: [],
      });

      // Fresh internal-context-only session whose JSON timestamp is stale, but mtime is fresh
      const freshContextFile = await writeJsonlSession({
        fileName: 'session-20261218-fresh222.jsonl',
        sessionId: 'fresh222-concurrent',
        lastUpdated: twoDaysAgo.toISOString(),
        messages: [
          {
            id: 'm1',
            type: 'user',
            content: '<session_context>env</session_context>',
          },
        ],
        mtime: now,
      });

      // Expired non_resumable session (both lastUpdated and mtime are old)
      const oldStartupFile = await writeJsonlSession({
        fileName: 'session-20261201-old00001.jsonl',
        sessionId: 'old00001-abandoned',
        lastUpdated: twoDaysAgo.toISOString(),
        messages: [],
        mtime: twoDaysAgo,
      });

      const config = createMockConfig({
        getSessionId: () => 'current-active-session',
      });
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: '1d',
            maxCount: 1,
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(1);
      expect(result.failed).toBe(0);
      expect(existsSync(freshStartupFile)).toBe(true);
      expect(existsSync(freshContextFile)).toBe(true);
      expect(existsSync(oldStartupFile)).toBe(false);
    });

    it('protects fresh corrupted files within minRetention and deletes old corrupted files unless matching currentSessionId', async () => {
      const now = new Date();
      const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);

      const freshCorruptPath = path.join(
        chatsDir,
        'session-20261218-freshcor.jsonl',
      );
      await fs.writeFile(freshCorruptPath, '{"partial":');

      const oldCorruptPath = path.join(
        chatsDir,
        'session-20261201-oldcorru.jsonl',
      );
      await fs.writeFile(oldCorruptPath, 'broken json');
      await fs.utimes(oldCorruptPath, twoDaysAgo, twoDaysAgo);

      // Corrupted file matching currentSessionId prefix (length >= 8) must still be skipped
      const currentCorruptPath = path.join(
        chatsDir,
        'session-20261201-curr1234.jsonl',
      );
      await fs.writeFile(currentCorruptPath, 'corrupt current');
      await fs.utimes(currentCorruptPath, twoDaysAgo, twoDaysAgo);

      const config = createMockConfig({
        getSessionId: () => 'curr1234-5678-90ab',
      });
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: '1d',
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(1);
      expect(existsSync(freshCorruptPath)).toBe(true);
      expect(existsSync(currentCorruptPath)).toBe(true);
      expect(existsSync(oldCorruptPath)).toBe(false);
    });

    it('protects concurrent valid sessions within minRetention even under maxCount: 1', async () => {
      const now = new Date();
      const tenMinutesAgo = new Date(now.getTime() - 10 * 60 * 1000);
      const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);

      const currentFile = await writeJsonlSession({
        fileName: 'session-20261218-curr0001.jsonl',
        sessionId: 'curr0001-uuid',
        lastUpdated: now.toISOString(),
        messages: [{ id: '1', type: 'user', content: 'current' }],
        mtime: now,
      });

      const concurrentFile = await writeJsonlSession({
        fileName: 'session-20261218-conc0002.jsonl',
        sessionId: 'conc0002-uuid',
        lastUpdated: tenMinutesAgo.toISOString(),
        messages: [{ id: '1', type: 'user', content: 'other terminal' }],
        mtime: tenMinutesAgo,
      });

      const expiredFile = await writeJsonlSession({
        fileName: 'session-20261201-old00003.jsonl',
        sessionId: 'old00003-uuid',
        lastUpdated: twoDaysAgo.toISOString(),
        messages: [{ id: '1', type: 'user', content: 'old session' }],
        mtime: twoDaysAgo,
      });

      const config = createMockConfig({
        getSessionId: () => 'curr0001-uuid',
      });
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxCount: 1,
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(1);
      expect(existsSync(currentFile)).toBe(true);
      expect(existsSync(concurrentFile)).toBe(true);
      expect(existsSync(expiredFile)).toBe(false);
    });

    it('protects a resumed valid session with fresh mtimeMs and old lastUpdated under maxAge and maxCount', async () => {
      const now = new Date();
      const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
      const twoWeeksAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

      const currentFile = await writeJsonlSession({
        fileName: 'session-20261218-curr0001.jsonl',
        sessionId: 'curr0001-uuid',
        lastUpdated: now.toISOString(),
        messages: [{ id: '1', type: 'user', content: 'current' }],
        mtime: now,
      });

      // Resumed session whose JSON lastUpdated is stale, but file mtime is fresh
      const resumedValidFile = await writeJsonlSession({
        fileName: 'session-20261201-resum002.jsonl',
        sessionId: 'resum002-uuid',
        lastUpdated: twoWeeksAgo.toISOString(),
        messages: [{ id: '1', type: 'user', content: 'resumed session' }],
        mtime: now,
      });

      // Resumed session whose mtime was touched 2 days ago (older than 1d minRetention, newer than 7d maxAge)
      const recentlyTouchedFile = await writeJsonlSession({
        fileName: 'session-20261201-touch003.jsonl',
        sessionId: 'touch003-uuid',
        lastUpdated: twoWeeksAgo.toISOString(),
        messages: [{ id: '1', type: 'user', content: 'touched 2d ago' }],
        mtime: twoDaysAgo,
      });

      // Truly expired session (both lastUpdated and mtime are 14d old)
      const expiredValidFile = await writeJsonlSession({
        fileName: 'session-20261201-expir004.jsonl',
        sessionId: 'expir004-uuid',
        lastUpdated: twoWeeksAgo.toISOString(),
        messages: [{ id: '1', type: 'user', content: 'expired session' }],
        mtime: twoWeeksAgo,
      });

      const config = createMockConfig({
        getSessionId: () => 'curr0001-uuid',
      });

      // Under maxAge: '7d', both resumedValidFile (mtime=now) and recentlyTouchedFile (mtime=2d ago) survive
      const maxAgeResult = await cleanupExpiredSessions(config, {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: '7d',
          },
        },
      });
      expect(maxAgeResult.deleted).toBe(1);
      expect(maxAgeResult.failed).toBe(0);
      expect(existsSync(currentFile)).toBe(true);
      expect(existsSync(resumedValidFile)).toBe(true);
      expect(existsSync(recentlyTouchedFile)).toBe(true);
      expect(existsSync(expiredValidFile)).toBe(false);

      // Under maxCount: 1, resumedValidFile (mtime=now, within minRetention) is still protected
      const maxCountResult = await cleanupExpiredSessions(config, {
        general: {
          sessionRetention: {
            enabled: true,
            maxCount: 1,
          },
        },
      });
      expect(maxCountResult.deleted).toBe(1); // deletes recentlyTouchedFile (2d old)
      expect(maxCountResult.failed).toBe(0);
      expect(existsSync(currentFile)).toBe(true);
      expect(existsSync(resumedValidFile)).toBe(true);
      expect(existsSync(recentlyTouchedFile)).toBe(false);
    });

    it('protects subagent files within minRetention or belonging to a retained parent sharing shortId', async () => {
      const now = new Date();
      const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);

      // Retained parent (recent) + old subagent sharing shortId "paren111"
      const retainedParent = await writeJsonlSession({
        fileName: 'session-20261218-paren111.jsonl',
        sessionId: 'paren111-full',
        lastUpdated: now.toISOString(),
        messages: [{ id: '1', type: 'user', content: 'long-lived parent' }],
        mtime: now,
      });
      const oldSubagentOfRetainedParent = await writeJsonlSession({
        fileName: 'session-20261215-subagent-paren111.jsonl',
        sessionId: 'sub-of-paren111',
        lastUpdated: threeDaysAgo.toISOString(),
        kind: 'subagent',
        messages: [{ id: '1', type: 'user', content: 'subagent task' }],
        mtime: threeDaysAgo,
      });

      // Fresh subagent whose parent does not exist
      const freshOrphanSubagent = await writeJsonlSession({
        fileName: 'session-20261218-orphan22.jsonl',
        sessionId: 'sub-orphan22',
        lastUpdated: now.toISOString(),
        kind: 'subagent',
        messages: [],
        mtime: now,
      });

      // Old orphan subagent: deleted alone without deleting unrelated subagent dirs
      const oldOrphanSubagent = await writeJsonlSession({
        fileName: 'session-20261214-oldsub33.jsonl',
        sessionId: 'sub-oldsub33',
        lastUpdated: threeDaysAgo.toISOString(),
        kind: 'subagent',
        messages: [{ id: '1', type: 'user', content: 'done' }],
        mtime: threeDaysAgo,
      });
      await writeArtifacts('sub-oldsub33');

      const config = createMockConfig({
        getSessionId: () => 'other-active-session',
      });
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: '1d',
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(1);
      expect(existsSync(retainedParent)).toBe(true);
      expect(existsSync(oldSubagentOfRetainedParent)).toBe(true);
      expect(existsSync(freshOrphanSubagent)).toBe(true);
      expect(existsSync(oldOrphanSubagent)).toBe(false);
      // Subagent's own artifacts (logs/tool-outputs) were cleaned up
      expect(existsSync(path.join(logsDir, 'session-sub-oldsub33.jsonl'))).toBe(
        false,
      );
      // Subagent cleanup should NOT invoke subagent-dir deletion
      expect(existsSync(path.join(chatsDir, 'sub-oldsub33'))).toBe(true);
    });

    it('does not delete a concurrent or retained session when an expired session collides on 8-char shortId', async () => {
      const now = new Date();
      const twoWeeksAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
      const sharedShortId = 'collide1';

      // Expired valid session sharing shortId
      const expiredSessionId = `${sharedShortId}-expired-uuid`;
      const expiredFile = await writeJsonlSession({
        fileName: `session-20250101-${sharedShortId}.jsonl`,
        sessionId: expiredSessionId,
        lastUpdated: twoWeeksAgo.toISOString(),
        messages: [{ id: '1', type: 'user', content: 'old' }],
        mtime: twoWeeksAgo,
      });
      await writeArtifacts(expiredSessionId);

      // Expired non_resumable session also sharing shortId
      const expiredEmptySessionId = `${sharedShortId}-empty-uuid`;
      const expiredEmptyFile = await writeJsonlSession({
        fileName: `session-20250102-${sharedShortId}.jsonl`,
        sessionId: expiredEmptySessionId,
        lastUpdated: twoWeeksAgo.toISOString(),
        messages: [],
        mtime: twoWeeksAgo,
      });
      await writeArtifacts(expiredEmptySessionId);

      // Current active session sharing the exact same 8-char shortId
      const activeSessionId = `${sharedShortId}-active-uuid`;
      const activeFile = await writeJsonlSession({
        fileName: `session-20261218-${sharedShortId}.jsonl`,
        sessionId: activeSessionId,
        lastUpdated: now.toISOString(),
        messages: [],
        mtime: now,
      });
      await writeArtifacts(activeSessionId);

      // Another non-current concurrent session within minRetention sharing the same shortId
      const retainedConcurrentId = `${sharedShortId}-concurrent-uuid`;
      const retainedConcurrentFile = await writeJsonlSession({
        fileName: `session-20261218-2-${sharedShortId}.jsonl`,
        sessionId: retainedConcurrentId,
        lastUpdated: now.toISOString(),
        messages: [{ id: '1', type: 'user', content: 'concurrent' }],
        mtime: now,
      });
      await writeArtifacts(retainedConcurrentId);

      const config = createMockConfig({
        getSessionId: () => activeSessionId,
      });
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: '7d',
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(2);
      expect(existsSync(expiredFile)).toBe(false);
      expect(existsSync(expiredEmptyFile)).toBe(false);
      expect(existsSync(activeFile)).toBe(true);
      expect(existsSync(retainedConcurrentFile)).toBe(true);
      expect(
        existsSync(path.join(logsDir, `session-${activeSessionId}.jsonl`)),
      ).toBe(true);
      expect(
        existsSync(path.join(logsDir, `session-${retainedConcurrentId}.jsonl`)),
      ).toBe(true);
      expect(
        existsSync(path.join(logsDir, `session-${expiredSessionId}.jsonl`)),
      ).toBe(false);
    });

    it('only deletes the single expired non_resumable file without expanding shortId to colliding active sessions', async () => {
      const now = new Date();
      const twoWeeksAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
      const sharedShortId = 'ab12cd34';

      const expiredNonResumableId = `${sharedShortId}-old-empty`;
      const expiredNonResumableFile = await writeJsonlSession({
        fileName: `session-20250101-${sharedShortId}.jsonl`,
        sessionId: expiredNonResumableId,
        lastUpdated: twoWeeksAgo.toISOString(),
        messages: [],
        mtime: twoWeeksAgo,
      });
      await writeArtifacts(expiredNonResumableId);

      const concurrentValidId = `${sharedShortId}-fresh-valid`;
      const concurrentValidFile = await writeJsonlSession({
        fileName: `session-20261218-${sharedShortId}.jsonl`,
        sessionId: concurrentValidId,
        lastUpdated: now.toISOString(),
        messages: [{ id: '1', type: 'user', content: 'active work' }],
        mtime: now,
      });
      await writeArtifacts(concurrentValidId);

      const config = createMockConfig({
        getSessionId: () => 'unrelated-session-id',
      });
      const settings: Settings = {
        general: {
          sessionRetention: {
            enabled: true,
            maxAge: '7d',
          },
        },
      };

      const result = await cleanupExpiredSessions(config, settings);

      expect(result.deleted).toBe(1);
      expect(existsSync(expiredNonResumableFile)).toBe(false);
      expect(existsSync(concurrentValidFile)).toBe(true);
      expect(
        existsSync(path.join(logsDir, `session-${concurrentValidId}.jsonl`)),
      ).toBe(true);
    });

    it('identifySessionsToDelete handles 2-field fixtures, invalid dates, missing mtimeMs, and custom minRetention safely', async () => {
      const now = Date.now();
      const threeHoursAgo = now - 3 * 60 * 60 * 1000;
      const twoDaysAgo = now - 2 * 24 * 60 * 60 * 1000;

      const makeValidInfo = (id: string, lastUpdated: string) => ({
        id,
        file: `session-${id}`,
        fileName: `session-${id}.jsonl`,
        startTime: lastUpdated,
        lastUpdated,
        messageCount: 1,
        displayName: id,
        firstUserMessage: id,
        isCurrentSession: false,
        index: 1,
      });

      const entries: SessionFileEntry[] = [
        // Legacy 2-field null fixture without mtimeMs -> fail-safe skip
        { fileName: 'session-legacy-null.json', sessionInfo: null },
        // Corrupted with NaN mtimeMs -> fail-safe skip
        {
          fileName: 'session-nan-mtime.json',
          sessionInfo: null,
          status: 'corrupted',
          mtimeMs: Number.NaN,
        },
        // Valid with invalid lastUpdated AND no mtimeMs -> fail-safe skip
        {
          fileName: 'session-invalid-date-nomtime.json',
          sessionInfo: makeValidInfo('no-mtime', 'not-a-date'),
        },
        // Valid with invalid lastUpdated, falls back to old mtimeMs -> deleted under maxCount
        {
          fileName: 'session-invalid-date-oldmtime.json',
          sessionInfo: makeValidInfo('old-mtime', 'not-a-date'),
          status: 'valid',
          mtimeMs: twoDaysAgo,
        },
        // Outside custom 2h minRetention, but protected by default 1d minRetention
        {
          fileName: 'session-3h-valid.json',
          sessionInfo: makeValidInfo(
            '3h-valid',
            new Date(threeHoursAgo).toISOString(),
          ),
          status: 'valid',
          mtimeMs: threeHoursAgo,
        },
        {
          fileName: 'session-1h-valid.json',
          sessionInfo: makeValidInfo(
            '1h-valid',
            new Date(now - 60 * 60 * 1000).toISOString(),
          ),
          status: 'valid',
          mtimeMs: now - 60 * 60 * 1000,
        },
      ];

      // Custom minRetention: 2h, maxCount: 1 -> 1h-valid is protected and counted as #1; 3h-valid & old-mtime are deleted
      const toDelete = await identifySessionsToDelete(entries, {
        enabled: true,
        maxCount: 1,
        minRetention: '2h',
      });
      const deletedNames = toDelete.map((e) => e.fileName);

      expect(deletedNames).toContain('session-invalid-date-oldmtime.json');
      expect(deletedNames).toContain('session-3h-valid.json');
      expect(deletedNames).not.toContain('session-1h-valid.json');
      expect(deletedNames).not.toContain('session-legacy-null.json');
      expect(deletedNames).not.toContain('session-nan-mtime.json');
      expect(deletedNames).not.toContain('session-invalid-date-nomtime.json');

      // Invalid minRetention falls back to DEFAULT_MIN_RETENTION ('1d'), protecting 3h-valid
      const toDeleteFallback = await identifySessionsToDelete(entries, {
        enabled: true,
        maxCount: 1,
        minRetention: 'invalid-retention',
      });
      const fallbackNames = toDeleteFallback.map((e) => e.fileName);
      expect(fallbackNames).toContain('session-invalid-date-oldmtime.json');
      expect(fallbackNames).not.toContain('session-3h-valid.json');
    });
  });
});
