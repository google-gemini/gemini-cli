/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SandboxPolicyManager } from './sandboxPolicyManager.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('SandboxPolicyManager', () => {
  const tempDir = path.join(os.tmpdir(), 'gemini-test-sandbox-policy');
  const configPath = path.join(tempDir, 'sandbox.toml');
  const hardenedPolicy = `[modes.plan]
network = false
readonly = true
approvedTools = []
allowOverrides = false

[modes.default]
network = false
readonly = true
approvedTools = []
allowOverrides = false

[modes.accepting_edits]
network = false
readonly = true
approvedTools = []
allowOverrides = false
`;

  beforeEach(() => {
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('should add and retrieve session approvals', () => {
    const manager = new SandboxPolicyManager(configPath);
    manager.addSessionApproval('ls', {
      fileSystem: { read: ['/tmp'], write: [] },
      network: false,
    });

    const perms = manager.getCommandPermissions('ls');
    expect(perms.fileSystem?.read).toContain('/tmp');
  });

  it('should protect against prototype pollution (session)', () => {
    const manager = new SandboxPolicyManager(configPath);
    manager.addSessionApproval('__proto__', {
      fileSystem: { read: ['/POLLUTED'], write: [] },
      network: true,
    });

    const perms = manager.getCommandPermissions('any-command');
    expect(perms.fileSystem?.read).not.toContain('/POLLUTED');
  });

  it('should protect against prototype pollution (persistent)', () => {
    const manager = new SandboxPolicyManager(configPath);
    manager.addPersistentApproval('constructor', {
      fileSystem: { read: ['/POLLUTED_PERSISTENT'], write: [] },
      network: true,
    });

    const perms = manager.getCommandPermissions('constructor');
    expect(perms.fileSystem?.read).not.toContain('/POLLUTED_PERSISTENT');
  });

  it('should lowercase command names for normalization', () => {
    const manager = new SandboxPolicyManager(configPath);
    manager.addSessionApproval('NPM', {
      fileSystem: { read: ['/node_modules'], write: [] },
      network: true,
    });

    const perms = manager.getCommandPermissions('npm');
    expect(perms.fileSystem?.read).toContain('/node_modules');
  });

  it('should use the built-in default when no policy file exists', () => {
    const manager = new SandboxPolicyManager(
      path.join(tempDir, 'missing-policy.toml'),
    );

    expect(manager.getModeConfig('default')).toMatchObject({
      readonly: false,
      allowOverrides: true,
    });
  });

  it('should apply a valid policy file', () => {
    const policyPath = path.join(tempDir, 'valid-policy.toml');
    fs.writeFileSync(policyPath, hardenedPolicy);

    const manager = new SandboxPolicyManager(policyPath);

    expect(manager.getModeConfig('default')).toMatchObject({
      network: false,
      readonly: true,
      allowOverrides: false,
    });
  });

  it('should keep the read-only and override restrictions when the policy cannot be parsed', () => {
    const policyPath = path.join(tempDir, 'corrupt-policy.toml');
    // An interrupted write leaves a partial document behind.
    fs.writeFileSync(policyPath, hardenedPolicy.slice(0, 40));

    const manager = new SandboxPolicyManager(policyPath);

    for (const mode of ['plan', 'default', 'accepting_edits'] as const) {
      expect(manager.getModeConfig(mode)).toMatchObject({
        network: false,
        readonly: true,
        approvedTools: [],
        allowOverrides: false,
      });
    }
  });

  it('should not reuse a last valid policy for a different path', () => {
    const firstPath = path.join(tempDir, 'first-policy.toml');
    fs.writeFileSync(
      firstPath,
      hardenedPolicy.replace(/readonly = true/g, 'readonly = false'),
    );
    new SandboxPolicyManager(firstPath);

    const secondPath = path.join(tempDir, 'second-policy.toml');
    fs.writeFileSync(secondPath, hardenedPolicy.slice(0, 40));
    const manager = new SandboxPolicyManager(secondPath);

    // A different corrupt file must fail closed, not inherit the first path's
    // permissive policy.
    expect(manager.getModeConfig('default')).toMatchObject({
      network: false,
      readonly: true,
      allowOverrides: false,
    });
  });

  it('should keep the last valid policy when the file stops parsing', () => {
    const policyPath = path.join(tempDir, 'last-known-good.toml');
    fs.writeFileSync(policyPath, hardenedPolicy);
    expect(
      new SandboxPolicyManager(policyPath).getModeConfig('default'),
    ).toMatchObject({
      readonly: true,
      allowOverrides: false,
    });

    // An interrupted write truncates the file mid-document.
    fs.writeFileSync(policyPath, hardenedPolicy.slice(0, 40));
    const reloaded = new SandboxPolicyManager(policyPath);

    expect(reloaded.getModeConfig('default')).toMatchObject({
      readonly: true,
      allowOverrides: false,
    });
  });
});
