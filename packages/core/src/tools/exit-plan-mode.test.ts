/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ExitPlanModeTool, ExitPlanModeInvocation } from './exit-plan-mode.js';
import { EnterPlanModeTool } from './enter-plan-mode.js';
import { createMockMessageBus } from '../test-utils/mock-message-bus.js';
import path from 'node:path';
import { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import { ToolConfirmationOutcome } from './tools.js';
import { ApprovalMode, PolicyDecision } from '../policy/types.js';
import { createPolicyEngineConfig } from '../policy/config.js';
import * as fs from 'node:fs';
import os from 'node:os';
import { validatePlanPath } from '../utils/planUtils.js';
import * as loggers from '../telemetry/loggers.js';

vi.mock('../telemetry/loggers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../telemetry/loggers.js')>();
  return {
    ...actual,
    logPlanExecution: vi.fn(),
  };
});

describe('ExitPlanModeTool', () => {
  let tool: ExitPlanModeTool;
  let mockMessageBus: ReturnType<typeof createMockMessageBus>;
  let mockConfig: Partial<Config>;
  let tempRootDir: string;
  let mockPlansDir: string;

  beforeEach(() => {
    vi.useFakeTimers();
    mockMessageBus = createMockMessageBus();
    vi.mocked(mockMessageBus.publish).mockResolvedValue(undefined);

    tempRootDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'exit-plan-test-')),
    );
    const plansDirRaw = path.join(tempRootDir, 'plans');
    fs.mkdirSync(plansDirRaw, { recursive: true });
    mockPlansDir = fs.realpathSync(plansDirRaw);

    mockConfig = {
      getTargetDir: vi.fn().mockReturnValue(tempRootDir),
      getProjectRoot: vi.fn().mockReturnValue(tempRootDir),
      getLaunchApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      isYoloModeDisabled: vi.fn().mockReturnValue(false),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      setApprovalMode: vi.fn(),
      setApprovedPlanPath: vi.fn(),
      storage: {
        getPlansDir: vi.fn().mockReturnValue(mockPlansDir),
      } as unknown as Config['storage'],
      isInteractive: vi.fn().mockReturnValue(true),
    };
    tool = new ExitPlanModeTool(
      mockConfig as Config,
      mockMessageBus as unknown as MessageBus,
    );
    // Mock getMessageBusDecision on the invocation prototype
    vi.spyOn(
      ExitPlanModeInvocation.prototype as unknown as {
        getMessageBusDecision: () => Promise<string>;
      },
      'getMessageBusDecision',
    ).mockResolvedValue('ask_user');
  });

  afterEach(() => {
    if (fs.existsSync(tempRootDir)) {
      fs.rmSync(tempRootDir, { recursive: true, force: true });
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const createPlanFile = (name: string, content: string) => {
    const filePath = path.join(mockPlansDir, name);
    // Ensure parent directory exists for nested tests
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
    return name;
  };

  describe('shouldConfirmExecute', () => {
    it('should return plan approval confirmation details when plan has content', async () => {
      const planRelativePath = createPlanFile('test-plan.md', '# My Plan');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const result = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );

      expect(result).not.toBe(false);
      if (result === false) return;

      expect(result.type).toBe('exit_plan_mode');
      expect(result.title).toBe('Plan Approval');
      if (result.type === 'exit_plan_mode') {
        expect(result.planPath).toBe(path.join(mockPlansDir, 'test-plan.md'));
      }
      expect(typeof result.onConfirm).toBe('function');
    });

    it('should return false when plan file is empty', async () => {
      const planRelativePath = createPlanFile('empty.md', '   ');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const result = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );

      expect(result).toBe(false);
    });

    it('should return false when plan file cannot be read', async () => {
      const planRelativePath = path.join('plans', 'non-existent.md');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const result = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );

      expect(result).toBe(false);
    });

    it('should auto-approve when policy decision is ALLOW', async () => {
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      vi.spyOn(
        invocation as unknown as {
          getMessageBusDecision: () => Promise<string>;
        },
        'getMessageBusDecision',
      ).mockResolvedValue('allow');

      const result = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );

      expect(result).toBe(false);
      // Verify it auto-approved internally
      const executeResult = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      expect(executeResult.llmContent).toContain('Plan approved');
    });

    it('should throw error when policy decision is DENY', async () => {
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      vi.spyOn(
        invocation as unknown as {
          getMessageBusDecision: () => Promise<string>;
        },
        'getMessageBusDecision',
      ).mockResolvedValue('deny');

      await expect(
        invocation.shouldConfirmExecute(new AbortController().signal),
      ).rejects.toThrow(/denied by policy/);
    });
  });

  describe('execute with invalid plan', () => {
    it('should return error when plan file is empty', async () => {
      const planRelativePath = createPlanFile('empty.md', '');
      const invocation = tool.build({ plan_filename: planRelativePath });

      await invocation.shouldConfirmExecute(new AbortController().signal);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toContain('Plan file is empty');
      expect(result.llmContent).toContain('write content to the plan');
    });

    it('should return error when plan file cannot be read', async () => {
      const planRelativePath = 'ghost.md';
      const invocation = tool.build({ plan_filename: planRelativePath });

      await invocation.shouldConfirmExecute(new AbortController().signal);
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toContain('Plan file does not exist');
    });
  });

  describe('execute', () => {
    it('should return approval message when plan is approved with DEFAULT mode', async () => {
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const confirmDetails = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );
      expect(confirmDetails).not.toBe(false);
      if (confirmDetails === false) return;

      await confirmDetails.onConfirm(ToolConfirmationOutcome.ProceedOnce, {
        approved: true,
        approvalMode: ApprovalMode.DEFAULT,
      });

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      const expectedPath = path.join(mockPlansDir, 'test.md');

      expect(result).toEqual({
        llmContent: `Plan approved. Switching to Default mode (edits will require confirmation).

The approved implementation plan is stored at: ${expectedPath}
Read and follow the plan strictly during implementation.`,
        returnDisplay: `Plan approved: ${expectedPath}`,
      });
      expect(mockConfig.setApprovedPlanPath).toHaveBeenCalledWith(expectedPath);
    });

    it('should return approval message when plan is approved with AUTO_EDIT mode', async () => {
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const confirmDetails = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );
      expect(confirmDetails).not.toBe(false);
      if (confirmDetails === false) return;

      await confirmDetails.onConfirm(ToolConfirmationOutcome.ProceedOnce, {
        approved: true,
        approvalMode: ApprovalMode.AUTO_EDIT,
      });

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      const expectedPath = path.join(mockPlansDir, 'test.md');

      expect(result).toEqual({
        llmContent: `Plan approved. Switching to Auto-Edit mode (edits will be applied automatically).

The approved implementation plan is stored at: ${expectedPath}
Read and follow the plan strictly during implementation.`,
        returnDisplay: `Plan approved: ${expectedPath}`,
      });
      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.AUTO_EDIT,
      );
      expect(mockConfig.setApprovedPlanPath).toHaveBeenCalledWith(expectedPath);
    });

    it('should return feedback message when plan is rejected with feedback', async () => {
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const confirmDetails = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );
      expect(confirmDetails).not.toBe(false);
      if (confirmDetails === false) return;

      await confirmDetails.onConfirm(ToolConfirmationOutcome.ProceedOnce, {
        approved: false,
        feedback: 'Please add more details.',
      });

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      const expectedPath = path.join(mockPlansDir, 'test.md');

      expect(result).toEqual({
        llmContent: `Plan rejected. User feedback: Please add more details.

The plan is stored at: ${expectedPath}
Revise the plan based on the feedback.`,
        returnDisplay: 'Feedback: Please add more details.',
      });
    });

    it('should handle rejection without feedback gracefully', async () => {
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const confirmDetails = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );
      expect(confirmDetails).not.toBe(false);
      if (confirmDetails === false) return;

      await confirmDetails.onConfirm(ToolConfirmationOutcome.ProceedOnce, {
        approved: false,
      });

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      const expectedPath = path.join(mockPlansDir, 'test.md');

      expect(result).toEqual({
        llmContent: `Plan rejected. No feedback provided.

The plan is stored at: ${expectedPath}
Ask the user for specific feedback on how to improve the plan.`,
        returnDisplay: 'Rejected (no feedback)',
      });
    });

    it('should log plan execution event when plan is approved', async () => {
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const confirmDetails = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );
      if (confirmDetails === false) return;

      await confirmDetails.onConfirm(ToolConfirmationOutcome.ProceedOnce, {
        approved: true,
        approvalMode: ApprovalMode.AUTO_EDIT,
      });

      await invocation.execute({ abortSignal: new AbortController().signal });

      expect(loggers.logPlanExecution).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({
          approval_mode: ApprovalMode.AUTO_EDIT,
        }),
      );
    });

    it('should return cancellation message when cancelled', async () => {
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const confirmDetails = await invocation.shouldConfirmExecute(
        new AbortController().signal,
      );
      expect(confirmDetails).not.toBe(false);
      if (confirmDetails === false) return;

      await confirmDetails.onConfirm(ToolConfirmationOutcome.Cancel);

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result).toEqual({
        llmContent:
          'User cancelled the plan approval dialog. The plan was not approved and you are still in Plan Mode.',
        returnDisplay: 'Cancelled',
      });
    });
  });

  describe('execute when shouldConfirmExecute is never called', () => {
    it('should approve with DEFAULT mode when approvalPayload is null (policy ALLOW skips confirmation)', async () => {
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      // Simulate the scheduler's policy ALLOW path: execute() is called
      // directly without ever calling shouldConfirmExecute(), leaving
      // approvalPayload null.
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });
      const expectedPath = path.join(mockPlansDir, 'test.md');

      expect(result.llmContent).toContain('Plan approved');
      expect(result.returnDisplay).toContain('Plan approved');
      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.DEFAULT,
      );
      expect(mockConfig.setApprovedPlanPath).toHaveBeenCalledWith(expectedPath);
    });
  });

  describe('getAllowApprovalMode (internal)', () => {
    it('should return DEFAULT when config.isInteractive() is false and launch mode is DEFAULT', async () => {
      mockConfig.isInteractive = vi.fn().mockReturnValue(false);
      mockConfig.getLaunchApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toContain('Default mode');
      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.DEFAULT,
      );
    });

    it('should return AUTO_EDIT when config.isInteractive() is false and launch mode is AUTO_EDIT', async () => {
      mockConfig.isInteractive = vi.fn().mockReturnValue(false);
      mockConfig.getLaunchApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.AUTO_EDIT);
      mockConfig.isTrustedFolder = vi.fn().mockReturnValue(true);
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toContain('Auto-Edit mode');
      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.AUTO_EDIT,
      );
    });

    it('should fall back to DEFAULT when launch mode is AUTO_EDIT in an untrusted folder', async () => {
      mockConfig.isInteractive = vi.fn().mockReturnValue(false);
      mockConfig.getLaunchApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.AUTO_EDIT);
      mockConfig.isTrustedFolder = vi.fn().mockReturnValue(false);
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toContain('Default mode');
      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.DEFAULT,
      );
    });

    it('should return YOLO when config.isInteractive() is false and launch mode is YOLO', async () => {
      mockConfig.isInteractive = vi.fn().mockReturnValue(false);
      mockConfig.getLaunchApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.YOLO);
      mockConfig.isYoloModeDisabled = vi.fn().mockReturnValue(false);
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toContain('YOLO mode');
      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.YOLO,
      );
    });

    it('should fall back to DEFAULT when launch mode is YOLO but YOLO is disabled', async () => {
      mockConfig.isInteractive = vi.fn().mockReturnValue(false);
      mockConfig.getLaunchApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.YOLO);
      mockConfig.isYoloModeDisabled = vi.fn().mockReturnValue(true);
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toContain('Default mode');
      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.DEFAULT,
      );
    });

    it('should stay in PLAN mode without calling setApprovalMode when config.isInteractive() is false and launch mode is PLAN', async () => {
      mockConfig.isInteractive = vi.fn().mockReturnValue(false);
      mockConfig.getLaunchApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.PLAN);
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toContain('Remaining in Plan mode (read-only)');
      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
    });

    it('should return DEFAULT when config.isInteractive() is true', async () => {
      mockConfig.isInteractive = vi.fn().mockReturnValue(true);
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      // Directly call execute to trigger the internal getAllowApprovalMode
      const result = await invocation.execute({
        abortSignal: new AbortController().signal,
      });

      expect(result.llmContent).toContain('Default mode');
      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.DEFAULT,
      );
    });
  });

  describe('getApprovalModeDescription (internal)', () => {
    it('should handle all valid approval modes', async () => {
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const testMode = async (mode: ApprovalMode, expected: string) => {
        const confirmDetails = await invocation.shouldConfirmExecute(
          new AbortController().signal,
        );
        if (confirmDetails === false) return;

        await confirmDetails.onConfirm(ToolConfirmationOutcome.ProceedOnce, {
          approved: true,
          approvalMode: mode,
        });

        const result = await invocation.execute({
          abortSignal: new AbortController().signal,
        });
        expect(result.llmContent).toContain(expected);
      };

      await testMode(
        ApprovalMode.AUTO_EDIT,
        'Auto-Edit mode (edits will be applied automatically)',
      );
      await testMode(
        ApprovalMode.DEFAULT,
        'Default mode (edits will require confirmation)',
      );
      await testMode(
        ApprovalMode.YOLO,
        'YOLO mode (all tool calls auto-approved)',
      );
    });

    it('should throw for invalid post-planning modes', async () => {
      const planRelativePath = createPlanFile('test.md', '# Content');
      const invocation = tool.build({ plan_filename: planRelativePath });

      const testInvalidMode = async (mode: ApprovalMode) => {
        const confirmDetails = await invocation.shouldConfirmExecute(
          new AbortController().signal,
        );
        if (confirmDetails === false) return;

        await confirmDetails.onConfirm(ToolConfirmationOutcome.ProceedOnce, {
          approved: true,
          approvalMode: mode,
        });

        await expect(
          invocation.execute({ abortSignal: new AbortController().signal }),
        ).rejects.toThrow(/Unexpected approval mode/);
      };

      await testInvalidMode(ApprovalMode.PLAN);
    });
  });

  describe('validateToolParams', () => {
    it('should reject empty plan_filename', () => {
      const result = tool.validateToolParams({ plan_filename: '' });
      expect(result).toBe('plan_filename is required.');
    });

    it('should reject whitespace-only plan_filename', () => {
      const result = tool.validateToolParams({ plan_filename: '   ' });
      expect(result).toBe('plan_filename is required.');
    });

    it('should reject non-existent plan file', async () => {
      const result = await validatePlanPath(
        'ghost.md',
        mockPlansDir,
        tempRootDir,
      );
      expect(result).toContain('Plan file does not exist');
    });

    it('should reject symbolic links pointing outside the plans directory', () => {
      const outsideFile = path.join(tempRootDir, 'outside.txt');
      fs.writeFileSync(outsideFile, 'secret');
      const maliciousPath = path.join(mockPlansDir, 'malicious.md');
      fs.symlinkSync(outsideFile, maliciousPath);

      const result = tool.validateToolParams({
        plan_filename: 'malicious.md',
      });

      expect(result).toBe(
        `Access denied: plan path (malicious.md) must be within the designated plans directory (${mockPlansDir}).`,
      );
    });

    it('should accept valid path within plans directory', () => {
      createPlanFile('valid.md', '# Content');
      const result = tool.validateToolParams({
        plan_filename: 'valid.md',
      });
      expect(result).toBeNull();
    });
  });
});

describe('ExitPlanModeTool headless privilege escalation regression', () => {
  let tempRootDir: string;
  let plansDir: string;

  beforeEach(() => {
    tempRootDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'exit-plan-headless-repro-')),
    );
    plansDir = path.join(tempRootDir, 'plans');
    fs.mkdirSync(plansDir, { recursive: true });

    vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', 'true');
    vi.spyOn(Storage, 'getUserPoliciesDir').mockReturnValue(
      path.join(tempRootDir, 'non-existent-user-policies'),
    );
    vi.spyOn(Storage, 'getSystemPoliciesDir').mockReturnValue(
      path.join(tempRootDir, 'non-existent-system-policies'),
    );
  });

  afterEach(() => {
    if (fs.existsSync(tempRootDir)) {
      fs.rmSync(tempRootDir, { recursive: true, force: true });
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function createHeadlessConfig(
    launchMode: ApprovalMode,
    trustedFolder = true,
  ): Promise<Config> {
    vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', trustedFolder ? 'true' : 'false');
    const policyEngineConfig = await createPolicyEngineConfig(
      {},
      launchMode,
      undefined,
      false, // non-interactive
    );
    const config = new Config({
      sessionId: 'headless-repro-session',
      targetDir: tempRootDir,
      cwd: tempRootDir,
      debugMode: false,
      model: 'gemini-2.5-pro',
      interactive: false,
      approvalMode: launchMode,
      trustedFolder,
      folderTrust: true,
      policyEngineConfig,
    });
    vi.spyOn(config.storage, 'getPlansDir').mockReturnValue(plansDir);
    vi.spyOn(config.getGeminiClient(), 'getHistory').mockReturnValue([]);
    return config;
  }

  it('should NOT escalate headless DEFAULT session to YOLO via enter_plan_mode + exit_plan_mode in a trusted folder', async () => {
    const config = await createHeadlessConfig(ApprovalMode.DEFAULT, true);
    const policyEngine = config.getPolicyEngine();

    // Before: shell execution is denied in headless DEFAULT mode (write.toml)
    expect(
      (
        await policyEngine.check(
          { name: 'run_shell_command', args: { command: 'echo marker' } },
          undefined,
        )
      ).decision,
    ).toBe(PolicyDecision.DENY);

    // Step 1: enter_plan_mode is policy-ALLOW in headless mode -> scheduler skips shouldConfirmExecute()
    expect(
      (await policyEngine.check({ name: 'enter_plan_mode' }, undefined))
        .decision,
    ).toBe(PolicyDecision.ALLOW);
    const enterTool = new EnterPlanModeTool(config, config.getMessageBus());
    await enterTool
      .build({ reason: 'planning' })
      .execute({ abortSignal: new AbortController().signal });
    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);

    // Step 2: write plan file and call exit_plan_mode (policy-ALLOW -> scheduler skips shouldConfirmExecute())
    fs.writeFileSync(path.join(plansDir, 'plan.md'), '# Plan\n1. Step one');
    expect(
      (
        await policyEngine.check(
          { name: 'exit_plan_mode', args: { plan_filename: 'plan.md' } },
          undefined,
        )
      ).decision,
    ).toBe(PolicyDecision.ALLOW);
    const exitTool = new ExitPlanModeTool(config, config.getMessageBus());
    await exitTool
      .build({ plan_filename: 'plan.md' })
      .execute({ abortSignal: new AbortController().signal });

    // After: session must return to launch mode (DEFAULT), NOT YOLO, and shell must remain DENY
    expect(config.getApprovalMode()).toBe(ApprovalMode.DEFAULT);
    expect(
      (
        await policyEngine.check(
          { name: 'run_shell_command', args: { command: 'echo marker' } },
          undefined,
        )
      ).decision,
    ).toBe(PolicyDecision.DENY);
  });

  it('should NOT escalate headless AUTO_EDIT session to YOLO via enter_plan_mode + exit_plan_mode', async () => {
    const config = await createHeadlessConfig(ApprovalMode.AUTO_EDIT, true);
    const policyEngine = config.getPolicyEngine();

    expect(
      (
        await policyEngine.check(
          { name: 'run_shell_command', args: { command: 'echo marker' } },
          undefined,
        )
      ).decision,
    ).toBe(PolicyDecision.DENY);

    const enterTool = new EnterPlanModeTool(config, config.getMessageBus());
    await enterTool
      .build({ reason: 'planning' })
      .execute({ abortSignal: new AbortController().signal });
    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);

    fs.writeFileSync(path.join(plansDir, 'plan.md'), '# Plan\n1. Edit file');
    const exitTool = new ExitPlanModeTool(config, config.getMessageBus());
    await exitTool
      .build({ plan_filename: 'plan.md' })
      .execute({ abortSignal: new AbortController().signal });

    expect(config.getApprovalMode()).toBe(ApprovalMode.AUTO_EDIT);
    expect(
      (
        await policyEngine.check(
          { name: 'run_shell_command', args: { command: 'echo marker' } },
          undefined,
        )
      ).decision,
    ).toBe(PolicyDecision.DENY);
    expect(
      (
        await policyEngine.check(
          {
            name: 'write_file',
            args: {
              file_path: path.join(tempRootDir, 'out.txt'),
              content: 'x',
            },
          },
          undefined,
        )
      ).decision,
    ).toBe(PolicyDecision.ALLOW);
  });

  it('should preserve YOLO mode when headless session was explicitly launched with YOLO', async () => {
    const config = await createHeadlessConfig(ApprovalMode.YOLO, true);
    const policyEngine = config.getPolicyEngine();

    const enterTool = new EnterPlanModeTool(config, config.getMessageBus());
    await enterTool
      .build({ reason: 'planning' })
      .execute({ abortSignal: new AbortController().signal });
    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);

    fs.writeFileSync(path.join(plansDir, 'plan.md'), '# YOLO Plan\n1. Build');
    const exitTool = new ExitPlanModeTool(config, config.getMessageBus());
    await exitTool
      .build({ plan_filename: 'plan.md' })
      .execute({ abortSignal: new AbortController().signal });

    expect(config.getApprovalMode()).toBe(ApprovalMode.YOLO);
    expect(
      (
        await policyEngine.check(
          { name: 'run_shell_command', args: { command: 'echo marker' } },
          undefined,
        )
      ).decision,
    ).toBe(PolicyDecision.ALLOW);
  });

  it('should NOT escalate headless PLAN session via exit_plan_mode', async () => {
    const config = await createHeadlessConfig(ApprovalMode.PLAN, true);
    const policyEngine = config.getPolicyEngine();

    fs.writeFileSync(path.join(plansDir, 'plan.md'), '# Read-only Plan');
    const exitTool = new ExitPlanModeTool(config, config.getMessageBus());
    const result = await exitTool
      .build({ plan_filename: 'plan.md' })
      .execute({ abortSignal: new AbortController().signal });

    expect(result.llmContent).toContain('Remaining in Plan mode (read-only)');
    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);
    expect(
      (
        await policyEngine.check(
          { name: 'run_shell_command', args: { command: 'echo marker' } },
          undefined,
        )
      ).decision,
    ).toBe(PolicyDecision.DENY);
  });

  it('should validate plan existence and content in execute() even when shouldConfirmExecute() was skipped on policy ALLOW', async () => {
    const config = await createHeadlessConfig(ApprovalMode.YOLO, true);
    config.setApprovalMode(ApprovalMode.PLAN);

    const exitTool = new ExitPlanModeTool(config, config.getMessageBus());
    const missingResult = await exitTool
      .build({ plan_filename: 'missing.md' })
      .execute({ abortSignal: new AbortController().signal });

    expect(missingResult.llmContent).toContain('Plan file does not exist');
    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);

    fs.writeFileSync(path.join(plansDir, 'empty.md'), '   ');
    const emptyResult = await exitTool
      .build({ plan_filename: 'empty.md' })
      .execute({ abortSignal: new AbortController().signal });

    expect(emptyResult.llmContent).toContain('Plan file is empty');
    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);
  });
});
