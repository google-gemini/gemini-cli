/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  isSensitiveKey,
  sanitizeErrorMessage,
  sanitizeToolArgs,
  sanitizeThoughtContent,
} from './agent-sanitization-utils.js';

describe('agent-sanitization-utils', () => {
  describe('sanitizeErrorMessage', () => {
    it('should redact standard inline PEM content', () => {
      const input =
        'Here is my key: -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA12345\n-----END RSA PRIVATE KEY----- do not share.';
      const expected = 'Here is my key: [REDACTED_PEM] do not share.';
      expect(sanitizeErrorMessage(input)).toBe(expected);
    });

    it('should redact non-standard inline PEM content (with punctuation)', () => {
      const input =
        '-----BEGIN X.509 CERTIFICATE-----\nMIIEowIBAAKCAQEA12345\n-----END X.509 CERTIFICATE-----';
      const expected = '[REDACTED_PEM]';
      expect(sanitizeErrorMessage(input)).toBe(expected);
    });

    it('should not hang on ReDoS attack string for PEM redaction', () => {
      const start = Date.now();
      // A string that starts with -----BEGIN but has no ending, with many spaces
      // In the vulnerable regex, this would cause catastrophic backtracking.
      const maliciousInput = '-----BEGIN ' + ' '.repeat(50000) + 'A';
      const result = sanitizeErrorMessage(maliciousInput);
      const duration = Date.now() - start;

      // Should process very quickly (e.g. < 50ms)
      expect(duration).toBeLessThan(50);

      // Since it doesn't match the full PEM block pattern, it should return the input unaltered
      expect(result).toBe(maliciousInput);
    });

    it('should redact key-value pairs with sensitive keys', () => {
      const input = 'Error: connection failed. --api-key="secret123"';
      const result = sanitizeErrorMessage(input);
      expect(result).toContain('[REDACTED]');
      expect(result).not.toContain('secret123');
    });

    it('should redact space-separated sensitive keywords', () => {
      // The keyword regex requires tokens to be 8+ chars
      const input = 'Using password mySuperSecretPassword123';
      const result = sanitizeErrorMessage(input);
      expect(result).toContain('[REDACTED]');
      expect(result).not.toContain('mySuperSecretPassword123');
    });

    it('should redact truncated PEM blocks missing an END header', () => {
      const input =
        'Key leaked: -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890truncated';
      const result = sanitizeErrorMessage(input);
      expect(result).toBe('Key leaked: [REDACTED_PEM]');
      expect(result).not.toContain('MIIEowIBAAKCAQEA');
    });

    it('should continue scanning past invalid BEGIN headers to redact subsequent valid PEM blocks', () => {
      const truncatedAfterInvalid =
        '-----BEGIN invalid!header\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA999truncated';
      const truncatedResult = sanitizeErrorMessage(truncatedAfterInvalid);
      expect(truncatedResult).toBe('-----BEGIN invalid!header\n[REDACTED_PEM]');
      expect(truncatedResult).not.toContain('MIIEowIBAAKCAQEA999');

      const completeAfterInvalid =
        '-----BEGIN invalid!header----- text -----BEGIN PRIVATE KEY-----\nSECRET_KEY_BODY\n-----END PRIVATE KEY----- after';
      const completeResult = sanitizeErrorMessage(completeAfterInvalid);
      expect(completeResult).toBe(
        '-----BEGIN invalid!header----- text [REDACTED_PEM] after',
      );
      expect(completeResult).not.toContain('SECRET_KEY_BODY');

      const repeatedInvalid = '-----BEGIN !----- '.repeat(5000);
      expect(sanitizeErrorMessage(repeatedInvalid)).toBe(repeatedInvalid);

      // Lowercase prose mentioning -----BEGIN should not be over-redacted
      const lowercaseProse =
        'Note: -----BEGIN lowercase prose----- keep this -----END lowercase prose-----';
      expect(sanitizeErrorMessage(lowercaseProse)).toBe(lowercaseProse);

      // Multiple valid PEM blocks should all be redacted via chunk accumulation
      const multiPem =
        'k1=-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY----- middle k2=-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE----- tail';
      expect(sanitizeErrorMessage(multiPem)).toBe(
        'k1=[REDACTED_PEM] middle k2=[REDACTED_PEM] tail',
      );
    });

    it('should redact Google API/OAuth keys, OpenAI/Anthropic/Slack/GitHub tokens, AWS keys, short JWTs, URL credentials, and suffixed secret keys', () => {
      const fakeGoogleKey = 'AIza' + 'SyA1234567890abcdefghijkLMNOPQRSTU';
      const fakeOAuthToken = 'ya29.' + 'a0AfH6SM1234567890_abc-def.xyz';
      const fakeAnthropicKey = 'sk-ant-' + 'api03_1234567890abcdef';
      const fakeOpenAiKey = 'sk-' + '1234567890abcdefghijklmno';
      const fakeSlackToken = 'xoxb-' + '1234567890-abcdef123456';
      const fakeGhPat = 'ghp_' + '1234567890abcdefghijklmnopQRSTUV';
      const fakeAwsKey = 'AKIA' + '1234567890ABCDEF';
      const fakeShortJwt = 'eyJhbGci.eyJzdWI.SflKxwRJ';
      const input = [
        `google=${fakeGoogleKey}`,
        `oauth ${fakeOAuthToken}.`,
        `anthropic ${fakeAnthropicKey}`,
        `openai ${fakeOpenAiKey}`,
        `slack ${fakeSlackToken}`,
        `gh=${fakeGhPat}`,
        `aws AWS_ACCESS_KEY_ID=${fakeAwsKey}`,
        'db=postgres://admin:superSecretPass@db.internal:5432/prod',
        `jwt ${fakeShortJwt}`,
        'DB_PASSWORD_PROD=verySecretProdPassword',
      ].join('\n');

      const result = sanitizeErrorMessage(input);
      expect(result).not.toContain(fakeGoogleKey);
      expect(result).not.toContain(fakeOAuthToken);
      expect(result).toContain('oauth [REDACTED].');
      expect(result).not.toContain(fakeAnthropicKey);
      expect(result).not.toContain(fakeOpenAiKey);
      expect(result).not.toContain(fakeSlackToken);
      expect(result).not.toContain(fakeGhPat);
      expect(result).not.toContain(fakeAwsKey);
      expect(result).not.toContain('superSecretPass');
      expect(result).toContain('postgres://[REDACTED]:[REDACTED]@db.internal');
      expect(result).not.toContain('SflKxwRJ');
      expect(result).not.toContain('verySecretProdPassword');
    });

    it('should redact escaped-quote, unclosed/truncated-quote, and nested JSON secret values', () => {
      expect(sanitizeErrorMessage('{"api_key": "abc\\"def", "ok": true}')).toBe(
        '{"api_key": [REDACTED], "ok": true}',
      );
      expect(sanitizeErrorMessage("{'token': 'abc\\'def', 'ok': true}")).toBe(
        "{'token': [REDACTED], 'ok': true}",
      );

      // Truncated/unclosed quoted values at EOL/EOF (e.g. sliced at preLimit)
      expect(
        sanitizeErrorMessage('{"api_key": "truncatedSecretAtPreLimit'),
      ).toBe('{"api_key": [REDACTED]');
      expect(
        sanitizeErrorMessage("token='truncatedSingle\nnext line stays"),
      ).toBe('token=[REDACTED]\nnext line stays');
      expect(sanitizeErrorMessage('api_key="trailingBackslash\\')).toBe(
        'api_key=[REDACTED]',
      );

      // Nested JSON strings with escaped \" delimiters and escaped quotes inside
      expect(
        sanitizeErrorMessage(
          '{"payload":"{\\"api_key\\":\\"nestedSecret123\\",\\"ok\\":true}"}',
        ),
      ).toBe('{"payload":"{\\"api_key\\":[REDACTED],\\"ok\\":true}"}');
      expect(
        sanitizeErrorMessage(
          '{"payload":"{\\"api_key\\":\\"part1\\\\\\"part2\\",\\"ok\\":true}"}',
        ),
      ).toBe('{"payload":"{\\"api_key\\":[REDACTED],\\"ok\\":true}"}');
      expect(
        sanitizeErrorMessage('{"payload":"{\\"api_key\\":\\"truncatedNested"'),
      ).toBe('{"payload":"{\\"api_key\\":[REDACTED]"');
      expect(sanitizeErrorMessage('{"payload":"{\\"api_key\\":\\"\\"}"}')).toBe(
        '{"payload":"{\\"api_key\\":[REDACTED]}"}',
      );
      expect(
        sanitizeErrorMessage(
          '{"payload":"{\\"api_key\\":\\"endsWithSlash\\\\\\\\\\",\\"ok\\":true}"}',
        ),
      ).toBe('{"payload":"{\\"api_key\\":[REDACTED],\\"ok\\":true}"}');
      expect(
        sanitizeErrorMessage(
          '{"payload":"{\\"api_key\\":\\"' + '\\'.repeat(50000),
        ),
      ).toBe('{"payload":"{\\"api_key\\":[REDACTED]');
    });

    it('should not over-redact across newlines in multi-line prose', () => {
      const input =
        'Checked auth: login succeeded.\nFound crash in bugCommand.ts line 42.\nDone.';
      const result = sanitizeErrorMessage(input);
      expect(result).toContain('Found crash in bugCommand.ts line 42.');
      expect(result).toContain('Done.');
    });

    it('should redact relative, multi-dot, root, Windows, and sentence-ending PEM/key paths cleanly', () => {
      expect(sanitizeErrorMessage('certs/prod.pem')).toBe(
        '/path/to/[REDACTED].key',
      );
      expect(sanitizeErrorMessage('certs/api.prod.pem')).toBe(
        '/path/to/[REDACTED].key',
      );
      expect(sanitizeErrorMessage('prod.pem')).toBe('/path/to/[REDACTED].key');
      expect(sanitizeErrorMessage('file=C:\\Users\\alice\\cert.p12')).toBe(
        'file=/path/to/[REDACTED].key',
      );
      expect(sanitizeErrorMessage('Failed to load /etc/ssl/server.pem.')).toBe(
        'Failed to load /path/to/[REDACTED].key.',
      );
      expect(sanitizeErrorMessage('Check prod.key?!')).toBe(
        'Check /path/to/[REDACTED].key?!',
      );
      expect(sanitizeErrorMessage('See .pem files.')).toBe('See .pem files.');

      const longPath = '/a'.repeat(15000);
      expect(sanitizeErrorMessage(longPath)).toBe(longPath);
    });

    it('should redact URL credentials across edge cases cleanly', () => {
      // Standard, empty-username, colons-in-password, multiple URLs, and nested ://
      expect(
        sanitizeErrorMessage(
          'from https://:myToken@github.com/org/repo.git to postgres+psycopg2://u:p:a:s@db.internal:5432/prod',
        ),
      ).toBe(
        'from https://[REDACTED]:[REDACTED]@github.com/org/repo.git to postgres+psycopg2://[REDACTED]:[REDACTED]@db.internal:5432/prod',
      );
      expect(
        sanitizeErrorMessage('proxy=http://a:http://alice:s3cr3t@secret.local'),
      ).toBe('proxy=http://a:http://[REDACTED]:[REDACTED]@secret.local');

      // Non-credential URLs and invalid schemes should be left untouched
      expect(
        sanitizeErrorMessage(
          'ssh://git@github.com:22/repo https://example.com:8080/users/alice@example.com http://user:@host 123://u:p@host',
        ),
      ).toBe(
        'ssh://git@github.com:22/repo https://example.com:8080/users/alice@example.com http://user:@host 123://u:p@host',
      );

      // ReDoS regression: long repetition of scheme characters (e.g. 'A' * 50000)
      const longAlpha = 'A'.repeat(50000);
      expect(sanitizeErrorMessage(longAlpha)).toBe(longAlpha);
      const longAlphaWithSep = 'A'.repeat(50000) + '://host:8080/path';
      expect(sanitizeErrorMessage(longAlphaWithSep)).toBe(longAlphaWithSep);
    });

    it('should preserve benign text and non-sensitive paths on fast paths', () => {
      const benignCases = [
        'Inspecting packages/core/src/utils/tool-utils.ts line 42.',
        'Error: ENOENT open "/tmp/example.keychain" (code=404)',
        'Loaded /etc/ssl/server.pem/metadata and docs/.key notes.',
        'Checking file.pemfile, archive.p12.bak, and helper.pfx2.',
      ];
      for (const input of benignCases) {
        expect(sanitizeErrorMessage(input)).toBe(input);
      }
    });

    it('should redact URL-encoded delimiters, tab-separated secrets, and delimited key/cert paths', () => {
      // URL-encoded delimiters without literal ':' or '='
      expect(sanitizeErrorMessage('api%5fkey%3dsuperSecret123')).toBe(
        'api%5fkey%3d[REDACTED]',
      );
      expect(sanitizeErrorMessage('private%2Dkey%3AtopSecret999')).toBe(
        'private%2Dkey%3A[REDACTED]',
      );
      expect(sanitizeErrorMessage('session%5Fid%3dabc123def')).toBe(
        'session%5Fid%3d[REDACTED]',
      );

      // Tab-separated keyword/value pairs without literal spaces
      expect(sanitizeErrorMessage('bearer\tabcdefgh12345678')).toBe(
        'bearer\t[REDACTED]',
      );
      expect(sanitizeErrorMessage('password\tmySecretPass123')).toBe(
        'password\t[REDACTED]',
      );

      // Mixed-case key/cert extensions across token boundary delimiters
      expect(sanitizeErrorMessage('(certs/server.KEY)')).toBe(
        '(/path/to/[REDACTED].key)',
      );
      expect(sanitizeErrorMessage('[certs/server.Pem];next')).toBe(
        '[/path/to/[REDACTED].key];next',
      );
      expect(sanitizeErrorMessage('"certs/client.P12",next')).toBe(
        '"/path/to/[REDACTED].key",next',
      );
      expect(sanitizeErrorMessage('`certs/client.PfX`?!')).toBe(
        '`/path/to/[REDACTED].key`?!',
      );
      expect(sanitizeErrorMessage('Failed reading C:\\keys\\prod.PFX...')).toBe(
        'Failed reading /path/to/[REDACTED].key...',
      );
    });

    it('should keep key-value redaction stateless across repeated and nested JSON calls', () => {
      const nested = '{"payload":"{\\"api_key\\":\\"sec1\\\\\\"inner\\"}"}';
      expect(sanitizeErrorMessage(nested)).toBe(
        '{"payload":"{\\"api_key\\":[REDACTED]}"}',
      );
      expect(sanitizeErrorMessage('api_key=sec2 token=sec3')).toBe(
        'api_key=[REDACTED] token=[REDACTED]',
      );
      expect(sanitizeErrorMessage('api_key=sec2 token=sec3')).toBe(
        'api_key=[REDACTED] token=[REDACTED]',
      );
    });

    it('should remain re-entrant during key-value delimiter redaction', () => {
      const outerInput = 'api_key=firstSecret token=secondSecret';
      const originalSlice = String.prototype.slice;
      let triggered = false;
      const sliceSpy = vi
        .spyOn(String.prototype, 'slice')
        .mockImplementation(function (
          this: string,
          start?: number,
          end?: number,
        ) {
          if (!triggered && this === outerInput) {
            triggered = true;
            expect(sanitizeErrorMessage('password=nestedSecret')).toBe(
              'password=[REDACTED]',
            );
          }
          return originalSlice.call(this, start, end);
        });

      try {
        expect(sanitizeErrorMessage(outerInput)).toBe(
          'api_key=[REDACTED] token=[REDACTED]',
        );
        expect(triggered).toBe(true);
      } finally {
        sliceSpy.mockRestore();
      }
    });
  });

  describe('isSensitiveKey', () => {
    it('should detect plain and URL-encoded sensitive keys and tolerate malformed escapes', () => {
      expect(isSensitiveKey('api_key')).toBe(true);
      expect(isSensitiveKey('API-KEY')).toBe(true);
      expect(isSensitiveKey('api%5fkey')).toBe(true);
      expect(isSensitiveKey('private%2Dkey')).toBe(true);
      expect(isSensitiveKey('token%E0%A4%A')).toBe(true);
      expect(isSensitiveKey('username')).toBe(false);
      expect(isSensitiveKey('file%20path')).toBe(false);
    });
  });

  describe('sanitizeToolArgs', () => {
    it('should redact sensitive fields in an object', () => {
      const input = {
        username: 'admin',
        password: 'superSecretPassword',
        nested: {
          api_key: 'abc123xyz',
          normal_field: 'hello',
        },
      };

      const result = sanitizeToolArgs(input);

      expect(result).toEqual({
        username: 'admin',
        password: '[REDACTED]',
        nested: {
          api_key: '[REDACTED]',
          normal_field: 'hello',
        },
      });
    });

    it('should handle arrays and strings correctly', () => {
      const input = ['normal string', '--api-key="secret123"'];
      const result = sanitizeToolArgs(input) as string[];

      expect(result[0]).toBe('normal string');
      expect(result[1]).toContain('[REDACTED]');
      expect(result[1]).not.toContain('secret123');
    });

    it('should handle circular references and depth limits safely', () => {
      const circular: Record<string, unknown> = { ok: 'value' };
      circular['self'] = circular;

      const sanitized = sanitizeToolArgs(circular) as Record<string, unknown>;
      expect(sanitized['ok']).toBe('value');
      expect(sanitized['self']).toBe('[TRUNCATED: circular reference]');

      let deep: Record<string, unknown> = { leaf: 'val' };
      for (let i = 0; i < 30; i++) {
        deep = { child: deep };
      }
      const bounded = sanitizeToolArgs(deep, 5) as Record<string, unknown>;
      let cursor: unknown = bounded;
      for (let i = 0; i < 5; i++) {
        expect(typeof cursor).toBe('object');
        cursor = (cursor as Record<string, unknown>)['child'];
      }
      expect(cursor).toBe('[TRUNCATED: max depth reached]');
    });

    it('should handle re-entrant sanitization from getters and Proxies', () => {
      const withGetter = {
        first: 'api_key=outerFirst token=outerSecond',
        get dynamic() {
          const nested = sanitizeToolArgs({
            secret: 'innerSecret',
            note: 'password=fromGetter',
          }) as Record<string, unknown>;
          return `${sanitizeErrorMessage('token=nestedVal')} ${String(nested['note'])}`;
        },
      };

      const proxied = new Proxy(
        { payload: 'api_key=proxySecret token=proxySecond' },
        {
          get(target, prop, receiver) {
            if (prop === 'payload') {
              expect(sanitizeErrorMessage('password=trapSecret')).toBe(
                'password=[REDACTED]',
              );
            }
            return Reflect.get(target, prop, receiver);
          },
        },
      );

      expect(sanitizeToolArgs({ withGetter, proxied })).toEqual({
        withGetter: {
          first: 'api_key=[REDACTED] token=[REDACTED]',
          dynamic: 'token=[REDACTED] password=[REDACTED]',
        },
        proxied: {
          payload: 'api_key=[REDACTED] token=[REDACTED]',
        },
      });
    });
  });

  describe('sanitizeThoughtContent', () => {
    it('should redact sensitive patterns from thought content', () => {
      const input = 'I will now authenticate using token 1234567890abcdef.';
      const result = sanitizeThoughtContent(input);

      expect(result).toContain('[REDACTED]');
      expect(result).not.toContain('1234567890abcdef');
    });
  });
});
