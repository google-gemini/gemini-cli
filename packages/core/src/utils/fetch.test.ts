/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { updateGlobalFetchTimeouts } from './fetch.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as dnsPromises from 'node:dns/promises';
import type { LookupAddress, LookupAllOptions } from 'node:dns';
import ipaddr from 'ipaddr.js';

const { setGlobalDispatcher, Agent, EnvHttpProxyAgent, mockHolder } =
  vi.hoisted(() => ({
    setGlobalDispatcher: vi.fn(),
    Agent: vi.fn(),
    EnvHttpProxyAgent: vi.fn(),
    mockHolder: {
      buildConnector: vi.fn(() => vi.fn()) as unknown,
    },
  }));

vi.mock('undici', () => ({
  setGlobalDispatcher,
  Agent,
  EnvHttpProxyAgent,
  get buildConnector() {
    return mockHolder.buildConnector;
  },
}));

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(),
}));

// Import after mocks are established
const {
  isPrivateIp,
  isPrivateIpAsync,
  isAddressPrivate,
  isEnterprisePrivateAddress,
  isLoopbackHost,
  sanitizeHostname,
  fetchWithTimeout,
  setGlobalProxy,
  createSafeProxyAgent,
  createSafeAgent,
} = await import('./fetch.js');
interface ErrorWithCode extends Error {
  code?: string;
}

describe('fetch utils', () => {
  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(global, 'fetch').mockImplementation(vi.fn() as any);
    // Default DNS lookup to return a public IP, or the IP itself if valid
    vi.mocked(
      dnsPromises.lookup as (
        hostname: string,
        options: LookupAllOptions,
      ) => Promise<LookupAddress[]>,
    ).mockImplementation(async (hostname: string) => {
      if (ipaddr.isValid(hostname)) {
        return [{ address: hostname, family: hostname.includes(':') ? 6 : 4 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    });
    vi.unstubAllEnvs();
    setGlobalProxy('');
    updateGlobalFetchTimeouts(60000);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('isAddressPrivate', () => {
    it('should identify private IPv4 addresses', () => {
      expect(isAddressPrivate('10.0.0.1')).toBe(true);
      expect(isAddressPrivate('127.0.0.1')).toBe(true);
      expect(isAddressPrivate('172.16.0.1')).toBe(true);
      expect(isAddressPrivate('192.168.1.1')).toBe(true);
    });

    it('should identify non-routable and reserved IPv4 addresses (RFC 6890)', () => {
      expect(isAddressPrivate('0.0.0.0')).toBe(true);
      expect(isAddressPrivate('100.64.0.1')).toBe(true);
      expect(isAddressPrivate('192.0.0.1')).toBe(true);
      expect(isAddressPrivate('192.0.2.1')).toBe(true);
      expect(isAddressPrivate('192.88.99.1')).toBe(true);
      // Benchmark range (198.18.0.0/15)
      expect(isAddressPrivate('198.18.0.0')).toBe(true);
      expect(isAddressPrivate('198.18.0.1')).toBe(true);
      expect(isAddressPrivate('198.19.255.255')).toBe(true);
      expect(isAddressPrivate('198.51.100.1')).toBe(true);
      expect(isAddressPrivate('203.0.113.1')).toBe(true);
      expect(isAddressPrivate('224.0.0.1')).toBe(true);
      expect(isAddressPrivate('240.0.0.1')).toBe(true);
    });

    it('should identify private IPv6 addresses', () => {
      expect(isAddressPrivate('::1')).toBe(true);
      expect(isAddressPrivate('fc00::')).toBe(true);
      expect(isAddressPrivate('fd00::')).toBe(true);
      expect(isAddressPrivate('fe80::')).toBe(true);
      expect(isAddressPrivate('febf::')).toBe(true);
    });

    it('should identify special local addresses', () => {
      expect(isAddressPrivate('0.0.0.0')).toBe(true);
      expect(isAddressPrivate('::')).toBe(true);
      expect(isAddressPrivate('localhost')).toBe(true);
    });

    it('should identify link-local addresses', () => {
      expect(isAddressPrivate('169.254.169.254')).toBe(true);
    });

    it('should identify IPv4-mapped IPv6 private addresses', () => {
      expect(isAddressPrivate('::ffff:127.0.0.1')).toBe(true);
      expect(isAddressPrivate('::ffff:10.0.0.1')).toBe(true);
      expect(isAddressPrivate('::ffff:169.254.169.254')).toBe(true);
      expect(isAddressPrivate('::ffff:192.168.1.1')).toBe(true);
      expect(isAddressPrivate('::ffff:172.16.0.1')).toBe(true);
      expect(isAddressPrivate('::ffff:0.0.0.0')).toBe(true);
      expect(isAddressPrivate('::ffff:100.64.0.1')).toBe(true);
      expect(isAddressPrivate('::ffff:a9fe:101')).toBe(true); // 169.254.1.1
    });

    it('should identify public addresses as non-private', () => {
      expect(isAddressPrivate('8.8.8.8')).toBe(false);
      expect(isAddressPrivate('93.184.216.34')).toBe(false);
      expect(isAddressPrivate('2001:4860:4860::8888')).toBe(false);
      expect(isAddressPrivate('::ffff:8.8.8.8')).toBe(false);
    });
  });

  describe('isPrivateIp', () => {
    it('should identify private IPs in URLs', async () => {
      expect(await isPrivateIp('http://10.0.0.1/')).toBe(true);
      expect(await isPrivateIp('https://127.0.0.1:8080/')).toBe(true);
      expect(await isPrivateIp('http://localhost/')).toBe(true);
      expect(await isPrivateIp('http://[::1]/')).toBe(true);
    });

    it('should identify public IPs in URLs as non-private', async () => {
      expect(await isPrivateIp('http://8.8.8.8/')).toBe(false);
      expect(await isPrivateIp('https://google.com/')).toBe(false);
    });
  });

  describe('isPrivateIpAsync', () => {
    it('should identify private IPs directly', async () => {
      expect(await isPrivateIpAsync('http://10.0.0.1/')).toBe(true);
    });

    it('should identify domains resolving to private IPs', async () => {
      vi.mocked(
        dnsPromises.lookup as (
          hostname: string,
          options: LookupAllOptions,
        ) => Promise<LookupAddress[]>,
      ).mockImplementation(async () => [{ address: '10.0.0.1', family: 4 }]);
      expect(await isPrivateIpAsync('http://malicious.com/')).toBe(true);
    });

    it('should identify domains resolving to public IPs as non-private', async () => {
      vi.mocked(
        dnsPromises.lookup as (
          hostname: string,
          options: LookupAllOptions,
        ) => Promise<LookupAddress[]>,
      ).mockImplementation(async () => [{ address: '8.8.8.8', family: 4 }]);
      expect(await isPrivateIpAsync('http://google.com/')).toBe(false);
    });

    it('should throw error if DNS resolution fails (fail closed)', async () => {
      vi.mocked(dnsPromises.lookup).mockRejectedValue(new Error('DNS Error'));
      await expect(isPrivateIpAsync('http://unreachable.com/')).rejects.toThrow(
        'Failed to verify if URL resolves to private IP',
      );
    });

    it('should return false for invalid URLs instead of throwing verification error', async () => {
      expect(await isPrivateIpAsync('not-a-url')).toBe(false);
    });
  });

  describe('fetchWithTimeout', () => {
    it('should throw FetchError with ETIMEDOUT on an internal timeout', async () => {
      vi.mocked(global.fetch).mockImplementation(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            if (init?.signal) {
              init.signal.addEventListener('abort', () => {
                const error = new Error(
                  'The operation was aborted',
                ) as ErrorWithCode;
                error.name = 'AbortError';
                error.code = 'ABORT_ERR';
                reject(error);
              });
            }
          }),
      );

      await expect(fetchWithTimeout('http://example.com', 50)).rejects.toThrow(
        'Request timed out after 50ms',
      );
    });

    it('should throw an AbortError (not ETIMEDOUT) when the caller signal is aborted', async () => {
      vi.mocked(global.fetch).mockImplementation(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            const rejectWithAbortError = () => {
              const error = new Error('The operation was aborted');
              error.name = 'AbortError';
              // @ts-expect-error - for mocking purposes
              error.code = 'ABORT_ERR';
              reject(error);
            };

            // Handle the case where the signal is already aborted before
            // fetch is called (e.g. controller.abort() called synchronously).
            if (init?.signal?.aborted) {
              rejectWithAbortError();
              return;
            }

            if (init?.signal) {
              init.signal.addEventListener('abort', rejectWithAbortError, {
                once: true,
              });
            }
          }),
      );

      const controller = new AbortController();
      // Abort the external signal before the request even starts
      controller.abort();

      const rejection = fetchWithTimeout('http://example.com', 10_000, {
        signal: controller.signal,
      });

      await expect(rejection).rejects.toMatchObject({ name: 'AbortError' });
      // Must NOT be classified as a timeout
      await expect(rejection).rejects.not.toThrow('timed out');
    });

    it('should route dispatcher to createSafeProxyAgent when proxy is configured', async () => {
      setGlobalProxy('http://proxy.example.com');
      vi.mocked(global.fetch).mockResolvedValueOnce(new Response('OK'));

      await fetchWithTimeout('http://example.com', 10_000);

      expect(global.fetch).toHaveBeenCalledWith(
        'http://example.com',
        expect.objectContaining({
          dispatcher: expect.any(Object),
        }),
      );
    });
  });

  describe('updateGlobalFetchTimeouts', () => {
    it('should scale bodyTimeout up alongside headersTimeout on global Agent and safe Agent when no proxy is set', () => {
      updateGlobalFetchTimeouts(900000);

      expect(Agent).toHaveBeenCalledWith({
        headersTimeout: 900000,
        bodyTimeout: 900000,
        connect: expect.any(Function),
      });
      expect(Agent).toHaveBeenLastCalledWith({
        headersTimeout: 900000,
        bodyTimeout: 900000,
      });
      expect(setGlobalDispatcher).toHaveBeenCalledTimes(1);
    });

    it('should scale bodyTimeout up on EnvHttpProxyAgent when a proxy is active or created', () => {
      setGlobalProxy('http://proxy.example.com');
      vi.clearAllMocks();

      updateGlobalFetchTimeouts(900000);

      expect(EnvHttpProxyAgent).toHaveBeenCalledWith({
        httpProxy: 'http://proxy.example.com',
        httpsProxy: 'http://proxy.example.com',
        noProxy: '',
        headersTimeout: 900000,
        bodyTimeout: 900000,
      });

      vi.clearAllMocks();
      createSafeProxyAgent('http://proxy.example.com');
      expect(EnvHttpProxyAgent).toHaveBeenCalledWith({
        httpProxy: 'http://proxy.example.com',
        httpsProxy: 'http://proxy.example.com',
        noProxy: '',
        headersTimeout: 900000,
        bodyTimeout: 900000,
      });
    });

    it('should preserve the 300s bodyTimeout floor when timeout is below 300000ms and reset after a higher timeout', () => {
      updateGlobalFetchTimeouts(900000);
      expect(Agent).toHaveBeenLastCalledWith({
        headersTimeout: 900000,
        bodyTimeout: 900000,
      });

      updateGlobalFetchTimeouts(120000);
      expect(Agent).toHaveBeenLastCalledWith({
        headersTimeout: 120000,
        bodyTimeout: 300000,
      });
    });

    it('should allow an explicit bodyTimeoutMs override both above and below the 300s default', () => {
      updateGlobalFetchTimeouts(60000, 1200000);
      expect(Agent).toHaveBeenLastCalledWith({
        headersTimeout: 60000,
        bodyTimeout: 1200000,
      });

      updateGlobalFetchTimeouts(60000, 150000);
      expect(Agent).toHaveBeenLastCalledWith({
        headersTimeout: 60000,
        bodyTimeout: 150000,
      });
    });

    it('should throw RangeError for invalid headers or body timeout values', () => {
      for (const invalid of [0, -100, NaN, Infinity]) {
        expect(() => updateGlobalFetchTimeouts(invalid)).toThrow(RangeError);
        expect(() => updateGlobalFetchTimeouts(60000, invalid)).toThrow(
          RangeError,
        );
      }
    });
  });

  describe('setGlobalProxy', () => {
    it('should configure EnvHttpProxyAgent with experiment flag timeout and noProxy', () => {
      const proxyUrl = ' http://proxy.example.com ';
      const noProxyValue = ' localhost,127.0.0.1 ';
      vi.stubEnv('NO_PROXY', noProxyValue);

      updateGlobalFetchTimeouts(45773134);
      setGlobalProxy(proxyUrl);

      expect(EnvHttpProxyAgent).toHaveBeenCalledWith({
        httpProxy: 'http://proxy.example.com',
        httpsProxy: 'http://proxy.example.com',
        noProxy: 'localhost,127.0.0.1',
        headersTimeout: 45773134,
        bodyTimeout: 45773134,
      });
      expect(setGlobalDispatcher).toHaveBeenCalled();
    });

    it('should fall back to no_proxy if NO_PROXY is not set', () => {
      const proxyUrl = 'http://proxy.example.com';
      const noProxyValue = 'localhost,127.0.0.1';
      vi.stubEnv('NO_PROXY', undefined);
      vi.stubEnv('no_proxy', noProxyValue);

      setGlobalProxy(proxyUrl);

      expect(EnvHttpProxyAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          noProxy: noProxyValue,
        }),
      );
    });

    it('should handle empty NO_PROXY', () => {
      const proxyUrl = 'http://proxy.example.com';
      vi.stubEnv('NO_PROXY', '');

      setGlobalProxy(proxyUrl);

      expect(EnvHttpProxyAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          noProxy: '',
        }),
      );
    });

    it('should handle multi-entry NO_PROXY with trimming', () => {
      const proxyUrl = 'http://proxy.example.com';
      const noProxyValue = '  google.com, 127.0.0.1 , localhost  ';
      vi.stubEnv('NO_PROXY', noProxyValue);

      setGlobalProxy(proxyUrl);

      expect(EnvHttpProxyAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          noProxy: 'google.com, 127.0.0.1 , localhost',
        }),
      );
    });

    it('should clear currentProxy and restore standard Agent when given an empty string', () => {
      setGlobalProxy('http://proxy.example.com');
      vi.clearAllMocks();

      updateGlobalFetchTimeouts(900000);
      setGlobalProxy('   ');

      expect(Agent).toHaveBeenLastCalledWith({
        headersTimeout: 900000,
        bodyTimeout: 900000,
      });
      expect(setGlobalDispatcher).toHaveBeenCalled();
    });
  });

  describe('createSafeProxyAgent', () => {
    it('should create an EnvHttpProxyAgent with trimmed values and default timeouts', () => {
      const proxyUrl = ' http://proxy.example.com ';
      const noProxyValue = ' localhost,127.0.0.1 ';
      vi.stubEnv('NO_PROXY', noProxyValue);

      createSafeProxyAgent(proxyUrl);

      expect(EnvHttpProxyAgent).toHaveBeenCalledWith({
        httpProxy: 'http://proxy.example.com',
        httpsProxy: 'http://proxy.example.com',
        noProxy: 'localhost,127.0.0.1',
        headersTimeout: 60000,
        bodyTimeout: 300000,
      });
    });
  });

  describe('createSafeAgent', () => {
    it('should instantiate undici.Agent with connect handler bound', () => {
      createSafeAgent();
      expect(Agent).toHaveBeenCalledWith(
        expect.objectContaining({
          connect: expect.any(Function),
        }),
      );
    });

    it('should throw fail-closed error if buildConnector is unavailable', () => {
      const original = mockHolder.buildConnector;
      mockHolder.buildConnector = undefined;
      try {
        expect(() => createSafeAgent()).toThrow(
          'Security initialization failed: undici.buildConnector is not available.',
        );
      } finally {
        mockHolder.buildConnector = original;
      }
    });
  });

  describe('sanitizeHostname and FQDN/case normalization', () => {
    it('strips trailing FQDN dots, IPv6 brackets, and lowercases hostnames', () => {
      expect(sanitizeHostname('[::1]')).toBe('::1');
      expect(sanitizeHostname('[::1].')).toBe('::1');
      expect(sanitizeHostname('[::1]..')).toBe('::1');
      expect(sanitizeHostname('[FE80::1]')).toBe('fe80::1');
      expect(sanitizeHostname('[FE80::1].')).toBe('fe80::1');
      expect(sanitizeHostname('LOCALHOST.')).toBe('localhost');
      expect(sanitizeHostname('Metadata.Google.Internal.')).toBe(
        'metadata.google.internal',
      );
      expect(sanitizeHostname('sub.localhost..')).toBe('sub.localhost');
    });

    it('blocks internal, loopback, and bracketed IPv6 hostnames with trailing dots or uppercase', () => {
      expect(isAddressPrivate('localhost.')).toBe(true);
      expect(isAddressPrivate('LOCALHOST')).toBe(true);
      expect(isAddressPrivate('sub.localhost.')).toBe(true);
      expect(isAddressPrivate('printer.local.')).toBe(true);
      expect(isAddressPrivate('metadata.google.internal.')).toBe(true);
      expect(isAddressPrivate('METADATA.GOOGLE.INTERNAL')).toBe(true);
      expect(isAddressPrivate('[::1].')).toBe(true);
      expect(isAddressPrivate('[FE80::1].')).toBe(true);
      expect(isAddressPrivate('[fc00::1].')).toBe(true);
      expect(isLoopbackHost('localhost.')).toBe(true);
      expect(isLoopbackHost('LOCALHOST')).toBe(true);
      expect(isLoopbackHost('[::1].')).toBe(true);
      expect(isEnterprisePrivateAddress('metadata.google.internal.')).toBe(
        true,
      );
      expect(isEnterprisePrivateAddress('printer.local.')).toBe(true);
      expect(isEnterprisePrivateAddress('[FC00::1].')).toBe(true);
      expect(isEnterprisePrivateAddress('localhost.')).toBe(false);
    });

    it('blocks bracketed IPv6 URLs with ports and FQDN trailing-dot internal URLs without DNS lookup', async () => {
      await expect(isPrivateIp('http://[::1]:8080/api')).resolves.toBe(true);
      await expect(isPrivateIp('http://[fe80::1]:3000/status')).resolves.toBe(
        true,
      );
      await expect(
        isPrivateIpAsync(
          'http://metadata.google.internal./computeMetadata/v1/',
        ),
      ).resolves.toBe(true);
      await expect(isPrivateIpAsync('http://localhost./api')).resolves.toBe(
        true,
      );
      await expect(
        isPrivateIpAsync('http://service.local./status'),
      ).resolves.toBe(true);
      await expect(isPrivateIpAsync('http://[::1]:8080/api')).resolves.toBe(
        true,
      );
      await expect(
        isPrivateIpAsync('http://[fe80::1]:3000/status'),
      ).resolves.toBe(true);
      expect(dnsPromises.lookup).not.toHaveBeenCalled();
    });
  });
});
