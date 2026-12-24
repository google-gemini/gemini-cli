/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { act } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import {
  IdeClient,
  IDEConnectionStatus,
  ideContextStore,
  getIdeConnectionDir,
  makeFakeConfig,
  type Config,
} from '@google/gemini-cli-core';
import { initializeApp } from '../../core/initializer.js';
import {
  applyIdeTrustToSettings,
  syncInitialIdeTrust,
} from '../../core/ideTrust.js';
import { resolveFolderTrustForSandbox } from '../../utils/sandboxFolderTrust.js';
import { LoadedSettings } from '../../config/settings.js';
import { performInitialAuth } from '../../core/auth.js';
import { validateTheme } from '../../core/theme.js';
import { useFolderTrust } from './useFolderTrust.js';
import { useIdeTrustListener } from './useIdeTrustListener.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { createMockSettings } from '../../test-utils/settings.js';
import { render } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import {
  TrustLevel,
  resetTrustedFoldersForTesting,
} from '../../config/trustedFolders.js';

vi.mock('../../core/auth.js', () => ({
  performInitialAuth: vi.fn(),
}));

vi.mock('../../core/theme.js', () => ({
  validateTheme: vi.fn(),
}));

vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    logCliConfiguration: vi.fn(),
    logIdeConnection: vi.fn(),
    FolderTrustDiscoveryService: {
      discover: vi.fn(() => new Promise(() => {})),
    },
  };
});

interface MockIdeCompanionServer {
  port: number;
  authToken: string;
  close: () => Promise<void>;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : undefined;
}

/**
 * Starts a minimal local MCP HTTP server mirroring
 * `packages/vscode-ide-companion/src/ide-server.ts`, including sending the
 * initial `ide/contextUpdate` notification via `setImmediate` when the client
 * opens its SSE GET `/mcp` stream.
 */
async function startMockIdeCompanionServer(
  isWorkspaceTrustedInIde: boolean,
): Promise<MockIdeCompanionServer> {
  const authToken = randomUUID();
  const transports: Record<string, StreamableHTTPServerTransport> = {};
  const sessionsWithInitialNotification = new Set<string>();

  const server = http.createServer(async (req, res) => {
    if (req.url !== '/mcp') {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${authToken}`) {
      res.statusCode = 401;
      res.end('Unauthorized');
      return;
    }

    const sessionIdHeader = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sessionIdHeader)
      ? sessionIdHeader[0]
      : sessionIdHeader;

    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      let transport: StreamableHTTPServerTransport;
      if (sessionId && transports[sessionId]) {
        transport = transports[sessionId];
      } else if (!sessionId && isInitializeRequest(body)) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId) => {
            transports[newSessionId] = transport;
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) {
            sessionsWithInitialNotification.delete(transport.sessionId);
            delete transports[transport.sessionId];
          }
        };
        const mcpServer = new McpServer(
          { name: 'mock-ide-companion', version: '1.0.0' },
          { capabilities: { logging: {} } },
        );
        await mcpServer.connect(transport);
      } else {
        res.statusCode = 400;
        res.end();
        return;
      }
      await transport.handleRequest(req, res, body);
      return;
    }

    if (req.method === 'GET') {
      if (!sessionId || !transports[sessionId]) {
        res.statusCode = 400;
        res.end();
        return;
      }
      const transport = transports[sessionId];
      const maybeSendInitialNotification = () => {
        if (
          res.statusCode === 200 &&
          !sessionsWithInitialNotification.has(sessionId)
        ) {
          sessionsWithInitialNotification.add(sessionId);
          setImmediate(() => {
            if (transports[sessionId] === transport) {
              void transport.send({
                jsonrpc: '2.0',
                method: 'ide/contextUpdate',
                params: {
                  workspaceState: {
                    openFiles: [],
                    isTrusted: isWorkspaceTrustedInIde,
                  },
                },
              });
            }
          });
        }
      };

      const originalFlushHeaders = res.flushHeaders.bind(res);
      res.flushHeaders = () => {
        originalFlushHeaders();
        maybeSendInitialNotification();
      };

      await transport.handleRequest(req, res);
      if (!res.writableEnded) {
        maybeSendInitialNotification();
      }
      return;
    }

    res.statusCode = 405;
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind mock IDE companion server');
  }

  return {
    port: address.port,
    authToken,
    close: async () => {
      await Promise.allSettled(Object.values(transports).map((t) => t.close()));
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

function resetIdeClientSingleton(): void {
  (
    IdeClient as unknown as { instancePromise: Promise<IdeClient> | null }
  ).instancePromise = null;
}

describe('IDE workspace trust startup synchronization', () => {
  let tmpBase: string;
  let parentDir: string;
  let workspaceDir: string;
  let trustedFoldersPath: string;
  let portFilePath: string | undefined;
  let mockServer: MockIdeCompanionServer | undefined;

  const originalStdoutIsTTY = process.stdout.isTTY;
  const originalStdinIsTTY = process.stdin.isTTY;

  async function setupMockIdeServer(isTrustedInIde: boolean): Promise<void> {
    if (mockServer) {
      await mockServer.close();
    }
    if (portFilePath) {
      try {
        fs.unlinkSync(portFilePath);
      } catch {
        // Ignore missing port file
      }
    }

    mockServer = await startMockIdeCompanionServer(isTrustedInIde);

    const portDir = getIdeConnectionDir();
    fs.mkdirSync(portDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(portDir, 0o700);
    portFilePath = path.join(
      portDir,
      `gemini-ide-server-${process.pid}-${mockServer.port}.json`,
    );
    fs.writeFileSync(
      portFilePath,
      JSON.stringify({
        port: mockServer.port,
        workspacePath: workspaceDir,
        authToken: mockServer.authToken,
        ideInfo: { name: 'vscode', displayName: 'VS Code' },
      }),
      { mode: 0o600 },
    );

    vi.stubEnv('TERM_PROGRAM', 'vscode');
    vi.stubEnv('GEMINI_CLI_IDE_PID', String(process.pid));
    vi.stubEnv('GEMINI_CLI_IDE_SERVER_PORT', String(mockServer.port));
    vi.stubEnv('GEMINI_CLI_IDE_WORKSPACE_PATH', workspaceDir);
    vi.stubEnv('GEMINI_CLI_IDE_AUTH_TOKEN', mockServer.authToken);
  }

  beforeEach(async () => {
    resetIdeClientSingleton();
    ideContextStore.clear();
    resetTrustedFoldersForTesting();

    vi.mocked(performInitialAuth).mockResolvedValue({
      authError: null,
      accountSuspensionInfo: null,
    });
    vi.mocked(validateTheme).mockReturnValue(null);

    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-ide-trust-test-'));
    parentDir = path.join(tmpBase, 'parent');
    workspaceDir = path.join(parentDir, 'new-folder');
    fs.mkdirSync(workspaceDir, { recursive: true });
    trustedFoldersPath = path.join(tmpBase, 'trustedFolders.json');

    await setupMockIdeServer(true);

    vi.stubEnv('GEMINI_CLI_TRUSTED_FOLDERS_PATH', trustedFoldersPath);
    vi.stubEnv('GEMINI_CLI_TRUST_WORKSPACE', '');
    vi.stubEnv('GEMINI_RESTRICTED_MODE', '');
    vi.stubEnv('CI', '');
    vi.stubEnv('GITHUB_ACTIONS', '');

    vi.spyOn(process, 'cwd').mockReturnValue(workspaceDir);
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
      writable: true,
    });
  });

  afterEach(async () => {
    try {
      const ideClient = await IdeClient.getInstance();
      await ideClient.disconnect();
    } catch {
      // Ignore disconnect errors during cleanup
    }
    resetIdeClientSingleton();
    ideContextStore.clear();
    resetTrustedFoldersForTesting();

    if (mockServer) {
      await mockServer.close();
      mockServer = undefined;
    }
    if (portFilePath) {
      try {
        fs.unlinkSync(portFilePath);
      } catch {
        // Ignore missing port file
      }
      portFilePath = undefined;
    }
    if (tmpBase) {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }

    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    Object.defineProperty(process.stdout, 'isTTY', {
      value: originalStdoutIsTTY,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(process.stdin, 'isTTY', {
      value: originalStdinIsTTY,
      configurable: true,
      writable: true,
    });
  });

  it('does not show /permissions warning or IdeTrustChangeDialog restart loop when VS Code trusts a folder whose parent is DO_NOT_TRUST locally', async () => {
    fs.writeFileSync(
      trustedFoldersPath,
      JSON.stringify({ [fs.realpathSync(parentDir)]: TrustLevel.DO_NOT_TRUST }),
    );

    const settings = createMockSettings({
      ide: { enabled: true },
      security: {
        folderTrust: { enabled: true },
        auth: { selectedType: 'gemini-api-key' },
      },
    });
    const config = makeFakeConfig({
      targetDir: workspaceDir,
      ideMode: true,
      folderTrust: true,
    }) as unknown as Config;

    await initializeApp(config, settings);

    const onTrustChange = vi.fn();
    const addItem = vi.fn();
    let folderTrustResult!: ReturnType<typeof useFolderTrust>;
    let ideTrustResult!: ReturnType<typeof useIdeTrustListener>;

    function StartupTrustHarness() {
      folderTrustResult = useFolderTrust(settings, onTrustChange, addItem);
      ideTrustResult = useIdeTrustListener();
      return null;
    }

    const ideClient = await IdeClient.getInstance();
    let unmount!: () => void;
    await act(async () => {
      ({ unmount } = await render(
        <SettingsContext.Provider value={settings}>
          <StartupTrustHarness />
        </SettingsContext.Provider>,
      ));
    });

    try {
      await waitFor(() => {
        expect(ideClient.getConnectionStatus().status).toBe(
          IDEConnectionStatus.Connected,
        );
        expect(ideContextStore.get()?.workspaceState?.isTrusted).toBe(true);
        expect(ideTrustResult.isIdeTrusted).toBe(true);
      });

      const showedPermissionsWarning = addItem.mock.calls.some(
        ([item]) =>
          typeof item?.text === 'string' && item.text.includes('/permissions'),
      );

      expect({
        isTrusted: folderTrustResult.isTrusted,
        showedPermissionsWarning,
        needsRestart: ideTrustResult.needsRestart,
      }).toEqual({
        isTrusted: true,
        showedPermissionsWarning: false,
        needsRestart: false,
      });
    } finally {
      unmount();
    }
  });

  it('does not open FolderTrustDialog when VS Code already trusts a brand-new folder absent from trustedFolders.json', async () => {
    fs.writeFileSync(trustedFoldersPath, JSON.stringify({}));

    const settings = createMockSettings({
      ide: { enabled: true },
      security: {
        folderTrust: { enabled: true },
        auth: { selectedType: 'gemini-api-key' },
      },
    });
    const config = makeFakeConfig({
      targetDir: workspaceDir,
      ideMode: true,
      folderTrust: true,
    }) as unknown as Config;

    await initializeApp(config, settings);

    const onTrustChange = vi.fn();
    const addItem = vi.fn();
    let folderTrustResult!: ReturnType<typeof useFolderTrust>;
    let ideTrustResult!: ReturnType<typeof useIdeTrustListener>;

    function StartupTrustHarness() {
      folderTrustResult = useFolderTrust(settings, onTrustChange, addItem);
      ideTrustResult = useIdeTrustListener();
      return null;
    }

    const ideClient = await IdeClient.getInstance();
    let unmount!: () => void;
    await act(async () => {
      ({ unmount } = await render(
        <SettingsContext.Provider value={settings}>
          <StartupTrustHarness />
        </SettingsContext.Provider>,
      ));
    });

    try {
      await waitFor(() => {
        expect(ideClient.getConnectionStatus().status).toBe(
          IDEConnectionStatus.Connected,
        );
        expect(ideContextStore.get()?.workspaceState?.isTrusted).toBe(true);
        expect(ideTrustResult.isIdeTrusted).toBe(true);
      });

      expect({
        isTrusted: folderTrustResult.isTrusted,
        isFolderTrustDialogOpen: folderTrustResult.isFolderTrustDialogOpen,
        needsRestart: ideTrustResult.needsRestart,
      }).toEqual({
        isTrusted: true,
        isFolderTrustDialogOpen: false,
        needsRestart: false,
      });
    } finally {
      unmount();
    }
  });

  it('respects untrusted IDE workspace without triggering restart loop when folder is absent from trustedFolders.json', async () => {
    await setupMockIdeServer(false);
    fs.writeFileSync(trustedFoldersPath, JSON.stringify({}));

    const settings = createMockSettings({
      ide: { enabled: true },
      security: {
        folderTrust: { enabled: true },
        auth: { selectedType: 'gemini-api-key' },
      },
    });
    const config = makeFakeConfig({
      targetDir: workspaceDir,
      ideMode: true,
      folderTrust: true,
    }) as unknown as Config;

    await initializeApp(config, settings);

    const onTrustChange = vi.fn();
    const addItem = vi.fn();
    let folderTrustResult!: ReturnType<typeof useFolderTrust>;
    let ideTrustResult!: ReturnType<typeof useIdeTrustListener>;

    function StartupTrustHarness() {
      folderTrustResult = useFolderTrust(settings, onTrustChange, addItem);
      ideTrustResult = useIdeTrustListener();
      return null;
    }

    const ideClient = await IdeClient.getInstance();
    let unmount!: () => void;
    await act(async () => {
      ({ unmount } = await render(
        <SettingsContext.Provider value={settings}>
          <StartupTrustHarness />
        </SettingsContext.Provider>,
      ));
    });

    try {
      await waitFor(() => {
        expect(ideClient.getConnectionStatus().status).toBe(
          IDEConnectionStatus.Connected,
        );
        expect(ideContextStore.get()?.workspaceState?.isTrusted).toBe(false);
        expect(ideTrustResult.isIdeTrusted).toBe(false);
      });

      const showedPermissionsWarning = addItem.mock.calls.some(
        ([item]) =>
          typeof item?.text === 'string' && item.text.includes('/permissions'),
      );

      expect({
        isTrusted: folderTrustResult.isTrusted,
        isFolderTrustDialogOpen: folderTrustResult.isFolderTrustDialogOpen,
        showedPermissionsWarning,
        needsRestart: ideTrustResult.needsRestart,
      }).toEqual({
        isTrusted: false,
        isFolderTrustDialogOpen: false,
        showedPermissionsWarning: true,
        needsRestart: false,
      });
    } finally {
      unmount();
    }
  });

  it('loads workspace settings, workspace .env, and resolves Seatbelt sandbox trust from IDE without prompting', async () => {
    const workspaceSettingsPath = path.join(
      workspaceDir,
      '.gemini',
      'settings.json',
    );
    fs.mkdirSync(path.dirname(workspaceSettingsPath), { recursive: true });
    const rawWorkspaceSettings = {
      ui: { footer: { hideCWD: true } },
    };
    fs.writeFileSync(
      workspaceSettingsPath,
      JSON.stringify(rawWorkspaceSettings),
    );
    fs.writeFileSync(
      path.join(workspaceDir, '.env'),
      'IDE_TRUST_STARTUP_TEST_ENV=from_workspace_env\n',
    );
    fs.writeFileSync(
      trustedFoldersPath,
      JSON.stringify({ [fs.realpathSync(parentDir)]: TrustLevel.DO_NOT_TRUST }),
    );
    vi.stubEnv('IDE_TRUST_STARTUP_TEST_ENV', undefined);

    const userSettings = {
      ide: { enabled: true },
      security: { folderTrust: { enabled: true } },
    };
    const emptyScope = {
      path: '',
      settings: {},
      originalSettings: {},
      readOnly: true,
    };
    // 1. Simulate initial loadSettings before IDE connects (isTrusted: false, workspace settings withheld).
    const loadedSettings = new LoadedSettings(
      emptyScope,
      emptyScope,
      {
        path: path.join(tmpBase, 'user-settings.json'),
        settings: userSettings,
        originalSettings: userSettings,
        readOnly: false,
      },
      {
        path: workspaceSettingsPath,
        settings: {},
        originalSettings: rawWorkspaceSettings,
        readOnly: false,
      },
      false,
    );
    expect(loadedSettings.isTrusted).toBe(false);
    expect(loadedSettings.workspace.settings).toEqual({});
    expect(loadedSettings.workspace.readOnly).toBe(true);

    // 2. Sync IDE trust and apply it to LoadedSettings before sandbox / config loading.
    await syncInitialIdeTrust(loadedSettings.merged);
    const updated = applyIdeTrustToSettings(loadedSettings, workspaceDir);

    expect(updated).toBe(true);
    expect(loadedSettings.isTrusted).toBe(true);
    expect(loadedSettings.workspace.readOnly).toBe(false);
    expect(loadedSettings.merged.ui.footer.hideCWD).toBe(true);
    expect(loadedSettings.getSnapshot().isTrusted).toBe(true);
    expect(process.env['IDE_TRUST_STARTUP_TEST_ENV']).toBe(
      'from_workspace_env',
    );

    // 3. Seatbelt sandbox trust resolution uses IDE trust without prompting on stdin.
    const promptSpy = vi.fn();
    await resolveFolderTrustForSandbox({
      sandboxCommand: 'sandbox-exec',
      settings: loadedSettings,
      interactive: true,
      workspaceDir,
      promptForTrustLevel: promptSpy,
    });
    expect(promptSpy).not.toHaveBeenCalled();
    expect(process.env['GEMINI_CLI_TRUST_WORKSPACE']).toBe('true');
  });
});
