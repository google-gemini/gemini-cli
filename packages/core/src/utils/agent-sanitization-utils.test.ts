/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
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

      const start = Date.now();
      const repeatedInvalid = '-----BEGIN !----- '.repeat(5000);
      expect(sanitizeErrorMessage(repeatedInvalid)).toBe(repeatedInvalid);
      expect(Date.now() - start).toBeLessThan(100);
    });

    it('should redact Google API keys, GitHub PATs, AWS keys, JWTs, URL credentials, and suffixed secret keys', () => {
      const fakeGoogleKey = 'AIza' + 'SyA1234567890abcdefghijkLMNOPQRSTU';
      const fakeGhPat = 'ghp_' + '1234567890abcdefghijklmnopQRSTUV';
      const fakeAwsKey = 'AKIA' + '1234567890ABCDEF';
      const fakeJwt =
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
        'eyJzdWIiOiIxMjM0NTY3ODkwIn0.' +
        'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
      const input = [
        `google=${fakeGoogleKey}`,
        `gh=${fakeGhPat}`,
        `aws AWS_ACCESS_KEY_ID=${fakeAwsKey}`,
        'db=postgres://admin:superSecretPass@db.internal:5432/prod',
        `jwt ${fakeJwt}`,
        'DB_PASSWORD_PROD=verySecretProdPassword',
      ].join('\n');

      const result = sanitizeErrorMessage(input);
      expect(result).not.toContain(fakeGoogleKey);
      expect(result).not.toContain(fakeGhPat);
      expect(result).not.toContain(fakeAwsKey);
      expect(result).not.toContain('superSecretPass');
      expect(result).toContain('postgres://[REDACTED]:[REDACTED]@db.internal');
      expect(result).not.toContain('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV');
      expect(result).not.toContain('verySecretProdPassword');
    });

    it('should not over-redact across newlines in multi-line prose', () => {
      const input =
        'Checked auth: login succeeded.\nFound crash in bugCommand.ts line 42.\nDone.';
      const result = sanitizeErrorMessage(input);
      expect(result).toContain('Found crash in bugCommand.ts line 42.');
      expect(result).toContain('Done.');
    });

    it('should redact relative, multi-dot, root, and Windows PEM/key paths cleanly in linear time', () => {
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
      expect(sanitizeErrorMessage('See .pem files')).toBe('See .pem files');

      const start = Date.now();
      const longPath = '/a'.repeat(15000);
      const result = sanitizeErrorMessage(longPath);
      expect(Date.now() - start).toBeLessThan(100);
      expect(result).toBe(longPath);
    });

    it('should redact URL credentials across edge cases in strictly linear time', () => {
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
      const start = Date.now();
      const longAlpha = 'A'.repeat(50000);
      expect(sanitizeErrorMessage(longAlpha)).toBe(longAlpha);
      const longAlphaWithSep = 'A'.repeat(50000) + '://host:8080/path';
      expect(sanitizeErrorMessage(longAlphaWithSep)).toBe(longAlphaWithSep);
      expect(Date.now() - start).toBeLessThan(100);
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
      expect(() => sanitizeToolArgs(deep, 5)).not.toThrow();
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
