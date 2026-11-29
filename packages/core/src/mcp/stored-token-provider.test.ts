/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../utils/authConsent.js', () => ({
  getConsentForOauth: vi.fn(() => Promise.resolve(false)),
}));
vi.mock('./oauth-token-storage.js', () => ({
  MCPOAuthTokenStorage: vi.fn(),
}));
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(),
}));

import * as dnsPromises from 'node:dns/promises';
import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { MCPServerConfig } from '../config/config.js';
import { getConsentForOauth } from '../utils/authConsent.js';
import { isAuthenticationError, UnauthorizedError } from '../utils/errors.js';
import { coreEvents } from '../utils/events.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  connectToMcpServer,
  mcpServerRequiresOAuth,
  type McpContext,
} from '../tools/mcp-client.js';
import { MCPOAuthProvider } from './oauth-provider.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import type { OAuthCredentials } from './token-storage/types.js';
import { DynamicStoredOAuthProvider } from './stored-token-provider.js';

const SERVER_NAME = 'stored-oauth-server';
const MCP_HOST = 'mcp.example.com';
const MCP_SERVER_URL = `https://${MCP_HOST}/mcp`;
const PRM_URL = `https://${MCP_HOST}/.well-known/oauth-protected-resource/mcp`;
const AS_METADATA_URL = `https://${MCP_HOST}/.well-known/oauth-authorization-server`;
const AUTHORIZE_URL = `https://${MCP_HOST}/oauth/authorize`;
const TOKEN_URL = `https://${MCP_HOST}/oauth/token`;
const REGISTER_URL = `https://${MCP_HOST}/oauth/register`;
const PUBLIC_IP = '93.184.216.34';

type RouteHandler = () => Response;
type LookupAll = (
  hostname: string,
  options: LookupAllOptions,
) => Promise<LookupAddress[]>;

const mockLookup = vi.mocked(dnsPromises.lookup as unknown as LookupAll);

let routes: Record<string, RouteHandler> = {};
const requestLog: string[] = [];

const mockFetch = vi.fn(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const key = `${method} ${url}`;
    requestLog.push(key);
    const handler = routes[key];
    if (!handler) {
      throw new TypeError(`fetch failed: no test route for ${key}`);
    }
    return handler();
  },
);

function storedCredentials(
  accessToken = 'revoked-access-token',
): OAuthCredentials {
  return {
    serverName: SERVER_NAME,
    token: {
      accessToken,
      tokenType: 'Bearer',
      refreshToken: 'stored-refresh-token',
      expiresAt: Date.now() + 60 * 60 * 1000,
    },
    clientId: 'initial-client-id',
    tokenUrl: TOKEN_URL,
    mcpServerUrl: MCP_SERVER_URL,
    updatedAt: Date.now() - 60_000,
  };
}

function createStubStorage(credentials: OAuthCredentials | null) {
  let current = credentials;
  return {
    setCredentialsForTest(next: OAuthCredentials | null) {
      current = next;
    },
    getCredentials: vi.fn(async () => current),
    isTokenExpired: vi.fn((token: OAuthCredentials['token']) =>
      Boolean(token.expiresAt && token.expiresAt <= Date.now() + 5 * 60 * 1000),
    ),
    deleteCredentials: vi.fn(async () => {
      current = null;
    }),
    saveToken: vi.fn(async () => {}),
  };
}

function createMockMcpContext(): McpContext {
  return {
    sanitizationConfig: {
      enableEnvironmentVariableRedaction: false,
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: [],
    },
    emitMcpDiagnostic: vi.fn(),
    isTrustedFolder: () => true,
  };
}

function registerStandardDiscoveryAndBrokenDcrRoutes(): void {
  routes[`POST ${MCP_SERVER_URL}`] = () =>
    new Response('Unauthorized', {
      status: 401,
      headers: {
        'www-authenticate': `Bearer resource_metadata="${PRM_URL}"`,
      },
    });
  routes[`HEAD ${MCP_SERVER_URL}`] = () =>
    new Response(null, {
      status: 401,
      headers: {
        'www-authenticate': `Bearer resource_metadata="${PRM_URL}"`,
      },
    });
  routes[`GET ${PRM_URL}`] = () =>
    Response.json({
      resource: MCP_SERVER_URL,
      authorization_servers: [`https://${MCP_HOST}`],
    });
  routes[`GET ${AS_METADATA_URL}`] = () =>
    Response.json({
      issuer: `https://${MCP_HOST}`,
      authorization_endpoint: AUTHORIZE_URL,
      token_endpoint: TOKEN_URL,
      registration_endpoint: REGISTER_URL,
      response_types_supported: ['code'],
    });
  routes[`POST ${REGISTER_URL}`] = () =>
    Response.json(
      {
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uris must not be empty',
      },
      { status: 400 },
    );
}

describe('DynamicStoredOAuthProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    routes = {};
    requestLog.length = 0;
    mcpServerRequiresOAuth.clear();
    vi.stubEnv('NO_PROXY', '');
    vi.stubEnv('no_proxy', '');
    vi.stubGlobal('fetch', mockFetch);
    vi.spyOn(coreEvents, 'emitFeedback').mockImplementation(() => {});
    mockLookup.mockResolvedValue([{ address: PUBLIC_IP, family: 4 }]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('aborts SDK OAuth recovery with UnauthorizedError instead of registering an empty client on 401', async () => {
    registerStandardDiscoveryAndBrokenDcrRoutes();
    const storage = createStubStorage(storedCredentials());
    vi.mocked(MCPOAuthTokenStorage).mockImplementation(
      () => storage as unknown as MCPOAuthTokenStorage,
    );

    const provider = new DynamicStoredOAuthProvider(SERVER_NAME, {
      url: MCP_SERVER_URL,
      type: 'http',
    } as MCPServerConfig);
    const transport = new StreamableHTTPClientTransport(
      new URL(MCP_SERVER_URL),
      { authProvider: provider },
    );

    let caught: unknown;
    try {
      await transport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '0.0.1' },
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(UnauthorizedError);
    expect(isAuthenticationError(caught)).toBe(true);
    expect((caught as Error).message).toContain(`/mcp auth ${SERVER_NAME}`);
    expect(requestLog).toEqual([`POST ${MCP_SERVER_URL}`]);
    expect(requestLog).not.toContain(`POST ${REGISTER_URL}`);
    expect(requestLog).not.toContain(`GET ${PRM_URL}`);
    expect(requestLog).not.toContain(`GET ${AS_METADATA_URL}`);
  });

  it('aborts SDK OAuth recovery with UnauthorizedError on 403 insufficient_scope without DCR', async () => {
    registerStandardDiscoveryAndBrokenDcrRoutes();
    routes[`POST ${MCP_SERVER_URL}`] = () =>
      new Response('Forbidden', {
        status: 403,
        headers: {
          'www-authenticate': `Bearer error="insufficient_scope", scope="tools:read", resource_metadata="${PRM_URL}"`,
        },
      });

    const storage = createStubStorage(storedCredentials());
    vi.mocked(MCPOAuthTokenStorage).mockImplementation(
      () => storage as unknown as MCPOAuthTokenStorage,
    );

    const provider = new DynamicStoredOAuthProvider(SERVER_NAME, {
      url: MCP_SERVER_URL,
      type: 'http',
    } as MCPServerConfig);
    const transport = new StreamableHTTPClientTransport(
      new URL(MCP_SERVER_URL),
      { authProvider: provider },
    );

    let caught: unknown;
    try {
      await transport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(UnauthorizedError);
    expect(isAuthenticationError(caught)).toBe(true);
    expect((caught as Error).message).toContain(`/mcp auth ${SERVER_NAME}`);
    expect(requestLog).toEqual([`POST ${MCP_SERVER_URL}`]);
    expect(requestLog).not.toContain(`POST ${REGISTER_URL}`);
  });

  it('clears the in-memory cached token after 401 so subsequent requests read refreshed credentials', async () => {
    registerStandardDiscoveryAndBrokenDcrRoutes();
    const storage = createStubStorage(storedCredentials('revoked-token'));
    vi.mocked(MCPOAuthTokenStorage).mockImplementation(
      () => storage as unknown as MCPOAuthTokenStorage,
    );

    const provider = new DynamicStoredOAuthProvider(SERVER_NAME, {
      url: MCP_SERVER_URL,
      type: 'http',
    } as MCPServerConfig);
    const transport = new StreamableHTTPClientTransport(
      new URL(MCP_SERVER_URL),
      { authProvider: provider },
    );

    // Prime cache before the server revokes the token.
    expect((await provider.tokens())?.access_token).toBe('revoked-token');
    expect((await provider.tokens())?.access_token).toBe('revoked-token');
    expect(storage.getCredentials).toHaveBeenCalledTimes(1);

    await expect(
      transport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
    ).rejects.toThrow(UnauthorizedError);

    storage.setCredentialsForTest(storedCredentials('reauthed-token'));
    const reloaded = await provider.tokens();
    expect(reloaded?.access_token).toBe('reauthed-token');
    expect(storage.getCredentials).toHaveBeenCalledTimes(2);
  });

  it('exposes non-DCR provider contract and clears cached tokens on invalidateCredentials / redirect', async () => {
    const storage = createStubStorage(storedCredentials('cached-token'));
    vi.mocked(MCPOAuthTokenStorage).mockImplementation(
      () => storage as unknown as MCPOAuthTokenStorage,
    );

    const provider = new DynamicStoredOAuthProvider(SERVER_NAME, {
      url: MCP_SERVER_URL,
      type: 'http',
    } as MCPServerConfig);

    expect(provider.redirectUrl).toBeUndefined();
    expect(
      (provider as { saveClientInformation?: unknown }).saveClientInformation,
    ).toBeUndefined();

    expect((await provider.tokens())?.access_token).toBe('cached-token');

    provider.invalidateCredentials('tokens');
    storage.setCredentialsForTest(storedCredentials('after-invalidate'));
    expect((await provider.tokens())?.access_token).toBe('after-invalidate');

    expect(() =>
      provider.redirectToAuthorization(new URL(AUTHORIZE_URL)),
    ).toThrow(UnauthorizedError);

    storage.setCredentialsForTest(storedCredentials('after-redirect-throw'));
    expect((await provider.tokens())?.access_token).toBe(
      'after-redirect-throw',
    );
  });

  it('preserves token caching within the validity buffer and omits caching when expiresAt is absent', async () => {
    const storage = createStubStorage(storedCredentials('cached-token'));
    vi.mocked(MCPOAuthTokenStorage).mockImplementation(
      () => storage as unknown as MCPOAuthTokenStorage,
    );

    const provider = new DynamicStoredOAuthProvider(SERVER_NAME, {
      url: MCP_SERVER_URL,
      type: 'http',
    } as MCPServerConfig);

    expect((await provider.tokens())?.access_token).toBe('cached-token');
    expect((await provider.tokens())?.access_token).toBe('cached-token');
    expect(storage.getCredentials).toHaveBeenCalledTimes(1);

    const noExpiryCreds = storedCredentials('no-expiry-token');
    delete noExpiryCreds.token.expiresAt;
    storage.setCredentialsForTest(noExpiryCreds);

    const uncachedProvider = new DynamicStoredOAuthProvider(SERVER_NAME, {
      url: MCP_SERVER_URL,
      type: 'http',
    } as MCPServerConfig);
    expect((await uncachedProvider.tokens())?.access_token).toBe(
      'no-expiry-token',
    );
    expect((await uncachedProvider.tokens())?.access_token).toBe(
      'no-expiry-token',
    );
    expect(storage.getCredentials).toHaveBeenCalledTimes(3);
  });

  it('connectToMcpServer emits /mcp auth prompt when stored token is rejected and oauth.enabled is false', async () => {
    registerStandardDiscoveryAndBrokenDcrRoutes();
    const storage = createStubStorage(storedCredentials('revoked-token'));
    vi.mocked(MCPOAuthTokenStorage).mockImplementation(
      () => storage as unknown as MCPOAuthTokenStorage,
    );

    const context = createMockMcpContext();
    const workspaceContext = new WorkspaceContext(process.cwd());

    await expect(
      connectToMcpServer(
        '0.0.1',
        SERVER_NAME,
        { url: MCP_SERVER_URL, type: 'http' },
        false,
        workspaceContext,
        context,
      ),
    ).rejects.toThrow(`/mcp auth ${SERVER_NAME}`);

    expect(mcpServerRequiresOAuth.get(SERVER_NAME)).toBe(true);
    expect(context.emitMcpDiagnostic).toHaveBeenCalledWith(
      'info',
      `MCP server '${SERVER_NAME}' rejected stored OAuth token. Please re-authenticate using: /mcp auth ${SERVER_NAME}`,
      undefined,
      SERVER_NAME,
    );
    expect(requestLog).not.toContain(`POST ${REGISTER_URL}`);
  });

  it('connectToMcpServer enters Gemini CLI handleAutomaticOAuth instead of SDK DCR when oauth.enabled is true', async () => {
    registerStandardDiscoveryAndBrokenDcrRoutes();
    const storage = createStubStorage(storedCredentials('revoked-token'));
    vi.mocked(MCPOAuthTokenStorage).mockImplementation(
      () => storage as unknown as MCPOAuthTokenStorage,
    );

    const authenticateSpy = vi.spyOn(
      MCPOAuthProvider.prototype,
      'authenticate',
    );
    const context = createMockMcpContext();
    const workspaceContext = new WorkspaceContext(process.cwd());

    await expect(
      connectToMcpServer(
        '0.0.1',
        SERVER_NAME,
        { url: MCP_SERVER_URL, type: 'http', oauth: { enabled: true } },
        false,
        workspaceContext,
        context,
      ),
    ).rejects.toThrow(
      `Failed to handle automatic OAuth for server '${SERVER_NAME}'`,
    );

    expect(mcpServerRequiresOAuth.get(SERVER_NAME)).toBe(true);
    expect(authenticateSpy).toHaveBeenCalledWith(
      SERVER_NAME,
      expect.objectContaining({
        enabled: true,
        authorizationUrl: AUTHORIZE_URL,
        tokenUrl: TOKEN_URL,
      }),
      MCP_SERVER_URL,
    );
    expect(getConsentForOauth).toHaveBeenCalledTimes(1);
    expect(requestLog).not.toContain(`POST ${REGISTER_URL}`);
  });
});
