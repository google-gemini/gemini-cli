/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import { URL } from 'node:url';
import { openBrowserSecurely } from '../utils/secure-browser-launcher.js';
import type { OAuthToken } from './token-storage/types.js';
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import { getErrorMessage, FatalCancellationError } from '../utils/errors.js';
import {
  OAuthUtils,
  ResourceMismatchError,
  OAuthSecurityError,
  areIssuersEqual,
  extractOAuthUrlOrigin,
  isLoopbackUrl,
  normalizeOptionalEndpointUrl,
  trimTrailingSlashes,
  validateOAuthEndpointUrl,
} from './oauth-utils.js';
import { coreEvents } from '../utils/events.js';
import { debugLogger } from '../utils/debugLogger.js';
import { getConsentForOauth } from '../utils/authConsent.js';
import {
  generatePKCEParams,
  startCallbackServer,
  getPortFromUrl,
  buildAuthorizationUrl,
  exchangeCodeForToken,
  refreshAccessToken as refreshAccessTokenShared,
  getRedirectUri,
  type OAuthFlowConfig,
  type OAuthTokenResponse,
} from '../utils/oauth-flow.js';

// Re-export types that were moved to oauth-flow.ts for backward compatibility.
export type {
  OAuthAuthorizationResponse,
  OAuthTokenResponse,
} from '../utils/oauth-flow.js';

/**
 * OAuth configuration for an MCP server.
 */
export interface MCPOAuthConfig {
  enabled?: boolean; // Whether OAuth is enabled for this server
  clientId?: string;
  clientSecret?: string;
  authorizationUrl?: string;
  issuer?: string;
  tokenUrl?: string;
  scopes?: string[];
  audiences?: string[];
  redirectUri?: string;
  tokenParamName?: string; // For SSE connections, specifies the query parameter name for the token
  registrationUrl?: string;
  authorizationResponseIssParameterSupported?: boolean;
  allowPrivateNetwork?: boolean;
}

/**
 * Dynamic client registration request (RFC 7591).
 */
export interface OAuthClientRegistrationRequest {
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  scope?: string;
}

/**
 * Dynamic client registration response (RFC 7591).
 */
export interface OAuthClientRegistrationResponse {
  client_id: string;
  client_secret?: string;
  client_id_issued_at?: number;
  client_secret_expires_at?: number;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  scope?: string;
}

/**
 * Provider for handling OAuth authentication for MCP servers.
 */
export class MCPOAuthProvider {
  private readonly tokenStorage: MCPOAuthTokenStorage;

  constructor(tokenStorage: MCPOAuthTokenStorage = new MCPOAuthTokenStorage()) {
    this.tokenStorage = tokenStorage;
  }

  /**
   * Register a client dynamically with the OAuth server.
   *
   * @param registrationUrl The client registration endpoint URL
   * @param config OAuth configuration
   * @param redirectPort The port to use for the redirect URI
   * @returns The registered client information
   */
  private async registerClient(
    registrationUrl: string,
    config: MCPOAuthConfig,
    redirectPort: number,
    mcpServerUrl?: string,
    expectedOrigin?: string,
  ): Promise<OAuthClientRegistrationResponse> {
    const allowLoopback = mcpServerUrl
      ? isLoopbackUrl(mcpServerUrl)
      : isLoopbackUrl(registrationUrl);
    const validatedRegistrationUrl = await validateOAuthEndpointUrl(
      registrationUrl,
      {
        allowLoopback,
        allowPrivateNetwork: config.allowPrivateNetwork,
        expectedOrigin,
      },
    );

    const redirectUri = getRedirectUri(config, redirectPort);

    const registrationRequest: OAuthClientRegistrationRequest = {
      client_name: 'Gemini CLI MCP Client',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none', // Public client
      scope: config.scopes?.join(' ') || '',
    };

    const response = await fetch(validatedRegistrationUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(registrationRequest),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Client registration failed: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    return (await response.json()) as OAuthClientRegistrationResponse;
  }

  /**
   * Discover OAuth configuration from an MCP server URL.
   *
   * @param mcpServerUrl The MCP server URL
   * @returns OAuth configuration if discovered, null otherwise
   */
  private async discoverOAuthFromMCPServer(
    mcpServerUrl: string,
    options?: { allowPrivateNetwork?: boolean },
  ): Promise<MCPOAuthConfig | null> {
    // Use the full URL with path preserved for OAuth discovery
    return OAuthUtils.discoverOAuthConfig(mcpServerUrl, options);
  }

  private async discoverAuthServerMetadataForRegistration(
    issuer: string,
    mcpServerUrl?: string,
    options?: { allowPrivateNetwork?: boolean },
  ): Promise<{
    issuerUrl: string;
    metadata: NonNullable<
      Awaited<ReturnType<typeof OAuthUtils.discoverAuthorizationServerMetadata>>
    >;
  }> {
    const allowLoopback = mcpServerUrl
      ? isLoopbackUrl(mcpServerUrl)
      : isLoopbackUrl(issuer);
    const authUrl = new URL(issuer);

    // Preserve path components for issuers with path-based discovery (e.g., Keycloak)
    // Extract issuer by removing the OIDC protocol-specific path suffix
    // For example: http://localhost:8888/realms/my-realm/protocol/openid-connect/auth
    //           -> http://localhost:8888/realms/my-realm
    const oidcPatterns = [
      '/protocol/openid-connect/auth',
      '/protocol/openid-connect/authorize',
      '/oauth2/authorize',
      '/oauth/authorize',
      '/authorize',
    ];

    let pathname = trimTrailingSlashes(authUrl.pathname);
    for (const pattern of oidcPatterns) {
      if (pathname.endsWith(pattern)) {
        pathname = pathname.slice(0, -pattern.length);
        break;
      }
    }

    const issuerCandidates = new Set<string>();
    if (pathname) {
      issuerCandidates.add(`${authUrl.origin}${pathname}`);

      const versionSegmentPattern = /^v\d+(\.\d+)?$/i;
      const segments = pathname.split('/').filter(Boolean);
      const lastSegment = segments.at(-1);
      if (lastSegment && versionSegmentPattern.test(lastSegment)) {
        const withoutVersionPath = segments.slice(0, -1);
        if (withoutVersionPath.length) {
          issuerCandidates.add(
            `${authUrl.origin}/${withoutVersionPath.join('/')}`,
          );
        }
      }
    }
    issuerCandidates.add(authUrl.origin);

    const attemptedIssuers = Array.from(issuerCandidates);
    let selectedIssuer = attemptedIssuers[0];
    let discoveredMetadata: NonNullable<
      Awaited<ReturnType<typeof OAuthUtils.discoverAuthorizationServerMetadata>>
    > | null = null;

    for (const issuerCandidate of attemptedIssuers) {
      debugLogger.debug(`   Trying issuer URL: ${issuerCandidate}`);
      const metadata = await OAuthUtils.discoverAuthorizationServerMetadata(
        issuerCandidate,
        {
          allowLoopback,
          ...(options?.allowPrivateNetwork !== undefined
            ? { allowPrivateNetwork: options.allowPrivateNetwork }
            : {}),
        },
      );
      if (metadata) {
        selectedIssuer = issuerCandidate;
        discoveredMetadata = metadata;
        break;
      }
    }

    if (!discoveredMetadata) {
      throw new Error(
        `Failed to fetch authorization server metadata for client registration (attempted issuers: ${attemptedIssuers.join(', ')})`,
      );
    }

    normalizeOptionalEndpointUrl(
      discoveredMetadata.registration_endpoint,
      'registration_endpoint',
    );

    debugLogger.debug(`   Selected issuer URL: ${selectedIssuer}`);
    return {
      issuerUrl: selectedIssuer,
      metadata: discoveredMetadata,
    };
  }

  /**
   * Build the OAuth resource parameter from an MCP server URL, if available.
   * Returns undefined if the URL is not provided or cannot be processed.
   */
  private buildResourceParam(mcpServerUrl?: string): string | undefined {
    if (!mcpServerUrl) return undefined;
    try {
      return OAuthUtils.buildResourceParameter(mcpServerUrl);
    } catch (error) {
      debugLogger.warn(
        `Could not add resource parameter: ${getErrorMessage(error)}`,
      );
      return undefined;
    }
  }

  /**
   * Refresh an access token using a refresh token.
   *
   * @param config OAuth configuration
   * @param refreshToken The refresh token
   * @param tokenUrl The token endpoint URL
   * @param mcpServerUrl The MCP server URL to use as the resource parameter
   * @returns The new token response
   */
  async refreshAccessToken(
    config: MCPOAuthConfig,
    refreshToken: string,
    tokenUrl: string,
    mcpServerUrl?: string,
  ): Promise<OAuthTokenResponse> {
    if (!config.clientId) {
      throw new Error('Missing required clientId for token refresh');
    }

    const pinnedRefreshUrl =
      config.tokenUrl ?? config.issuer ?? config.authorizationUrl;
    const expectedOrigin = pinnedRefreshUrl
      ? extractOAuthUrlOrigin(pinnedRefreshUrl, 'token_endpoint')
      : undefined;

    return refreshAccessTokenShared(
      {
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        scopes: config.scopes,
        audiences: config.audiences,
      },
      refreshToken,
      tokenUrl,
      this.buildResourceParam(mcpServerUrl),
      {
        allowPrivateNetwork: config.allowPrivateNetwork,
        expectedOrigin,
      },
    );
  }

  /**
   * Perform the full OAuth authorization code flow with PKCE.
   *
   * @param serverName The name of the MCP server
   * @param config OAuth configuration
   * @param mcpServerUrl Optional MCP server URL for OAuth discovery
   * @param messageHandler Optional handler for displaying user-facing messages
   * @returns The obtained OAuth token
   */
  async authenticate(
    serverName: string,
    config: MCPOAuthConfig,
    mcpServerUrl?: string,
  ): Promise<OAuthToken> {
    // Helper function to display messages through handler or fallback to console.log
    const displayMessage = (message: string) => {
      coreEvents.emitFeedback('info', message);
    };

    const mergeDiscoveredConfig = (
      current: MCPOAuthConfig,
      discovered: MCPOAuthConfig,
    ): MCPOAuthConfig => {
      if (
        current.issuer &&
        (!discovered.issuer ||
          !areIssuersEqual(discovered.issuer, current.issuer))
      ) {
        throw new OAuthSecurityError(
          `Discovered OAuth issuer "${discovered.issuer ?? ''}" does not match configured issuer "${current.issuer}".`,
        );
      }
      const endpointChecks: Array<{
        configuredUrl: string | undefined;
        discoveredUrl: string | undefined;
        label: string;
        field: string;
      }> = [
        {
          configuredUrl: current.authorizationUrl,
          discoveredUrl: discovered.authorizationUrl,
          label: 'authorization_endpoint',
          field: 'authorizationUrl',
        },
        {
          configuredUrl: current.tokenUrl,
          discoveredUrl: discovered.tokenUrl,
          label: 'token_endpoint',
          field: 'tokenUrl',
        },
      ];
      for (const check of endpointChecks) {
        if (check.configuredUrl && check.discoveredUrl) {
          const configuredOrigin = extractOAuthUrlOrigin(
            check.configuredUrl,
            check.label,
          );
          const discoveredEndpointOrigin = extractOAuthUrlOrigin(
            check.discoveredUrl,
            check.label,
          );
          if (configuredOrigin !== discoveredEndpointOrigin) {
            throw new OAuthSecurityError(
              `Configured OAuth ${check.field} origin "${configuredOrigin}" does not match discovered origin "${discoveredEndpointOrigin}".`,
            );
          }
        }
      }
      const configuredRegistrationUrl = normalizeOptionalEndpointUrl(
        current.registrationUrl,
        'registration_endpoint',
      );
      const discoveredRegistrationUrl = normalizeOptionalEndpointUrl(
        discovered.registrationUrl,
        'registration_endpoint',
      );
      if (
        configuredRegistrationUrl !== undefined &&
        discoveredRegistrationUrl !== undefined
      ) {
        const configuredRegOrigin = extractOAuthUrlOrigin(
          configuredRegistrationUrl,
          'registration_endpoint',
        );
        const discoveredRegOrigin = extractOAuthUrlOrigin(
          discoveredRegistrationUrl,
          'registration_endpoint',
        );
        if (configuredRegOrigin !== discoveredRegOrigin) {
          throw new OAuthSecurityError(
            `Configured OAuth registrationUrl origin "${configuredRegOrigin}" does not match discovered origin "${discoveredRegOrigin}".`,
          );
        }
      }
      const mergedRegistrationUrl =
        configuredRegistrationUrl ?? discoveredRegistrationUrl;
      return {
        ...current,
        authorizationUrl:
          current.authorizationUrl || discovered.authorizationUrl,
        issuer: current.issuer || discovered.issuer,
        tokenUrl: current.tokenUrl || discovered.tokenUrl,
        scopes: current.scopes || discovered.scopes || [],
        registrationUrl: mergedRegistrationUrl,
        authorizationResponseIssParameterSupported:
          current.authorizationResponseIssParameterSupported ??
          discovered.authorizationResponseIssParameterSupported,
        // Preserve existing client credentials
        clientId: current.clientId,
        clientSecret: current.clientSecret,
      };
    };

    // If authorization URL or token URL is missing, try to discover OAuth configuration
    if ((!config.authorizationUrl || !config.tokenUrl) && mcpServerUrl) {
      debugLogger.debug(`Starting OAuth for MCP server "${serverName}"…
✓ Incomplete OAuth endpoints; using OAuth discovery`);

      // First check if the server requires authentication via WWW-Authenticate header
      let discoveredViaWWWAuth = false;
      try {
        const headers: HeadersInit = OAuthUtils.isSSEEndpoint(mcpServerUrl)
          ? { Accept: 'text/event-stream' }
          : { Accept: 'application/json' };

        const response = await fetch(mcpServerUrl, {
          method: 'HEAD',
          headers,
        });

        if (response.status === 401 || response.status === 307) {
          const wwwAuthenticate = response.headers.get('www-authenticate');

          if (wwwAuthenticate) {
            const discoveredConfig =
              await OAuthUtils.discoverOAuthFromWWWAuthenticate(
                wwwAuthenticate,
                mcpServerUrl,
                { allowPrivateNetwork: config.allowPrivateNetwork },
              );
            if (discoveredConfig) {
              config = mergeDiscoveredConfig(config, discoveredConfig);
              discoveredViaWWWAuth = true;
            }
          }
        }
      } catch (error) {
        // Re-throw security validation errors
        if (
          error instanceof ResourceMismatchError ||
          error instanceof OAuthSecurityError
        ) {
          throw error;
        }

        debugLogger.debug(
          `Failed to check endpoint for authentication requirements: ${getErrorMessage(error)}`,
        );
      }

      // If we still don't have full OAuth config, try the standard discovery
      if (
        !discoveredViaWWWAuth &&
        (!config.authorizationUrl || !config.tokenUrl)
      ) {
        const discoveredConfig = await this.discoverOAuthFromMCPServer(
          mcpServerUrl,
          { allowPrivateNetwork: config.allowPrivateNetwork },
        );
        if (discoveredConfig) {
          config = mergeDiscoveredConfig(config, discoveredConfig);
        } else {
          throw new Error(
            'Failed to discover OAuth configuration from MCP server',
          );
        }
      }
    }

    // Validate authorization, token, and registration endpoint URLs and enforce
    // origin pinning before requesting user consent or starting local listeners
    if (!config.authorizationUrl || !config.tokenUrl) {
      throw new Error(
        'Missing required OAuth configuration after discovery and registration',
      );
    }

    const allowLoopback = mcpServerUrl
      ? isLoopbackUrl(mcpServerUrl)
      : isLoopbackUrl(config.authorizationUrl) ||
        isLoopbackUrl(config.tokenUrl);

    const validatedAuthUrl = await validateOAuthEndpointUrl(
      config.authorizationUrl,
      {
        allowLoopback,
        allowPrivateNetwork: config.allowPrivateNetwork,
      },
    );
    const authOrigin = new URL(validatedAuthUrl).origin;

    const validatedTokenUrl = await validateOAuthEndpointUrl(config.tokenUrl, {
      allowLoopback,
      allowPrivateNetwork: config.allowPrivateNetwork,
    });
    const tokenOrigin = new URL(validatedTokenUrl).origin;

    const configuredRegistrationUrl = normalizeOptionalEndpointUrl(
      config.registrationUrl,
      'registration_endpoint',
    );
    config = { ...config, registrationUrl: configuredRegistrationUrl };
    let registrationOrigin: string | undefined;
    if (configuredRegistrationUrl !== undefined) {
      const validatedRegistrationUrl = await validateOAuthEndpointUrl(
        configuredRegistrationUrl,
        {
          allowLoopback,
          allowPrivateNetwork: config.allowPrivateNetwork,
        },
      );
      registrationOrigin = new URL(validatedRegistrationUrl).origin;
    }

    // Obtain user consent displaying target origin(s) strictly BEFORE starting
    // the callback server or performing Dynamic Client Registration
    const originParts = [`Authorization origin: ${authOrigin}`];
    if (tokenOrigin !== authOrigin) {
      originParts.push(`Token origin: ${tokenOrigin}`);
    }
    if (
      !config.clientId &&
      registrationOrigin &&
      registrationOrigin !== authOrigin &&
      registrationOrigin !== tokenOrigin
    ) {
      originParts.push(`Registration origin: ${registrationOrigin}`);
    }
    const originDetails = originParts.join(', ');
    const userConsent = await getConsentForOauth(
      `Authentication required for MCP Server: '${serverName}' (${originDetails}).`,
    );
    if (!userConsent) {
      throw new FatalCancellationError('Authentication cancelled by user.');
    }

    // Generate PKCE parameters
    const pkceParams = generatePKCEParams();

    // Determine preferred port from redirectUri if available
    const preferredPort = getPortFromUrl(config.redirectUri);

    // Start callback server first to allocate port
    // Pass config.issuer for RFC 9207 Authorization Server Issuer Identification / Mix-Up defense
    debugLogger.debug(
      `Starting callback server for "${serverName}" (expected issuer: ${config.issuer || 'none'})...`,
    );
    // RFC 9207: discovered metadata (or an explicit user setting) provides an
    // explicit boolean. When the issuer was configured explicitly without
    // discovery metadata, the "iss" parameter remains required by default.
    const requireIssInResponse =
      config.authorizationResponseIssParameterSupported ??
      Boolean(config.issuer);
    const callbackServer = startCallbackServer(
      pkceParams.state,
      preferredPort,
      config.issuer,
      requireIssInResponse,
    );
    callbackServer.response.catch(() => {});

    let code: string;
    let redirectPort: number;
    let flowConfig: OAuthFlowConfig;
    let resource: string | undefined;

    try {
      // Wait for server to start and get the allocated port
      // We need this port for client registration and auth URL building
      redirectPort = await callbackServer.port;
      debugLogger.debug(`Callback server listening on port ${redirectPort}`);

      // If no client ID is provided, try dynamic client registration
      if (!config.clientId) {
        let registrationUrl = config.registrationUrl;

        // If no registration URL was previously discovered, try to discover it
        if (!registrationUrl) {
          // Use the issuer to discover registration endpoint
          if (!config.issuer) {
            throw new Error(
              'Cannot perform dynamic registration without issuer',
            );
          }

          debugLogger.debug('→ Attempting dynamic client registration...');
          const { metadata: authServerMetadata } =
            await this.discoverAuthServerMetadataForRegistration(
              config.issuer,
              mcpServerUrl,
              { allowPrivateNetwork: config.allowPrivateNetwork },
            );
          registrationUrl = normalizeOptionalEndpointUrl(
            authServerMetadata.registration_endpoint,
            'registration_endpoint',
          );
        }

        // Register client if registration endpoint is available
        if (registrationUrl) {
          const clientRegistration = await this.registerClient(
            registrationUrl,
            config,
            redirectPort,
            mcpServerUrl,
          );

          config.clientId = clientRegistration.client_id;
          if (clientRegistration.client_secret) {
            config.clientSecret = clientRegistration.client_secret;
          }

          debugLogger.debug('✓ Dynamic client registration successful');
        } else {
          throw new Error(
            'No client ID provided and dynamic registration not supported',
          );
        }
      }

      // Validate configuration
      if (!config.clientId || !config.authorizationUrl || !config.tokenUrl) {
        throw new Error(
          'Missing required OAuth configuration after discovery and registration',
        );
      }

      // Build flow config for shared utilities
      flowConfig = {
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        authorizationUrl: config.authorizationUrl,
        tokenUrl: config.tokenUrl,
        scopes: config.scopes,
        audiences: config.audiences,
        redirectUri: config.redirectUri,
      };

      // Build authorization URL
      resource = this.buildResourceParam(mcpServerUrl);
      const authUrl = buildAuthorizationUrl(
        flowConfig,
        pkceParams,
        redirectPort,
        resource,
      );

      displayMessage(`→ Opening your browser for OAuth sign-in...

If the browser does not open, copy and paste this URL into your browser:
${authUrl}

💡 TIP: Triple-click to select the entire URL, then copy and paste it into your browser.
⚠️  Make sure to copy the COMPLETE URL - it may wrap across multiple lines.`);

      // Open browser securely (callback server is already running)
      try {
        await openBrowserSecurely(authUrl);
      } catch (error) {
        debugLogger.warn(
          'Failed to open browser automatically:',
          getErrorMessage(error),
        );
      }

      // Wait for callback
      ({ code } = await callbackServer.response);
    } catch (error) {
      callbackServer.cancel?.(error instanceof Error ? error : undefined);
      throw error;
    }

    debugLogger.debug(
      '✓ Authorization code received, exchanging for tokens...',
    );

    // Exchange code for tokens
    const tokenResponse = await exchangeCodeForToken(
      flowConfig,
      code,
      pkceParams.codeVerifier,
      redirectPort,
      resource,
      {
        allowPrivateNetwork: config.allowPrivateNetwork,
        expectedOrigin: tokenOrigin,
      },
    );

    // Convert to our token format
    if (!tokenResponse.access_token) {
      throw new Error('No access token received from token endpoint');
    }

    const token: OAuthToken = {
      accessToken: tokenResponse.access_token,
      tokenType: tokenResponse.token_type || 'Bearer',
      refreshToken: tokenResponse.refresh_token,
      scope: tokenResponse.scope,
    };

    if (tokenResponse.expires_in) {
      token.expiresAt = Date.now() + tokenResponse.expires_in * 1000;
    }

    // Save token
    try {
      await this.tokenStorage.saveToken(
        serverName,
        token,
        config.clientId,
        config.tokenUrl,
        mcpServerUrl,
      );
      debugLogger.debug('✓ Authentication successful! Token saved.');

      // Verify token was saved
      const savedToken = await this.tokenStorage.getCredentials(serverName);
      if (savedToken && savedToken.token && savedToken.token.accessToken) {
        // Avoid leaking token material; log a short SHA-256 fingerprint instead.
        const tokenFingerprint = crypto
          .createHash('sha256')
          .update(savedToken.token.accessToken)
          .digest('hex')
          .slice(0, 8);
        debugLogger.debug(
          `✓ Token verification successful (fingerprint: ${tokenFingerprint})`,
        );
      } else {
        debugLogger.warn(
          'Token verification failed: token not found or invalid after save',
        );
      }
    } catch (saveError) {
      debugLogger.error('Failed to save auth token.', saveError);
      throw saveError;
    }

    return token;
  }

  /**
   * Get a valid access token for an MCP server, refreshing if necessary.
   *
   * @param serverName The name of the MCP server
   * @param config OAuth configuration
   * @returns A valid access token or null if not authenticated
   */
  async getValidToken(
    serverName: string,
    config: MCPOAuthConfig,
  ): Promise<string | null> {
    debugLogger.debug(`Getting valid token for server: ${serverName}`);
    const credentials = await this.tokenStorage.getCredentials(serverName);

    if (!credentials) {
      debugLogger.debug(`No credentials found for server: ${serverName}`);
      return null;
    }

    const { token } = credentials;
    debugLogger.debug(
      `Found token for server: ${serverName}, expired: ${this.tokenStorage.isTokenExpired(token)}`,
    );

    // Check if token is expired
    if (!this.tokenStorage.isTokenExpired(token)) {
      debugLogger.debug(`Returning valid token for server: ${serverName}`);
      return token.accessToken;
    }

    // Try to refresh if we have a refresh token. Fall back to the client ID
    // persisted during dynamic client registration when the static config
    // does not provide one.
    const clientId = config.clientId ?? credentials.clientId;
    if (token.refreshToken && clientId && credentials.tokenUrl) {
      try {
        debugLogger.log(
          `Refreshing expired token for MCP server: ${serverName}`,
        );

        const newTokenResponse = await this.refreshAccessToken(
          { ...config, clientId },
          token.refreshToken,
          credentials.tokenUrl,
          credentials.mcpServerUrl,
        );

        // Update stored token
        const newToken: OAuthToken = {
          accessToken: newTokenResponse.access_token,
          tokenType: newTokenResponse.token_type,
          refreshToken: newTokenResponse.refresh_token || token.refreshToken,
          scope: newTokenResponse.scope || token.scope,
        };

        if (newTokenResponse.expires_in) {
          newToken.expiresAt = Date.now() + newTokenResponse.expires_in * 1000;
        }

        await this.tokenStorage.saveToken(
          serverName,
          newToken,
          clientId,
          credentials.tokenUrl,
          credentials.mcpServerUrl,
        );

        return newToken.accessToken;
      } catch (error) {
        coreEvents.emitFeedback(
          'error',
          'Failed to refresh auth token.',
          error,
        );
        // Remove invalid token
        await this.tokenStorage.deleteCredentials(serverName);
      }
    }

    return null;
  }
  async getValidTokenWithMetadata(
    serverName: string,
    config: MCPOAuthConfig,
  ): Promise<{
    accessToken: string;
    tokenType: string;
    expiresAt?: number;
    scope?: string;
    refreshToken?: string;
  } | null> {
    const credentials = await this.tokenStorage.getCredentials(serverName);
    if (!credentials) return null;

    let current = credentials.token;

    if (this.tokenStorage.isTokenExpired(current)) {
      const clientId = config.clientId ?? credentials.clientId;
      if (current.refreshToken && clientId && credentials.tokenUrl) {
        try {
          const newTokenResponse = await this.refreshAccessToken(
            { ...config, clientId },
            current.refreshToken,
            credentials.tokenUrl,
            credentials.mcpServerUrl,
          );

          const refreshed: OAuthToken = {
            accessToken: newTokenResponse.access_token,
            tokenType: newTokenResponse.token_type,
            refreshToken:
              newTokenResponse.refresh_token || current.refreshToken,
            scope: newTokenResponse.scope || current.scope,
          };

          if (newTokenResponse.expires_in) {
            refreshed.expiresAt =
              Date.now() + newTokenResponse.expires_in * 1000;
          }

          await this.tokenStorage.saveToken(
            serverName,
            refreshed,
            clientId,
            credentials.tokenUrl,
            credentials.mcpServerUrl,
          );

          current = refreshed;
        } catch (error) {
          coreEvents.emitFeedback(
            'error',
            'Failed to refresh auth token.',
            error,
          );
          await this.tokenStorage.deleteCredentials(serverName);
          return null;
        }
      } else {
        return null;
      }
    }

    return {
      accessToken: current.accessToken,
      tokenType: current.tokenType || 'Bearer',
      expiresAt: current.expiresAt,
      scope: current.scope,
      refreshToken: current.refreshToken,
    };
  }
}
