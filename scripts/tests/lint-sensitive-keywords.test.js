/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const LINT_SCRIPT = join(REPO_ROOT, 'scripts/lint.js');

// Model id that is not in the linter's allowlist, i.e. a real violation. It is
// assembled from two parts so that this test file does not itself contain a
// literal that the repository's own sensitive-keyword check would report on the
// pull request. The value at runtime is the same either way.
const VIOLATION = ['gemini', '9.1'].join('-');
// Model id that IS in the allowlist, used to prove the linter is running.
const ALLOWED = 'gemini-3.0';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function writeUnder(root, relativePath, content) {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/**
 * Creates a throwaway git repository that mimics a pull request:
 * - a real bare `origin` remote holding the base branch,
 * - a base commit that is pushed to `origin/main`,
 * - a second commit on top that is *not* pushed.
 *
 * `subjectPath` is the file that carries the sensitive keyword. Depending on
 * `mode` it is added, modified or deleted by the head commit.
 */
function createFixture(subjectPath, mode = 'added') {
  const root = mkdtempSync(join(tmpdir(), 'gemini-lint-sensitive-'));
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');

  git(root, ['init', '--quiet', '--bare', '--initial-branch=main', origin]);
  mkdirSync(work, { recursive: true });
  git(work, ['init', '--quiet', '--initial-branch=main']);
  git(work, ['config', 'user.name', 'Gemini CLI Test']);
  git(work, ['config', 'user.email', 'gemini-cli-test@example.invalid']);
  git(work, ['config', 'commit.gpgsign', 'false']);
  git(work, ['config', 'core.autocrlf', 'false']);
  git(work, ['remote', 'add', 'origin', origin]);

  // Base commit: pushed to origin/main.
  writeUnder(work, 'README.md', '# fixture\n');
  if (mode === 'modified' || mode === 'deleted') {
    writeUnder(work, subjectPath, `model id ${VIOLATION}\n`);
  }
  git(work, ['add', '--all']);
  git(work, ['commit', '--quiet', '-m', 'base']);
  git(work, ['push', '--quiet', '--set-upstream', 'origin', 'main']);

  // Head commit: not pushed, so it only shows up in the diff against main.
  writeUnder(work, 'docs/allowed.txt', `model id ${ALLOWED}\n`);
  if (mode === 'added') {
    writeUnder(work, subjectPath, `model id ${VIOLATION}\n`);
  } else if (mode === 'modified') {
    writeUnder(work, subjectPath, `model id ${VIOLATION} changed\n`);
  } else if (mode === 'deleted') {
    rmSync(join(work, subjectPath));
  }
  git(work, ['add', '--all']);
  git(work, ['commit', '--quiet', '-m', 'head']);

  return { root, work };
}

function runLinter(work, baseRef = 'main') {
  const result = spawnSync(
    process.execPath,
    [LINT_SCRIPT, '--sensitive-keywords'],
    {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_BASE_REF: baseRef },
    },
  );
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

describe('lint.js --sensitive-keywords', () => {
  it('reports a violation in an added file whose name contains non-ASCII characters', () => {
    const { root, work } = createFixture('docs/caf\u00e9-model.md');
    try {
      const result = runLinter(work);
      expect(result.stdout).toContain(`Found sensitive keyword "${VIOLATION}"`);
      expect(result.stdout).toContain('file=docs/caf\u00e9-model.md');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a violation in a modified file whose name contains non-ASCII characters', () => {
    const { root, work } = createFixture('docs/caf\u00e9-model.md', 'modified');
    try {
      const result = runLinter(work);
      expect(result.stdout).toContain(`Found sensitive keyword "${VIOLATION}"`);
      expect(result.stdout).toContain('file=docs/caf\u00e9-model.md');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a violation in a file whose name contains a space', () => {
    const { root, work } = createFixture('docs/with space-model.md');
    try {
      const result = runLinter(work);
      expect(result.stdout).toContain(`Found sensitive keyword "${VIOLATION}"`);
      expect(result.stdout).toContain('file=docs/with space-model.md');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a violation when the base ref cannot be fetched', () => {
    const { root, work } = createFixture('docs/caf\u00e9-model.md');
    try {
      const result = runLinter(work, 'no-such-ref-on-origin');
      expect(result.stdout).toContain('Falling back to diff against HEAD~1');
      expect(result.stdout).toContain(`Found sensitive keyword "${VIOLATION}"`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not report deleted files', () => {
    const { root, work } = createFixture('docs/caf\u00e9-model.md', 'deleted');
    try {
      const result = runLinter(work);
      expect(result.stdout).not.toContain(
        `Found sensitive keyword "${VIOLATION}"`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The remaining characters are illegal in Windows file names, so these cases
  // only run on POSIX file systems.
  const posixOnly = process.platform !== 'win32';

  it.skipIf(!posixOnly)(
    'reports a violation in a file whose name contains a tab',
    () => {
      const { root, work } = createFixture('docs/with\ttab-model.md');
      try {
        const result = runLinter(work);
        expect(result.stdout).toContain(
          `Found sensitive keyword "${VIOLATION}"`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!posixOnly)(
    'reports a violation in a file whose name contains a double quote',
    () => {
      const { root, work } = createFixture('docs/with"quote-model.md');
      try {
        const result = runLinter(work);
        expect(result.stdout).toContain(
          `Found sensitive keyword "${VIOLATION}"`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!posixOnly)(
    'reports a violation in a file whose name contains a backslash',
    () => {
      const { root, work } = createFixture('docs/with\\backslash-model.md');
      try {
        const result = runLinter(work);
        expect(result.stdout).toContain(
          `Found sensitive keyword "${VIOLATION}"`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!posixOnly)(
    'reports a violation in a file whose name contains a newline',
    () => {
      const { root, work } = createFixture('docs/with\nnewline-model.md');
      try {
        const result = runLinter(work);
        expect(result.stdout).toContain(
          `Found sensitive keyword "${VIOLATION}"`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
