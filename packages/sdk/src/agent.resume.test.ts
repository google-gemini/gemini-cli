/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@google/gemini-cli-core';
import { GeminiCliAgent } from './agent.js';

// resumeSession finds recordings through the real core Storage, which roots
// them under the user's home directory. Pointing the home at a throwaway
// directory keeps these tests hermetic: os.homedir() re-reads USERPROFILE and
// HOME from the environment on every call.
describe('GeminiCliAgent.resumeSession', () => {
  let home: string;
  let cwd: string;
  let chatsDir: string;
  let originalProfile: string | undefined;
  let originalHome: string | undefined;

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-sdk-resume-home-'));
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-sdk-resume-cwd-'));
    originalProfile = process.env['USERPROFILE'];
    originalHome = process.env['HOME'];
    process.env['USERPROFILE'] = home;
    process.env['HOME'] = home;

    const storage = new Storage(cwd);
    await storage.initialize();
    chatsDir = path.join(storage.getProjectTempDir(), 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
  });

  afterEach(() => {
    process.env['USERPROFILE'] = originalProfile;
    process.env['HOME'] = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function writeRecording(fileName: string, sessionId: string): void {
    fs.writeFileSync(
      path.join(chatsDir, fileName),
      JSON.stringify({ sessionId, messages: [] }),
    );
  }

  it('resumes a recording whose filename lacks the ID prefix when another file carries it', async () => {
    const targetId = '12345678-1111-4111-8111-111111111111';
    const otherId = '12345678-2222-4222-8222-222222222222';
    writeRecording('session-imported.json', targetId);
    writeRecording('session-2026-12-13-12345678.json', otherId);

    const agent = new GeminiCliAgent({ cwd, instructions: 'test' });
    const session = await agent.resumeSession(targetId);
    expect(session.id).toBe(targetId);
  });

  it('resumes a conventionally named recording', async () => {
    const targetId = '87654321-1111-4111-8111-111111111111';
    writeRecording('session-2026-12-13-87654321.json', targetId);

    const agent = new GeminiCliAgent({ cwd, instructions: 'test' });
    const session = await agent.resumeSession(targetId);
    expect(session.id).toBe(targetId);
  });

  it('still throws when no recording holds the ID', async () => {
    writeRecording(
      'session-imported.json',
      '12345678-1111-4111-8111-111111111111',
    );

    const agent = new GeminiCliAgent({ cwd, instructions: 'test' });
    await expect(
      agent.resumeSession('99999999-1111-4111-8111-111111111111'),
    ).rejects.toThrow(
      'Session with ID 99999999-1111-4111-8111-111111111111 not found',
    );
  });
});
