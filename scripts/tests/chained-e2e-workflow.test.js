/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { load } from 'js-yaml';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const WORKFLOW_DIR = resolve(CURRENT_DIR, '../../.github/workflows');

function loadWorkflow(filename) {
  const raw = readFileSync(join(WORKFLOW_DIR, filename), 'utf8');
  return { raw, parsed: load(raw) };
}

function runShellWithEnv(script, env) {
  const tempDir = mkdtempSync(join(tmpdir(), 'workflow-shell-test-'));
  const outputFile = join(tempDir, 'github_output');
  try {
    writeFileSync(outputFile, '', 'utf8');
    execFileSync(
      'bash',
      ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script],
      {
        cwd: tempDir,
        env: {
          PATH: process.env.PATH,
          GITHUB_OUTPUT: outputFile,
          GITHUB_REPOSITORY: 'google-gemini/gemini-cli',
          GITHUB_SHA: 'b'.repeat(40),
          ...env,
        },
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 10000,
      },
    );
    return {
      success: true,
      output: readFileSync(outputFile, 'utf8'),
    };
  } catch (error) {
    if (error?.code === 'ETIMEDOUT' || typeof error?.status !== 'number') {
      throw error;
    }
    return {
      success: false,
      stderr: error.stderr || '',
      output: readFileSync(outputFile, 'utf8'),
    };
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
    } catch (cleanupError) {
      console.warn(
        `Failed to clean up temporary directory ${tempDir}:`,
        cleanupError,
      );
    }
  }
}

async function runGithubScript(script, env) {
  const outputs = {};
  const failures = [];
  const require = createRequire(import.meta.url);
  const core = {
    setOutput: (k, v) => {
      outputs[k] = v;
    },
    setFailed: (msg) => {
      failures.push(msg);
    },
  };
  // Intentionally expose only `core` and `require` (plus standard Node globals
  // and isolated `process.env`) and omit empty `{}` stubs for `github`/`context`/
  // `glob`/`io`/`exec`: if a workflow script starts reading `context` or `github` without
  // explicit test mocks, `ReferenceError` fails loudly rather than silently returning
  // `undefined` and letting negative `failures` assertions pass for the wrong reason.
  // Also let vm.runInNewContext and script execution errors propagate to Vitest with
  // full stack traces: `failures` only records explicit `core.setFailed(...)` calls.
  const fn = vm.runInNewContext(`(async (core, require) => {\n${script}\n})`, {
    process: { env: { ...env } },
    Buffer,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  await fn(core, require);
  return { outputs, failures };
}

describe('chained_e2e and trigger_e2e workflow validation', () => {
  it('gates workflow_run jobs on success conclusion and scopes merge_queue_skipper to merge_group', () => {
    const { parsed } = loadWorkflow('chained_e2e.yml');
    expect(String(parsed.jobs.merge_queue_skipper.if || '')).toBe(
      "github.repository == 'google-gemini/gemini-cli' && github.event_name == 'merge_group'",
    );
    for (const jobName of ['download_repo_name', 'parse_run_context']) {
      const cond = String(parsed.jobs[jobName].if || '');
      expect(cond).toContain(
        "github.event.workflow_run.conclusion == 'success'",
      );
    }
    const downloadCond = String(parsed.jobs.download_repo_name.if || '');
    expect(downloadCond).toContain(
      "github.event.workflow_run.event == 'pull_request'",
    );
    expect(downloadCond).toContain(
      "github.event.workflow_run.event == 'workflow_dispatch'",
    );
    expect(downloadCond).toContain(
      'github.event.workflow_run.head_repository.full_name == github.repository',
    );
    expect(downloadCond).toContain(
      'github.event.workflow_run.head_repository.id',
    );
    expect(downloadCond).toContain('github.repository_id');
  });

  it('omits always() from parse_run_context and all downstream jobs', () => {
    const { parsed } = loadWorkflow('chained_e2e.yml');
    for (const [jobName, job] of Object.entries(parsed.jobs)) {
      const jobIf = String(job.if || '');
      expect(jobIf, `job ${jobName} must not use always()`).not.toContain(
        'always()',
      );
      for (const step of job.steps || []) {
        const stepIf = String(step.if || '');
        expect(
          stepIf,
          `step ${step.name || step.id} in ${jobName} must not use always()`,
        ).not.toContain('always()');
      }
    }

    for (const jobName of [
      'fork_approval',
      'set_pending_status',
      'e2e_linux',
      'e2e_mac',
      'e2e_windows',
      'evals',
      'e2e',
      'set_workflow_status',
    ]) {
      const job = parsed.jobs[jobName];
      expect(job.needs).toContain('parse_run_context');
      expect(String(job.if)).toContain(
        "needs.parse_run_context.result == 'success'",
      );
      expect(String(job.if)).toContain('!cancelled()');
    }
  });

  it('gates external fork runs behind the eval-gate environment before checkout or token use', () => {
    const { parsed } = loadWorkflow('chained_e2e.yml');
    const approvalJob = parsed.jobs.fork_approval;
    expect(approvalJob).toBeDefined();
    expect(approvalJob.environment).toBe('eval-gate');
    expect(approvalJob.needs).toContain('parse_run_context');
    expect(String(approvalJob.if)).toContain(
      "needs.parse_run_context.outputs.is_fork == 'true'",
    );

    for (const jobName of [
      'e2e_linux',
      'e2e_mac',
      'e2e_windows',
      'evals',
      'e2e',
    ]) {
      const job = parsed.jobs[jobName];
      expect(job.needs).toContain('fork_approval');
      const jobIf = String(job.if || '');
      expect(jobIf).toContain(
        "needs.parse_run_context.outputs.is_fork == 'false' && needs.fork_approval.result == 'skipped'",
      );
      expect(jobIf).toContain(
        "needs.parse_run_context.outputs.is_fork == 'true' && needs.fork_approval.result == 'success'",
      );
    }

    const pendingStatusJob = parsed.jobs.set_pending_status;
    expect(pendingStatusJob.steps[0].with.token).toBe(
      '${{ secrets.GITHUB_TOKEN }}',
    );
    expect(String(pendingStatusJob.steps[0].with.description)).toContain(
      "needs.parse_run_context.outputs.is_fork == 'true'",
    );
    expect(String(pendingStatusJob.steps[0].with.description)).toContain(
      'eval-gate',
    );

    const statusJob = parsed.jobs.set_workflow_status;
    expect(statusJob.needs).toContain('merge_queue_skipper');
    expect(statusJob.needs).toContain('fork_approval');
    expect(String(statusJob.if)).toContain(
      "needs.fork_approval.result == 'failure'",
    );
    const statusStep = statusJob.steps[0];
    expect(String(statusStep.with.status)).toContain(
      "needs.fork_approval.result == 'failure'",
    );
    expect(String(statusStep.with.status)).toContain(
      "needs.e2e.result == 'skipped' && needs.merge_queue_skipper.result == 'success' && needs.merge_queue_skipper.outputs.skip == 'true' && 'success'",
    );
    expect(String(statusStep.with.status)).toContain(
      "(needs.e2e.result == 'success' && 'success') || 'failure'",
    );
  });

  it('avoids workflow_run.head_sha fallback and validates REPO, SHA, and IS_FORK', () => {
    const { parsed } = loadWorkflow('chained_e2e.yml');
    const parseJob = parsed.jobs.parse_run_context;
    expect(parseJob.outputs.is_fork).toBe(
      '${{ steps.set_context.outputs.IS_FORK }}',
    );
    const setContextStep = parseJob.steps.find((s) => s.id === 'set_context');
    expect(setContextStep).toBeDefined();

    const envStr = JSON.stringify(setContextStep.env || {});
    expect(envStr).not.toContain('workflow_run.head_sha');
    expect(String(setContextStep.run)).toContain('-n "$GITHUB_REPOSITORY_ID"');

    if (process.platform !== 'win32') {
      const validSha = 'a'.repeat(40);
      const pushRes = runShellWithEnv(setContextStep.run, {
        EVENT_NAME: 'push',
        ARTIFACT_REPO: '',
        ARTIFACT_SHA: '',
        WORKFLOW_RUN_EVENT: '',
        WORKFLOW_RUN_HEAD_REPO: '',
        WORKFLOW_RUN_HEAD_REPO_ID: '',
        GITHUB_REPOSITORY_ID: '100',
        INPUT_REPO: '',
        INPUT_SHA: '',
        PUSH_REPO: 'google-gemini/gemini-cli',
        PUSH_SHA: validSha,
      });
      expect(pushRes.success).toBe(true);
      expect(pushRes.output).toBe(
        `REPO=google-gemini/gemini-cli\nSHA=${validSha}\nIS_FORK=false\n`,
      );

      // Same-repo pull_request workflow_run sets IS_FORK=false
      const sameRepoPrRes = runShellWithEnv(setContextStep.run, {
        EVENT_NAME: 'workflow_run',
        ARTIFACT_REPO: 'google-gemini/gemini-cli',
        ARTIFACT_SHA: validSha,
        WORKFLOW_RUN_EVENT: 'pull_request',
        WORKFLOW_RUN_HEAD_REPO: 'google-gemini/gemini-cli',
        WORKFLOW_RUN_HEAD_REPO_ID: '100',
        GITHUB_REPOSITORY_ID: '100',
        INPUT_REPO: '',
        INPUT_SHA: '',
        PUSH_REPO: 'google-gemini/gemini-cli',
        PUSH_SHA: 'b'.repeat(40),
      });
      expect(sameRepoPrRes.success).toBe(true);
      expect(sameRepoPrRes.output).toBe(
        `REPO=google-gemini/gemini-cli\nSHA=${validSha}\nIS_FORK=false\n`,
      );

      // Empty repository IDs must not falsely classify workflow_run as IS_FORK=false
      const emptyRepoIdRes = runShellWithEnv(setContextStep.run, {
        EVENT_NAME: 'workflow_run',
        ARTIFACT_REPO: 'google-gemini/gemini-cli',
        ARTIFACT_SHA: validSha,
        WORKFLOW_RUN_EVENT: 'pull_request',
        WORKFLOW_RUN_HEAD_REPO: 'google-gemini/gemini-cli',
        WORKFLOW_RUN_HEAD_REPO_ID: '',
        GITHUB_REPOSITORY_ID: '',
        INPUT_REPO: '',
        INPUT_SHA: '',
        PUSH_REPO: 'google-gemini/gemini-cli',
        PUSH_SHA: 'b'.repeat(40),
      });
      expect(emptyRepoIdRes.success).toBe(true);
      expect(emptyRepoIdRes.output).toBe(
        `REPO=google-gemini/gemini-cli\nSHA=${validSha}\nIS_FORK=true\n`,
      );

      // External fork PR workflow_run with matching head_repository sets IS_FORK=true
      const forkPrRes = runShellWithEnv(setContextStep.run, {
        EVENT_NAME: 'workflow_run',
        ARTIFACT_REPO: 'contributor/gemini-cli',
        ARTIFACT_SHA: validSha,
        WORKFLOW_RUN_EVENT: 'pull_request',
        WORKFLOW_RUN_HEAD_REPO: 'contributor/gemini-cli',
        WORKFLOW_RUN_HEAD_REPO_ID: '200',
        GITHUB_REPOSITORY_ID: '100',
        INPUT_REPO: '',
        INPUT_SHA: '',
        PUSH_REPO: 'google-gemini/gemini-cli',
        PUSH_SHA: 'b'.repeat(40),
      });
      expect(forkPrRes.success).toBe(true);
      expect(forkPrRes.output).toBe(
        `REPO=contributor/gemini-cli\nSHA=${validSha}\nIS_FORK=true\n`,
      );

      // Missing artifact output on workflow_run must fail without fallback
      const missingArtifactRes = runShellWithEnv(setContextStep.run, {
        EVENT_NAME: 'workflow_run',
        ARTIFACT_REPO: '',
        ARTIFACT_SHA: '',
        WORKFLOW_RUN_EVENT: 'pull_request',
        WORKFLOW_RUN_HEAD_REPO: 'other-owner/gemini-cli',
        WORKFLOW_RUN_HEAD_REPO_ID: '200',
        GITHUB_REPOSITORY_ID: '100',
        INPUT_REPO: '',
        INPUT_SHA: '',
        PUSH_REPO: 'google-gemini/gemini-cli',
        PUSH_SHA: validSha,
      });
      expect(missingArtifactRes.success).toBe(false);
      expect(missingArtifactRes.output).toBe('');

      // Mismatched artifact repository against workflow_run.head_repository must fail
      const mismatchedRepoRes = runShellWithEnv(setContextStep.run, {
        EVENT_NAME: 'workflow_run',
        ARTIFACT_REPO: 'google-gemini/gemini-cli',
        ARTIFACT_SHA: validSha,
        WORKFLOW_RUN_EVENT: 'pull_request',
        WORKFLOW_RUN_HEAD_REPO: 'other-owner/gemini-cli',
        WORKFLOW_RUN_HEAD_REPO_ID: '200',
        GITHUB_REPOSITORY_ID: '100',
        INPUT_REPO: '',
        INPUT_SHA: '',
        PUSH_REPO: 'google-gemini/gemini-cli',
        PUSH_SHA: validSha,
      });
      expect(mismatchedRepoRes.success).toBe(false);
      expect(mismatchedRepoRes.output).toBe('');

      // Multiline SHA input must fail validation
      const multilineShaRes = runShellWithEnv(setContextStep.run, {
        EVENT_NAME: 'workflow_run',
        ARTIFACT_REPO: 'google-gemini/gemini-cli',
        ARTIFACT_SHA: `${validSha}\nEXTRA_VAR=1`,
        WORKFLOW_RUN_EVENT: 'pull_request',
        WORKFLOW_RUN_HEAD_REPO: 'google-gemini/gemini-cli',
        WORKFLOW_RUN_HEAD_REPO_ID: '100',
        GITHUB_REPOSITORY_ID: '100',
        INPUT_REPO: '',
        INPUT_SHA: '',
        PUSH_REPO: 'google-gemini/gemini-cli',
        PUSH_SHA: validSha,
      });
      expect(multilineShaRes.success).toBe(false);
      expect(multilineShaRes.output).toBe('');

      // Unexpected workflow_run.event must fail in parse_run_context
      const unexpectedEventRes = runShellWithEnv(setContextStep.run, {
        EVENT_NAME: 'workflow_run',
        ARTIFACT_REPO: 'google-gemini/gemini-cli',
        ARTIFACT_SHA: validSha,
        WORKFLOW_RUN_EVENT: 'push',
        WORKFLOW_RUN_HEAD_REPO: 'google-gemini/gemini-cli',
        WORKFLOW_RUN_HEAD_REPO_ID: '100',
        GITHUB_REPOSITORY_ID: '100',
        INPUT_REPO: '',
        INPUT_SHA: '',
        PUSH_REPO: 'google-gemini/gemini-cli',
        PUSH_SHA: validSha,
      });
      expect(unexpectedEventRes.success).toBe(false);
      expect(unexpectedEventRes.output).toBe('');
    }
  });

  it('validates artifact provenance and eliminates inline template interpolation', async () => {
    for (const filename of ['chained_e2e.yml', 'trigger_e2e.yml']) {
      const { parsed } = loadWorkflow(filename);
      for (const [jobName, job] of Object.entries(parsed.jobs)) {
        for (const step of job.steps || []) {
          if (typeof step.run === 'string') {
            expect(
              step.run,
              `${filename} ${jobName} run must not interpolate \${{ }}`,
            ).not.toMatch(/\$\{\{/);
          }
          if (step.with && typeof step.with.script === 'string') {
            expect(
              step.with.script,
              `${filename} ${jobName} github-script must not interpolate \${{ }}`,
            ).not.toMatch(/\$\{\{/);
          }
        }
      }
    }

    const { parsed: chained } = loadWorkflow('chained_e2e.yml');
    const downloadJob = chained.jobs.download_repo_name;
    expect(String(downloadJob.if)).toContain(
      "github.event_name == 'workflow_run'",
    );
    const outputStep = downloadJob.steps.find(
      (s) => s.id === 'output-repo-name',
    );
    expect(outputStep).toBeDefined();

    const tempRunnerDir = mkdtempSync(join(tmpdir(), 'artifact-script-test-'));
    try {
      const artifactsDir = join(tempRunnerDir, 'artifacts');
      mkdirSync(artifactsDir, { recursive: true });
      const validSha = 'c'.repeat(40);

      // Missing files fail
      const missingRes = await runGithubScript(outputStep.with.script, {
        RUNNER_TEMP_DIR: tempRunnerDir,
        EXPECTED_REPO: 'google-gemini/gemini-cli',
        WORKFLOW_RUN_EVENT: 'pull_request',
        WORKFLOW_RUN_HEAD_REPO: 'contributor/gemini-cli',
        WORKFLOW_RUN_HEAD_SHA: validSha,
      });
      expect(missingRes.failures.length).toBeGreaterThan(0);
      expect(missingRes.outputs).toEqual({});

      // Unexpected repo_name mismatching workflow_run.head_repository fails
      writeFileSync(
        join(artifactsDir, 'repo_name'),
        'external-org/gemini-cli\n',
      );
      writeFileSync(join(artifactsDir, 'head_sha'), `${validSha}\n`);
      const mismatchRepoRes = await runGithubScript(outputStep.with.script, {
        RUNNER_TEMP_DIR: tempRunnerDir,
        EXPECTED_REPO: 'google-gemini/gemini-cli',
        WORKFLOW_RUN_EVENT: 'pull_request',
        WORKFLOW_RUN_HEAD_REPO: 'contributor/gemini-cli',
        WORKFLOW_RUN_HEAD_SHA: validSha,
      });
      expect(mismatchRepoRes.failures.length).toBeGreaterThan(0);
      expect(mismatchRepoRes.outputs).toEqual({});

      // Mismatched pull_request head_sha fails
      writeFileSync(
        join(artifactsDir, 'repo_name'),
        'contributor/gemini-cli\n',
      );
      writeFileSync(join(artifactsDir, 'head_sha'), `${'d'.repeat(40)}\n`);
      const mismatchShaRes = await runGithubScript(outputStep.with.script, {
        RUNNER_TEMP_DIR: tempRunnerDir,
        EXPECTED_REPO: 'google-gemini/gemini-cli',
        WORKFLOW_RUN_EVENT: 'pull_request',
        WORKFLOW_RUN_HEAD_REPO: 'contributor/gemini-cli',
        WORKFLOW_RUN_HEAD_SHA: validSha,
      });
      expect(mismatchShaRes.failures.length).toBeGreaterThan(0);
      expect(mismatchShaRes.outputs).toEqual({});

      // Valid fork PR artifact matching workflow_run metadata succeeds
      writeFileSync(join(artifactsDir, 'head_sha'), `${validSha}\n`);
      const validForkRes = await runGithubScript(outputStep.with.script, {
        RUNNER_TEMP_DIR: tempRunnerDir,
        EXPECTED_REPO: 'google-gemini/gemini-cli',
        WORKFLOW_RUN_EVENT: 'pull_request',
        WORKFLOW_RUN_HEAD_REPO: 'contributor/gemini-cli',
        WORKFLOW_RUN_HEAD_SHA: validSha,
      });
      expect(validForkRes.failures).toEqual([]);
      expect(validForkRes.outputs).toEqual({
        repo_name: 'contributor/gemini-cli',
        head_sha: validSha,
      });

      // Oversized artifact file fails before reading into memory
      const repoArtifactPath = join(artifactsDir, 'repo_name');
      writeFileSync(repoArtifactPath, 'a'.repeat(257));
      const oversizedRes = await runGithubScript(outputStep.with.script, {
        RUNNER_TEMP_DIR: tempRunnerDir,
        EXPECTED_REPO: 'google-gemini/gemini-cli',
        WORKFLOW_RUN_EVENT: 'pull_request',
        WORKFLOW_RUN_HEAD_REPO: 'contributor/gemini-cli',
        WORKFLOW_RUN_HEAD_SHA: validSha,
      });
      expect(oversizedRes.failures.length).toBeGreaterThan(0);
      expect(oversizedRes.outputs).toEqual({});

      // Directory artifact fails non-file lstatSync check
      rmSync(repoArtifactPath, { recursive: true, force: true });
      mkdirSync(repoArtifactPath);
      const directoryArtifactRes = await runGithubScript(
        outputStep.with.script,
        {
          RUNNER_TEMP_DIR: tempRunnerDir,
          EXPECTED_REPO: 'google-gemini/gemini-cli',
          WORKFLOW_RUN_EVENT: 'pull_request',
          WORKFLOW_RUN_HEAD_REPO: 'contributor/gemini-cli',
          WORKFLOW_RUN_HEAD_SHA: validSha,
        },
      );
      expect(directoryArtifactRes.failures.length).toBeGreaterThan(0);
      expect(directoryArtifactRes.outputs).toEqual({});

      if (process.platform !== 'win32') {
        const symlinkTarget = join(tempRunnerDir, 'symlink-target');
        writeFileSync(symlinkTarget, 'contributor/gemini-cli\n');
        rmSync(repoArtifactPath, { recursive: true, force: true });
        symlinkSync(symlinkTarget, repoArtifactPath);
        const symlinkArtifactRes = await runGithubScript(
          outputStep.with.script,
          {
            RUNNER_TEMP_DIR: tempRunnerDir,
            EXPECTED_REPO: 'google-gemini/gemini-cli',
            WORKFLOW_RUN_EVENT: 'pull_request',
            WORKFLOW_RUN_HEAD_REPO: 'contributor/gemini-cli',
            WORKFLOW_RUN_HEAD_SHA: validSha,
          },
        );
        expect(symlinkArtifactRes.failures.length).toBeGreaterThan(0);
        expect(symlinkArtifactRes.outputs).toEqual({});
      }
    } finally {
      try {
        rmSync(tempRunnerDir, { recursive: true, force: true, maxRetries: 3 });
      } catch (cleanupError) {
        console.warn(
          `Failed to clean up temporary directory ${tempRunnerDir}:`,
          cleanupError,
        );
      }
    }

    const { parsed: trigger } = loadWorkflow('trigger_e2e.yml');
    expect(
      String(trigger.on.workflow_dispatch.inputs.repo_name.description),
    ).not.toContain('owner/repo');
    const saveStep = trigger.jobs.save_repo_name.steps[0];
    expect(saveStep).toBeDefined();
    if (process.platform !== 'win32') {
      const validSha = 'e'.repeat(40);
      const validPr = runShellWithEnv(saveStep.run, {
        EVENT_NAME: 'pull_request',
        INPUT_REPO: '',
        INPUT_SHA: '',
        PR_REPO: 'contributor/gemini-cli',
        PR_SHA: validSha,
      });
      expect(validPr.success).toBe(true);

      const badDispatchRepo = runShellWithEnv(saveStep.run, {
        EVENT_NAME: 'workflow_dispatch',
        INPUT_REPO: 'other-owner/gemini-cli',
        INPUT_SHA: validSha,
        PR_REPO: '',
        PR_SHA: '',
      });
      expect(badDispatchRepo.success).toBe(false);

      const badDispatchSha = runShellWithEnv(saveStep.run, {
        EVENT_NAME: 'workflow_dispatch',
        INPUT_REPO: 'google-gemini/gemini-cli',
        INPUT_SHA: `${validSha}\nEXTRA_VAR=1`,
        PR_REPO: '',
        PR_SHA: '',
      });
      expect(badDispatchSha.success).toBe(false);
    }
  });

  it('enforces least-privilege permissions without write-all or read-all', () => {
    const { parsed: chained } = loadWorkflow('chained_e2e.yml');
    expect(chained.permissions).toEqual({ contents: 'read' });
    for (const [jobName, job] of Object.entries(chained.jobs)) {
      expect(
        job.permissions,
        `${jobName} must not use write-all or read-all`,
      ).not.toBe('write-all');
      expect(
        job.permissions,
        `${jobName} must not use write-all or read-all`,
      ).not.toBe('read-all');
    }
    expect(chained.jobs.set_pending_status.permissions).toEqual({
      statuses: 'write',
    });
    expect(chained.jobs.set_workflow_status.permissions).toEqual({
      statuses: 'write',
    });

    const { parsed: trigger } = loadWorkflow('trigger_e2e.yml');
    expect(trigger.permissions).toEqual({});
  });

  it('scopes cache writes to push and merge_group runs', () => {
    const { parsed } = loadWorkflow('chained_e2e.yml');
    const linuxRunStep = parsed.jobs.e2e_linux.steps.find(
      (s) => s.name === 'Run E2E tests',
    );
    const buildFlags = String(linuxRunStep.env.BUILD_SANDBOX_FLAGS || '');
    expect(buildFlags).toContain("github.event_name == 'push'");
    expect(buildFlags).toContain("github.event_name == 'merge_group'");
    expect(buildFlags).toContain('--cache-to type=gha,mode=max');

    const winSetupNode = parsed.jobs.e2e_windows.steps.find((s) =>
      String(s.uses || '').startsWith('actions/setup-node@'),
    );
    expect(winSetupNode.with.cache).toBeUndefined();
  });

  it('isolates workflow_run concurrency groups by head_repository.id', () => {
    const { parsed } = loadWorkflow('chained_e2e.yml');
    expect(String(parsed.concurrency.group)).toContain(
      'github.event.workflow_run.head_repository.id',
    );
  });

  describe('runShellWithEnv temporary directory cleanup', () => {
    let isolatedTmp;

    beforeEach(() => {
      isolatedTmp = mkdtempSync(join(tmpdir(), 'shell-cleanup-check-'));
      vi.stubEnv('TMPDIR', isolatedTmp);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      const dirToRemove = isolatedTmp;
      isolatedTmp = undefined;
      if (dirToRemove) {
        try {
          rmSync(dirToRemove, { recursive: true, force: true, maxRetries: 3 });
        } catch (cleanupError) {
          console.warn(
            `Failed to clean up temporary directory ${dirToRemove}:`,
            cleanupError,
          );
        }
      }
    });

    it('cleans up temporary directories created by runShellWithEnv on success and failure', () => {
      expect(readdirSync(isolatedTmp)).toEqual([]);
      if (process.platform !== 'win32') {
        const okRes = runShellWithEnv('echo "VALUE=1" >> "$GITHUB_OUTPUT"', {});
        expect(okRes.success).toBe(true);
        expect(okRes.output).toBe('VALUE=1\n');
        expect(readdirSync(isolatedTmp)).toEqual([]);

        const failRes = runShellWithEnv('exit 1', {});
        expect(failRes.success).toBe(false);
        expect(readdirSync(isolatedTmp)).toEqual([]);

        const pipefailRes = runShellWithEnv('false | true', {});
        expect(pipefailRes.success).toBe(false);
        expect(readdirSync(isolatedTmp)).toEqual([]);
      }
    });
  });
});
