/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = resolve(TEST_DIR, '..');
const REPO_ROOT = resolve(SCRIPTS_DIR, '..');
const NODE_MODULES_DIR = join(REPO_ROOT, 'node_modules');

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/**
 * Builds a minimal repository where the test executes the built CLI bundle
 * (`bundle/gemini.js`), mirroring how TestRig runs the bundle in evals.
 */
function createFixtureRepo(mainSource) {
  const repoDir = mkdtempSync(join(tmpdir(), 'run-regression-check-test-'));
  tempDirs.push(repoDir);

  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'config', 'commit.gpgsign', 'false');
  git(repoDir, 'config', 'user.name', 'Test');
  git(repoDir, 'config', 'user.email', 'test@example.invalid');

  mkdirSync(join(repoDir, 'scripts'));
  cpSync(
    join(SCRIPTS_DIR, 'run_regression_check.js'),
    join(repoDir, 'scripts', 'run_regression_check.js'),
  );
  cpSync(
    join(SCRIPTS_DIR, 'eval_utils.js'),
    join(repoDir, 'scripts', 'eval_utils.js'),
  );

  writeFileSync(
    join(repoDir, '.gitignore'),
    'bundle/\nevals/logs/\nnode_modules\n',
  );

  // `prepare` reuses the repo's installed dependencies instead of hitting the
  // network, and `build` writes the CLI stand-in that the eval executes.
  writeFileSync(
    join(repoDir, 'fixture.mjs'),
    [
      "import fs from 'node:fs';",
      '',
      'const action = process.argv[2];',
      "if (action === 'prepare') {",
      "  fs.symlinkSync(process.env.DEPS, 'node_modules', 'junction');",
      "} else if (action === 'build') {",
      "  fs.mkdirSync('bundle', { recursive: true });",
      "  fs.copyFileSync('source.js', 'bundle/gemini.js');",
      '} else {',
      '  throw new Error(`Unknown action: ${action}`);',
      '}',
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(repoDir, 'package.json'),
    JSON.stringify(
      {
        name: 'regression-check-fixture',
        version: '1.0.0',
        type: 'module',
        scripts: {
          prepare: 'node fixture.mjs prepare',
          build: 'node fixture.mjs build',
        },
      },
      null,
      2,
    ),
  );

  writeFileSync(
    join(repoDir, 'package-lock.json'),
    JSON.stringify(
      {
        name: 'regression-check-fixture',
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'regression-check-fixture', version: '1.0.0' },
        },
      },
      null,
      2,
    ),
  );

  mkdirSync(join(repoDir, 'evals'));
  writeFileSync(
    join(repoDir, 'evals', 'vitest.config.ts'),
    'export default {};\n',
  );
  writeFileSync(
    join(repoDir, 'evals', 'color.test.js'),
    [
      "import { test, expect } from 'vitest';",
      "import { execFileSync } from 'node:child_process';",
      "test('color', () => {",
      "  const output = execFileSync(process.execPath, ['bundle/gemini.js'], {",
      "    encoding: 'utf8',",
      '  }).trim();',
      "  expect(output).toBe('green');",
      '});',
      '',
    ].join('\n'),
  );

  writeFileSync(join(repoDir, 'source.js'), `console.log('${mainSource}');\n`);
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-q', '-m', 'main');

  return repoDir;
}

function switchToCandidate(repoDir, candidateSource) {
  git(repoDir, 'switch', '-q', '-c', 'candidate');
  writeFileSync(
    join(repoDir, 'source.js'),
    `console.log('${candidateSource}');\n`,
  );
  git(repoDir, 'commit', '-q', '-a', '-m', 'candidate');
}

function runRegressionCheck(repoDir) {
  const env = {
    ...process.env,
    DEPS: NODE_MODULES_DIR,
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith('VITEST')) {
      delete env[key];
    }
  }

  // Install dependencies (running the fixture's `prepare`) and build the
  // candidate's bundle, which is gitignored and therefore still present in the
  // working tree when the baseline is checked.
  execFileSync('npm', ['ci'], { cwd: repoDir, env, stdio: 'pipe' });
  execFileSync('npm', ['run', 'build'], { cwd: repoDir, env, stdio: 'pipe' });

  execFileSync(
    process.execPath,
    [
      'scripts/run_regression_check.js',
      'offline',
      'evals/color.test.js',
      '--test-pattern',
      'color',
    ],
    { cwd: repoDir, env, encoding: 'utf8', stdio: 'pipe' },
  );

  const report = JSON.parse(
    readFileSync(
      join(repoDir, 'evals', 'logs', 'pr_final_report.json'),
      'utf8',
    ),
  );
  return report.results['color'];
}

describe('run_regression_check baseline verification', () => {
  it('flags a regression when main passes with its own build but the PR fails', () => {
    const repoDir = createFixtureRepo('green');
    switchToCandidate(repoDir, 'red');

    const result = runRegressionCheck(repoDir);

    expect(result).toMatchObject({
      passed: 0,
      total: 3,
      status: 'regression',
    });
    expect(
      git(repoDir, 'worktree', 'list', '--porcelain').match(/worktree /g),
    ).toHaveLength(1);
  }, 120000);

  it('clears a failure as pre-existing when main also fails', () => {
    const repoDir = createFixtureRepo('red');
    switchToCandidate(repoDir, 'blue');

    const result = runRegressionCheck(repoDir);

    expect(result).toMatchObject({
      passed: 3,
      total: 3,
      status: 'pre-existing',
    });
    expect(
      git(repoDir, 'worktree', 'list', '--porcelain').match(/worktree /g),
    ).toHaveLength(1);
  }, 120000);
});
