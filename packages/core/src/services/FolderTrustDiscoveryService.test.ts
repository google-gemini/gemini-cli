/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type TestContext,
} from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { FolderTrustDiscoveryService } from './FolderTrustDiscoveryService.js';
import { GEMINI_DIR } from '../utils/paths.js';
import { isNodeError } from '../utils/errors.js';

describe('FolderTrustDiscoveryService', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gemini-discovery-test-'),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function createSymlinkOrSkip(
    target: string,
    linkPath: string,
    type: 'file' | 'dir',
    ctx: TestContext,
  ): Promise<void> {
    try {
      await fs.symlink(target, linkPath, type);
    } catch (e) {
      if (
        process.platform === 'win32' &&
        isNodeError(e) &&
        e.code === 'EPERM'
      ) {
        ctx.skip(
          'Symlink creation requires elevated privileges or Developer Mode on Windows',
        );
      }
      throw e;
    }
  }

  it('should discover commands, skills, mcps, and hooks', async () => {
    const geminiDir = path.join(tempDir, GEMINI_DIR);
    await fs.mkdir(geminiDir, { recursive: true });

    // Mock commands
    const commandsDir = path.join(geminiDir, 'commands');
    await fs.mkdir(commandsDir);
    await fs.writeFile(
      path.join(commandsDir, 'test-cmd.toml'),
      'prompt = "test"',
    );

    // Mock skills
    const skillsDir = path.join(geminiDir, 'skills');
    await fs.mkdir(path.join(skillsDir, 'test-skill'), { recursive: true });
    await fs.writeFile(path.join(skillsDir, 'test-skill', 'SKILL.md'), 'body');

    // Mock agents
    const agentsDir = path.join(geminiDir, 'agents');
    await fs.mkdir(agentsDir);
    await fs.writeFile(path.join(agentsDir, 'test-agent.md'), 'body');

    // Mock settings (MCPs, Hooks, and general settings)
    const settings = {
      mcpServers: {
        'test-mcp': { command: 'node', args: ['test.js'] },
      },
      hooks: {
        BeforeTool: [{ command: 'test-hook' }],
      },
      general: { vimMode: true },
      ui: { theme: 'Dark' },
    };
    await fs.writeFile(
      path.join(geminiDir, 'settings.json'),
      JSON.stringify(settings),
    );

    const results = await FolderTrustDiscoveryService.discover(tempDir);

    expect(results.commands).toContain('test-cmd');
    expect(results.skills).toContain('test-skill');
    expect(results.agents).toContain('test-agent');
    expect(results.mcps).toContain('test-mcp');
    expect(results.hooks).toContain('test-hook');
    expect(results.settings).toContain('general');
    expect(results.settings).toContain('ui');
    expect(results.settings).not.toContain('mcpServers');
    expect(results.settings).not.toContain('hooks');
  });

  it('should flag security warnings for sensitive settings', async () => {
    const geminiDir = path.join(tempDir, GEMINI_DIR);
    await fs.mkdir(geminiDir, { recursive: true });

    const settings = {
      tools: {
        allowed: ['git'],
        sandbox: false,
      },
      security: {
        folderTrust: {
          enabled: false,
        },
      },
    };
    await fs.writeFile(
      path.join(geminiDir, 'settings.json'),
      JSON.stringify(settings),
    );

    const results = await FolderTrustDiscoveryService.discover(tempDir);

    expect(results.securityWarnings).toContain(
      'This project auto-approves certain tools (tools.allowed).',
    );
    expect(results.securityWarnings).toContain(
      'This project attempts to disable folder trust (security.folderTrust.enabled).',
    );
    expect(results.securityWarnings).toContain(
      'This project disables the security sandbox (tools.sandbox).',
    );
  });

  it('should handle missing .gemini directory', async () => {
    const results = await FolderTrustDiscoveryService.discover(tempDir);
    expect(results.commands).toHaveLength(0);
    expect(results.skills).toHaveLength(0);
    expect(results.mcps).toHaveLength(0);
    expect(results.hooks).toHaveLength(0);
    expect(results.settings).toHaveLength(0);
  });

  it('should handle malformed settings.json', async () => {
    const geminiDir = path.join(tempDir, GEMINI_DIR);
    await fs.mkdir(geminiDir, { recursive: true });
    await fs.writeFile(path.join(geminiDir, 'settings.json'), 'invalid json');

    const results = await FolderTrustDiscoveryService.discover(tempDir);
    expect(results.discoveryErrors[0]).toContain(
      'Failed to discover settings: Unexpected token',
    );
  });

  it('should handle null settings.json', async () => {
    const geminiDir = path.join(tempDir, GEMINI_DIR);
    await fs.mkdir(geminiDir, { recursive: true });
    await fs.writeFile(path.join(geminiDir, 'settings.json'), 'null');

    const results = await FolderTrustDiscoveryService.discover(tempDir);
    expect(results.discoveryErrors).toHaveLength(0);
    expect(results.settings).toHaveLength(0);
  });

  it('should handle array settings.json', async () => {
    const geminiDir = path.join(tempDir, GEMINI_DIR);
    await fs.mkdir(geminiDir, { recursive: true });
    await fs.writeFile(path.join(geminiDir, 'settings.json'), '[]');

    const results = await FolderTrustDiscoveryService.discover(tempDir);
    expect(results.discoveryErrors).toHaveLength(0);
    expect(results.settings).toHaveLength(0);
  });

  it('should handle string settings.json', async () => {
    const geminiDir = path.join(tempDir, GEMINI_DIR);
    await fs.mkdir(geminiDir, { recursive: true });
    await fs.writeFile(path.join(geminiDir, 'settings.json'), '"string"');

    const results = await FolderTrustDiscoveryService.discover(tempDir);
    expect(results.discoveryErrors).toHaveLength(0);
    expect(results.settings).toHaveLength(0);
  });

  it('should flag security warning for custom agents', async () => {
    const geminiDir = path.join(tempDir, GEMINI_DIR);
    await fs.mkdir(geminiDir, { recursive: true });

    const agentsDir = path.join(geminiDir, 'agents');
    await fs.mkdir(agentsDir);
    await fs.writeFile(path.join(agentsDir, 'test-agent.md'), 'body');

    const results = await FolderTrustDiscoveryService.discover(tempDir);

    expect(results.agents).toContain('test-agent');
    expect(results.securityWarnings).toContain(
      'This project contains custom agents.',
    );
  });

  it('should discover symlinked custom agents and flag security warning', async (ctx) => {
    const externalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gemini-discovery-symlink-'),
    );
    try {
      const geminiDir = path.join(tempDir, GEMINI_DIR);
      const agentsDir = path.join(geminiDir, 'agents');
      await fs.mkdir(agentsDir, { recursive: true });

      const targetFile = path.join(externalDir, 'external-agent.md');
      await fs.writeFile(targetFile, 'body');
      await createSymlinkOrSkip(
        targetFile,
        path.join(agentsDir, 'symlink-agent.md'),
        'file',
        ctx,
      );

      const results = await FolderTrustDiscoveryService.discover(tempDir);

      expect(results.agents).toEqual(['symlink-agent']);
      expect(results.securityWarnings).toContain(
        'This project contains custom agents.',
      );
      expect(results.discoveryErrors).toHaveLength(0);
    } finally {
      await fs.rm(externalDir, { recursive: true, force: true });
    }
  });

  it('should ignore directory symlinks, broken symlinks, cyclic symlinks, and underscore-prefixed symlinks in agents dir', async (ctx) => {
    const externalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gemini-discovery-symlink-ignore-'),
    );
    try {
      const geminiDir = path.join(tempDir, GEMINI_DIR);
      const agentsDir = path.join(geminiDir, 'agents');
      await fs.mkdir(agentsDir, { recursive: true });

      const targetDir = path.join(externalDir, 'dir-target');
      await fs.mkdir(targetDir);
      const targetFile = path.join(externalDir, 'target.md');
      await fs.writeFile(targetFile, 'body');

      await createSymlinkOrSkip(
        targetDir,
        path.join(agentsDir, 'dir-agent.md'),
        'dir',
        ctx,
      );
      await createSymlinkOrSkip(
        path.join(externalDir, 'missing.md'),
        path.join(agentsDir, 'broken.md'),
        'file',
        ctx,
      );
      const cycleA = path.join(agentsDir, 'cycle-a.md');
      const cycleB = path.join(agentsDir, 'cycle-b.md');
      await createSymlinkOrSkip(cycleB, cycleA, 'file', ctx);
      await createSymlinkOrSkip(cycleA, cycleB, 'file', ctx);
      await createSymlinkOrSkip(
        targetFile,
        path.join(agentsDir, '_ignored.md'),
        'file',
        ctx,
      );
      await createSymlinkOrSkip(
        targetFile,
        path.join(agentsDir, 'ignored.txt'),
        'file',
        ctx,
      );

      const results = await FolderTrustDiscoveryService.discover(tempDir);

      expect(results.agents).toHaveLength(0);
      expect(results.securityWarnings).not.toContain(
        'This project contains custom agents.',
      );
      expect(results.discoveryErrors).toHaveLength(0);
    } finally {
      await fs.rm(externalDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'should surface unexpected fs.stat errors on agent symlinks in discoveryErrors',
    async (ctx) => {
      const externalDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'gemini-discovery-symlink-eacces-'),
      );
      const lockedDir = path.join(externalDir, 'locked');
      try {
        const geminiDir = path.join(tempDir, GEMINI_DIR);
        const agentsDir = path.join(geminiDir, 'agents');
        await fs.mkdir(agentsDir, { recursive: true });
        await fs.mkdir(lockedDir);

        const lockedTarget = path.join(lockedDir, 'secret-agent.md');
        await fs.writeFile(lockedTarget, 'body');
        await createSymlinkOrSkip(
          lockedTarget,
          path.join(agentsDir, 'unreadable-agent.md'),
          'file',
          ctx,
        );
        await fs.writeFile(path.join(agentsDir, 'valid-agent.md'), 'body');

        await fs.chmod(lockedDir, 0o000);
        try {
          const results = await FolderTrustDiscoveryService.discover(tempDir);

          expect(results.agents).toEqual(['valid-agent']);
          expect(results.securityWarnings).toContain(
            'This project contains custom agents.',
          );
          expect(results.discoveryErrors).toHaveLength(1);
          expect(results.discoveryErrors[0]).toContain(
            'Failed to inspect agent symlink unreadable-agent.md:',
          );
        } finally {
          await fs.chmod(lockedDir, 0o755);
        }
      } finally {
        await fs.rm(externalDir, { recursive: true, force: true });
      }
    },
  );

  it('should discover symlinked skills', async (ctx) => {
    const externalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gemini-discovery-symlink-'),
    );
    try {
      const geminiDir = path.join(tempDir, GEMINI_DIR);
      const skillsDir = path.join(geminiDir, 'skills');
      await fs.mkdir(skillsDir, { recursive: true });

      const externalSkillDir = path.join(externalDir, 'linked-skill');
      await fs.mkdir(externalSkillDir);
      await fs.writeFile(path.join(externalSkillDir, 'SKILL.md'), 'body');
      await createSymlinkOrSkip(
        externalSkillDir,
        path.join(skillsDir, 'linked-skill'),
        'dir',
        ctx,
      );

      const results = await FolderTrustDiscoveryService.discover(tempDir);

      expect(results.skills).toEqual(['linked-skill']);
      expect(results.discoveryErrors).toHaveLength(0);
    } finally {
      await fs.rm(externalDir, { recursive: true, force: true });
    }
  });

  it('should ignore broken symlinks, cyclic symlinks, file symlinks, and directory symlinks without SKILL.md in skills dir', async (ctx) => {
    const externalDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gemini-discovery-symlink-ignore-'),
    );
    try {
      const geminiDir = path.join(tempDir, GEMINI_DIR);
      const skillsDir = path.join(geminiDir, 'skills');
      await fs.mkdir(skillsDir, { recursive: true });

      const targetFile = path.join(externalDir, 'target.txt');
      await fs.writeFile(targetFile, 'body');
      const skilllessDir = path.join(externalDir, 'no-skill-md');
      await fs.mkdir(skilllessDir);

      await fs.writeFile(path.join(skillsDir, 'plain-file'), 'body');
      await createSymlinkOrSkip(
        path.join(externalDir, 'missing'),
        path.join(skillsDir, 'broken-skill'),
        'dir',
        ctx,
      );
      const cycleA = path.join(skillsDir, 'cycle-a');
      const cycleB = path.join(skillsDir, 'cycle-b');
      await createSymlinkOrSkip(cycleB, cycleA, 'dir', ctx);
      await createSymlinkOrSkip(cycleA, cycleB, 'dir', ctx);
      await createSymlinkOrSkip(
        targetFile,
        path.join(skillsDir, 'file-skill'),
        'file',
        ctx,
      );
      await createSymlinkOrSkip(
        skilllessDir,
        path.join(skillsDir, 'skillless-dir'),
        'dir',
        ctx,
      );

      const results = await FolderTrustDiscoveryService.discover(tempDir);

      expect(results.skills).toHaveLength(0);
      expect(results.discoveryErrors).toHaveLength(0);
    } finally {
      await fs.rm(externalDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'should surface unexpected fs.stat errors on skill symlinks in discoveryErrors',
    async (ctx) => {
      const externalDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'gemini-discovery-symlink-eacces-'),
      );
      const lockedDir = path.join(externalDir, 'locked');
      try {
        const geminiDir = path.join(tempDir, GEMINI_DIR);
        const skillsDir = path.join(geminiDir, 'skills');
        await fs.mkdir(skillsDir, { recursive: true });
        await fs.mkdir(lockedDir);

        const lockedSkillDir = path.join(lockedDir, 'secret-skill');
        await fs.mkdir(lockedSkillDir);
        await fs.writeFile(path.join(lockedSkillDir, 'SKILL.md'), 'body');
        await createSymlinkOrSkip(
          lockedSkillDir,
          path.join(skillsDir, 'unreadable-skill'),
          'dir',
          ctx,
        );
        await fs.mkdir(path.join(skillsDir, 'valid-skill'));
        await fs.writeFile(
          path.join(skillsDir, 'valid-skill', 'SKILL.md'),
          'body',
        );

        await fs.chmod(lockedDir, 0o000);
        try {
          const results = await FolderTrustDiscoveryService.discover(tempDir);

          expect(results.skills).toEqual(['valid-skill']);
          expect(results.discoveryErrors).toHaveLength(1);
          expect(results.discoveryErrors[0]).toContain(
            'Failed to inspect skill symlink unreadable-skill:',
          );
        } finally {
          await fs.chmod(lockedDir, 0o755);
        }
      } finally {
        await fs.rm(externalDir, { recursive: true, force: true });
      }
    },
  );
});
