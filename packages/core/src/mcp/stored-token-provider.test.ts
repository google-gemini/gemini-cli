/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./oauth-token-storage.js', () => ({
  MCPOAuthTokenStorage: vi.fn(),
}));

import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { MCPServerConfig } from '../config/config.js';
import { isAuthenticationError, UnauthorizedError } from '../utils/errors.js';
import { MCPOAuthProvider } from './oauth-provider.js';
import { DynamicStoredOAuthProvider } from './stored-token-provider.js';

describe('DynamicStoredOAuthProvider', () => {
  const SERVER_NAME = 'test-mcp-server';
  const SERVER_URL = 'https://mcp.example.com/mcp';
  const SERVER_CONFIG = {
    httpUrl: SERVER_URL,
  } as unknown as MCPServerConfig;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not expose saveClientInformation or dynamic client information', () => {
    const provider = new DynamicStoredOAuthProvider(SERVER_NAME, SERVER_CONFIG);

    expect(provider.clientInformation()).toBeUndefined();
    expect('saveClientInformation' in provider).toBe(false);
  });

  it('throws UnauthorizedError with re-auth instructions from discoveryState and clears cached token', async () => {
    const getValidTokenWithMetadataSpy = vi
      .spyOn(MCPOAuthProvider.prototype, 'getValidTokenWithMetadata')
      .mockResolvedValue({
        accessToken: 'revoked-access-token',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3600 * 1000,
      });

    const provider = new DynamicStoredOAuthProvider(SERVER_NAME, SERVER_CONFIG);

    const initialTokens = await provider.tokens();
    expect(initialTokens?.access_token).toBe('revoked-access-token');
    expect(getValidTokenWithMetadataSpy).toHaveBeenCalledTimes(1);

    // Subsequent call uses in-memory cache
    await provider.tokens();
    expect(getValidTokenWithMetadataSpy).toHaveBeenCalledTimes(1);

    let thrown: unknown;
    try {
      provider.discoveryState();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(UnauthorizedError);
    expect(isAuthenticationError(thrown)).toBe(true);
    expect((thrown as Error).message).toBe(
      `MCP server '${SERVER_NAME}' rejected stored OAuth token. Please re-authenticate using: /mcp auth ${SERVER_NAME}`,
    );

    // Cache was cleared so tokens() re-queries storage/provider instead of serving the rejected token
    getValidTokenWithMetadataSpy.mockResolvedValueOnce(null);
    expect(await provider.tokens()).toBeUndefined();
    expect(getValidTokenWithMetadataSpy).toHaveBeenCalledTimes(2);
  });

  it('throws UnauthorizedError with re-auth instructions from redirectToAuthorization and clears cached token', async () => {
    const getValidTokenWithMetadataSpy = vi
      .spyOn(MCPOAuthProvider.prototype, 'getValidTokenWithMetadata')
      .mockResolvedValue({
        accessToken: 'revoked-access-token',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3600 * 1000,
      });

    const provider = new DynamicStoredOAuthProvider(SERVER_NAME, SERVER_CONFIG);
    await provider.tokens();

    let thrown: unknown;
    try {
      provider.redirectToAuthorization(new URL('https://auth.example.com'));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(UnauthorizedError);
    expect(isAuthenticationError(thrown)).toBe(true);
    expect((thrown as Error).message).toContain(`/mcp auth ${SERVER_NAME}`);

    getValidTokenWithMetadataSpy.mockResolvedValueOnce(null);
    expect(await provider.tokens()).toBeUndefined();
    expect(getValidTokenWithMetadataSpy).toHaveBeenCalledTimes(2);
  });

  it('aborts SDK auth() before .well-known discovery or dynamic client registration', async () => {
    const provider = new DynamicStoredOAuthProvider(SERVER_NAME, SERVER_CONFIG);
    const fetchFn = vi.fn();

    await expect(
      auth(provider, {
        serverUrl: new URL(SERVER_URL),
        resourceMetadataUrl: new URL(
          'https://mcp.example.com/.well-known/oauth-protected-resource',
        ),
        scope: 'read write',
        fetchFn,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UnauthorizedError &&
        isAuthenticationError(err) &&
        err.message.includes(`/mcp auth ${SERVER_NAME}`),
    );

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('aborts StreamableHTTPClientTransport 401 recovery without discovery or DCR and invalidates cached token', async () => {
    const getValidTokenWithMetadataSpy = vi
      .spyOn(MCPOAuthProvider.prototype, 'getValidTokenWithMetadata')
      .mockResolvedValue({
        accessToken: 'revoked-access-token',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3600 * 1000,
      });

    const provider = new DynamicStoredOAuthProvider(SERVER_NAME, SERVER_CONFIG);
    const fetchFn = vi.fn().mockResolvedValue(
      new Response('Unauthorized', {
        status: 401,
        headers: {
          'WWW-Authenticate':
            'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="mcp:tools"',
        },
      }),
    );

    const transport = new StreamableHTTPClientTransport(new URL(SERVER_URL), {
      authProvider: provider,
      fetch: fetchFn,
    });

    await expect(
      transport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UnauthorizedError &&
        isAuthenticationError(err) &&
        err.message.includes(`/mcp auth ${SERVER_NAME}`),
    );

    // Only the initial MCP POST request was sent; no .well-known or /register DCR requests.
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]?.[0]?.toString()).toBe(SERVER_URL);

    // Cached token was cleared so the rejected token is not reused.
    getValidTokenWithMetadataSpy.mockResolvedValueOnce(null);
    expect(await provider.tokens()).toBeUndefined();
    expect(getValidTokenWithMetadataSpy).toHaveBeenCalledTimes(2);
  });
});
