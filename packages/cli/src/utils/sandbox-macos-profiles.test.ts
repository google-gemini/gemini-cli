/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { BUILTIN_SEATBELT_PROFILE_CONTENTS } from './sandboxBuiltinProfiles.js';

const utilsDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Returns every `allow` rule of a profile that grants a write operation
 * (`file-write*`, `file-write-data`, `file-write-create`, and so on), without
 * SBPL comments. Rules can span one or more lines, and the write operation can
 * follow other operations, as in `(allow file-read* file-write* ...)`.
 */
function getAllowWriteBlocks(profile: string): string {
  const rules = profile.replace(/;.*$/gm, '');
  const blocks: string[] = [];
  const ruleStart = /\(allow\b[^()]*?\bfile-write/g;
  let match: RegExpExecArray | null;
  while ((match = ruleStart.exec(rules)) !== null) {
    let depth = 0;
    let inString = false;
    let end = match.index;
    for (; end < rules.length; end++) {
      const char = rules[end];
      if (inString) {
        if (char === '\\') {
          end++;
        } else if (char === '"') {
          inString = false;
        }
      } else if (char === '"') {
        inString = true;
      } else if (char === '(') {
        depth++;
      } else if (char === ')' && --depth === 0) {
        break;
      }
    }
    blocks.push(rules.slice(match.index, end + 1));
    ruleStart.lastIndex = end + 1;
  }
  expect(blocks.length).toBeGreaterThan(0);
  return blocks.join('\n');
}

describe('getAllowWriteBlocks', () => {
  it('finds single-line, combined, and specific write rules', () => {
    const profile = [
      '(version 1)',
      '(allow file-read* (subpath "/usr"))',
      '(allow file-write-data (literal "/dev/null"))',
      '(allow file-read* file-write* (subpath "/tmp/a(b)"))',
      '(allow file-write-create',
      '    (subpath "/var/folders") ; trailing comment with "/.npm"',
      ')',
      '(deny file-write* (subpath "/etc"))',
    ].join('\n');

    const blocks = getAllowWriteBlocks(profile);

    expect(blocks).toContain('"/dev/null"');
    expect(blocks).toContain('"/tmp/a(b)"');
    expect(blocks).toContain('"/var/folders"');
    expect(blocks).not.toContain('"/usr"');
    expect(blocks).not.toContain('"/etc"');
    expect(blocks).not.toContain('"/.npm"');
  });
});

/**
 * Strip SBPL comments (`; ...` to end of line) so assertions run against the
 * actual sandbox rules rather than any keywords that happen to appear in the
 * explanatory comments.
 */
function readRules(profile: string): string {
  return readFileSync(path.join(utilsDir, profile), 'utf8')
    .split('\n')
    .map((line) => {
      const commentStart = line.indexOf(';');
      return commentStart === -1 ? line : line.slice(0, commentStart);
    })
    .join('\n');
}

const ALL_PROFILES = [
  'sandbox-macos-permissive-open.sb',
  'sandbox-macos-permissive-proxied.sb',
  'sandbox-macos-restrictive-open.sb',
  'sandbox-macos-restrictive-proxied.sb',
  'sandbox-macos-strict-open.sb',
  'sandbox-macos-strict-proxied.sb',
];

const PERMISSIVE_PROFILES = [
  'sandbox-macos-permissive-open.sb',
  'sandbox-macos-permissive-proxied.sb',
];

// FSEvents backs fs.watch directory watches on macOS. Without it, watchers fail
// asynchronously with EMFILE (https://github.com/google-gemini/gemini-cli/issues/28598).
const ALLOWS_FSEVENTS =
  /\(allow mach-lookup(?:\s*\(global-name "[^"]+"\))*\s*\(global-name "com\.apple\.FSEvents"\)/;

// These two profiles are the default macOS Seatbelt profiles, so the invariants
// below must never silently regress. Keep them deny-default and confirm the
// reviewed allow-list stays in place.
describe('macOS permissive Seatbelt profiles', () => {
  describe.each(PERMISSIVE_PROFILES)('%s', (profile) => {
    const rules = readRules(profile);

    it('uses a deny-default foundation', () => {
      expect(rules).toContain('(deny default)');
    });

    it('does not use an allow-default foundation', () => {
      expect(rules).not.toContain('(allow default)');
    });

    it('does not permit filesystem (un)mounts', () => {
      expect(rules).not.toMatch(/file-mount/);
      expect(rules).not.toMatch(/file-unmount/);
    });

    it('does not grant broad service lookups', () => {
      expect(rules).not.toMatch(/launchd/);
      expect(rules).not.toMatch(/launchservices/i);
    });

    it('allows binding local ports for dev/test servers', () => {
      expect(rules).toContain('(allow network-bind (local ip "*:*"))');
    });

    it('allows FSEvents so fs.watch-based file watchers keep working', () => {
      expect(rules).toMatch(ALLOWS_FSEVENTS);
    });
  });

  it('permissive-open keeps broad inbound and outbound network', () => {
    const rules = readRules('sandbox-macos-permissive-open.sb');
    expect(rules).toContain('(allow network-inbound (local ip "*:*"))');
    expect(rules).toMatch(/\(allow network-outbound\)/);
  });

  it('permissive-proxied confines outbound to the proxy', () => {
    const rules = readRules('sandbox-macos-permissive-proxied.sb');
    expect(rules).toContain(
      '(allow network-outbound (remote tcp "localhost:8877"))',
    );
    // Proxied mode must never grant unrestricted outbound network.
    expect(rules).not.toMatch(/\(allow network-outbound\)/);
  });
});

describe('macOS Seatbelt container runtime isolation', () => {
  describe.each(ALL_PROFILES)('%s', (profile) => {
    const rules = readRules(profile);

    it('denies access to Docker daemon sockets', () => {
      expect(rules).toContain('(literal "/var/run/docker.sock")');
      expect(rules).toContain('(literal "/private/var/run/docker.sock")');
      expect(rules).toContain(
        '(subpath (string-append (param "HOME_DIR") "/.docker/run"))',
      );
    });

    it('denies execution of container runtime binaries', () => {
      expect(rules).toContain('(literal "/usr/local/bin/docker")');
      expect(rules).toContain('(literal "/usr/bin/docker")');
      expect(rules).toContain('(literal "/opt/homebrew/bin/docker")');
      expect(rules).toContain('(literal "/opt/homebrew/bin/podman")');
      expect(rules).toContain('(literal "/opt/homebrew/bin/colima")');
    });

    it('denies Docker Mach/XPC service lookups', () => {
      expect(rules).toContain('(xpc-service-name-prefix "com.docker.")');
      expect(rules).toContain('(global-name-prefix "com.docker.")');
    });

    it('denies Docker POSIX shared memory', () => {
      expect(rules).toContain('(ipc-posix-name-prefix "docker")');
      expect(rules).toContain('(ipc-posix-name-prefix "com.docker.")');
    });
  });
});

describe('macOS Seatbelt Gemini configuration isolation', () => {
  describe.each(ALL_PROFILES)('%s', (profile) => {
    const rules = readRules(profile);

    it('does not allow writes to HOME_DIR/.gemini', () => {
      const allowWriteMatch = rules.match(/\(allow file-write\*[\s\S]*?\n\)/);
      expect(allowWriteMatch).not.toBeNull();
      expect(allowWriteMatch![0]).not.toContain(
        '(subpath (string-append (param "HOME_DIR") "/.gemini"))',
      );
    });

    it('does not allow writes to HOME_DIR/.npm', () => {
      expect(getAllowWriteBlocks(rules)).not.toContain('"/.npm"');
    });

    it('does not allow writes to HOME_DIR/.gitconfig', () => {
      expect(getAllowWriteBlocks(rules)).not.toContain('"/.gitconfig"');
    });

    it('denies writing to Gemini configuration directory and sensitive files', () => {
      expect(rules).toContain('(deny file-write*');
      expect(rules).toContain(
        '(subpath (string-append (param "HOME_DIR") "/.gemini"))',
      );
      expect(rules).toContain('(regex #"/trustedFolders\\.json$")');
      expect(rules).toContain('(regex #"/policy_integrity\\.json$")');
    });

    it('denies reading sensitive credential and environment files', () => {
      expect(rules).toContain(
        '(literal (string-append (param "HOME_DIR") "/.gemini/oauth_creds.json"))',
      );
      expect(rules).toContain(
        '(literal (string-append (param "HOME_DIR") "/.gemini/gemini-credentials.json"))',
      );
      expect(rules).toContain(
        '(literal (string-append (param "HOME_DIR") "/.gemini/mcp-oauth-tokens.json"))',
      );
      expect(rules).toContain(
        '(literal (string-append (param "HOME_DIR") "/.gemini/a2a-oauth-tokens.json"))',
      );
      expect(rules).toContain(
        '(literal (string-append (param "HOME_DIR") "/.gemini/google_accounts.json"))',
      );
      expect(rules).toContain(
        '(literal (string-append (param "HOME_DIR") "/.gemini/trusted_hooks.json"))',
      );
      expect(rules).toContain(
        '(literal (string-append (param "HOME_DIR") "/.gemini/trustedFolders.json"))',
      );
      expect(rules).toContain(
        '(literal (string-append (param "HOME_DIR") "/.gemini/policy_integrity.json"))',
      );
      expect(rules).toContain('(regex #"/google_accounts\\.json$")');
      expect(rules).toContain('(regex #"/trusted_hooks\\.json$")');
      expect(rules).toContain('(regex #"/trustedFolders\\.json$")');
      expect(rules).toContain('(regex #"/policy_integrity\\.json$")');
    });
  });
});

const RESTRICTIVE_AND_STRICT_PROFILES = [
  'sandbox-macos-restrictive-open.sb',
  'sandbox-macos-restrictive-proxied.sb',
  'sandbox-macos-strict-open.sb',
  'sandbox-macos-strict-proxied.sb',
];

describe('macOS Seatbelt non-sensitive configuration read access', () => {
  describe.each(RESTRICTIVE_AND_STRICT_PROFILES)('%s', (profile) => {
    const rules = readRules(profile);

    it('allows reading settings.json, keybindings.json, and theme.json configuration files', () => {
      expect(rules).toContain(
        '(literal (string-append (param "HOME_DIR") "/.gemini/settings.json"))',
      );
      expect(rules).toContain(
        '(literal (string-append (param "HOME_DIR") "/.gemini/keybindings.json"))',
      );
      expect(rules).toContain(
        '(literal (string-append (param "HOME_DIR") "/.gemini/theme.json"))',
      );
    });
  });
});

const STRICT_PROFILES = [
  'sandbox-macos-strict-open.sb',
  'sandbox-macos-strict-proxied.sb',
];

describe('macOS Seatbelt strict profile scoped read access', () => {
  describe.each(STRICT_PROFILES)('%s', (profile) => {
    const rules = readRules(profile);

    it('does not allow broad read access to ~/.gemini subpath', () => {
      const allowReadMatch = rules.match(/\(allow file-read\*[\s\S]*?\n\)/);
      expect(allowReadMatch).not.toBeNull();
      expect(allowReadMatch![0]).not.toContain(
        '(subpath (string-append (param "HOME_DIR") "/.gemini"))',
      );
    });
  });
});

describe('BUILTIN_SEATBELT_PROFILE_CONTENTS consistency', () => {
  const profileKeyMap: Record<string, string> = {
    'sandbox-macos-permissive-open.sb': 'permissive-open',
    'sandbox-macos-permissive-proxied.sb': 'permissive-proxied',
    'sandbox-macos-restrictive-open.sb': 'restrictive-open',
    'sandbox-macos-restrictive-proxied.sb': 'restrictive-proxied',
    'sandbox-macos-strict-open.sb': 'strict-open',
    'sandbox-macos-strict-proxied.sb': 'strict-proxied',
  };

  describe.each(Object.entries(profileKeyMap))(
    '%s matches embedded %s',
    (file, key) => {
      it('contains container isolation rules in embedded content', () => {
        const embeddedContent = BUILTIN_SEATBELT_PROFILE_CONTENTS[key];
        expect(embeddedContent).toBeDefined();
        expect(embeddedContent).toContain('(literal "/var/run/docker.sock")');
        expect(embeddedContent).toContain('(literal "/usr/local/bin/docker")');
        expect(embeddedContent).toContain(
          '(xpc-service-name-prefix "com.docker.")',
        );
      });

      it('contains Gemini config isolation and credential denial rules in embedded content', () => {
        const embeddedContent = BUILTIN_SEATBELT_PROFILE_CONTENTS[key];
        expect(embeddedContent).toBeDefined();
        expect(embeddedContent).toContain('(deny file-write*');
        expect(embeddedContent).toContain(
          '(subpath (string-append (param "HOME_DIR") "/.gemini"))',
        );
        expect(embeddedContent).toContain('(regex #"/trustedFolders\\.json$")');
        expect(embeddedContent).toContain(
          '(regex #"/policy_integrity\\.json$")',
        );
        expect(embeddedContent).toContain(
          '(literal (string-append (param "HOME_DIR") "/.gemini/oauth_creds.json"))',
        );
        expect(embeddedContent).toContain(
          '(literal (string-append (param "HOME_DIR") "/.gemini/google_accounts.json"))',
        );
        expect(embeddedContent).toContain(
          '(literal (string-append (param "HOME_DIR") "/.gemini/trusted_hooks.json"))',
        );
        expect(embeddedContent).toContain(
          '(literal (string-append (param "HOME_DIR") "/.gemini/trustedFolders.json"))',
        );
        expect(embeddedContent).toContain(
          '(literal (string-append (param "HOME_DIR") "/.gemini/policy_integrity.json"))',
        );
      });

      it('does not allow writes to HOME_DIR/.npm', () => {
        const embeddedContent = BUILTIN_SEATBELT_PROFILE_CONTENTS[key];
        expect(embeddedContent).toBeDefined();
        expect(getAllowWriteBlocks(embeddedContent)).not.toContain('"/.npm"');
      });

      it('does not allow writes to HOME_DIR/.gitconfig', () => {
        const embeddedContent = BUILTIN_SEATBELT_PROFILE_CONTENTS[key];
        expect(embeddedContent).toBeDefined();
        expect(getAllowWriteBlocks(embeddedContent)).not.toContain(
          '"/.gitconfig"',
        );
      });

      it('allows FSEvents in embedded content for permissive profiles', () => {
        if (['permissive-open', 'permissive-proxied'].includes(key)) {
          const embeddedContent = BUILTIN_SEATBELT_PROFILE_CONTENTS[key];
          expect(embeddedContent).toBeDefined();
          expect(embeddedContent).toMatch(ALLOWS_FSEVENTS);
        }
      });

      it('contains settings and keybindings read rules in embedded content for restrictive and strict profiles', () => {
        if (
          [
            'restrictive-open',
            'restrictive-proxied',
            'strict-open',
            'strict-proxied',
          ].includes(key)
        ) {
          const embeddedContent = BUILTIN_SEATBELT_PROFILE_CONTENTS[key];
          expect(embeddedContent).toBeDefined();
          expect(embeddedContent).toContain(
            '(literal (string-append (param "HOME_DIR") "/.gemini/settings.json"))',
          );
          expect(embeddedContent).toContain(
            '(literal (string-append (param "HOME_DIR") "/.gemini/keybindings.json"))',
          );
          expect(embeddedContent).toContain(
            '(literal (string-append (param "HOME_DIR") "/.gemini/theme.json"))',
          );
        }
      });

      it('does not contain broad .gemini subpath read rule in embedded strict content', () => {
        if (['strict-open', 'strict-proxied'].includes(key)) {
          const embeddedContent = BUILTIN_SEATBELT_PROFILE_CONTENTS[key];
          const allowReadMatch = embeddedContent.match(
            /\(allow file-read\*[\s\S]*?\n\)/,
          );
          expect(allowReadMatch).not.toBeNull();
          expect(allowReadMatch![0]).not.toContain(
            '(subpath (string-append (param "HOME_DIR") "/.gemini"))',
          );
        }
      });
    },
  );
});
