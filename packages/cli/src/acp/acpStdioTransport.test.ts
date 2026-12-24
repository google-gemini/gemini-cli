/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { PassThrough } from 'node:stream';

const mocks = vi.hoisted(() => {
  const disposeOrder: string[] = [];
  return {
    disposeOrder,
    agentDispose: vi.fn(() => disposeOrder.push('dispose')) as Mock,
    runExitCleanup: vi.fn(() => disposeOrder.push('cleanup')) as Mock,
  };
});

// A controllable stand-in for the SDK connection: the transport only needs a
// `closed` promise the test can settle and the agent factory the transport
// passes it.
class FakeAgentSideConnection {
  static lastInstance: FakeAgentSideConnection | undefined;
  resolveClosed!: () => void;
  closed: Promise<void>;

  constructor(
    registerAgent: (connection: unknown) => unknown,
    _stream: unknown,
  ) {
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
    FakeAgentSideConnection.lastInstance = this;
    registerAgent(this);
  }
}

vi.mock('@agentclientprotocol/sdk', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agentclientprotocol/sdk')>();
  return {
    ...actual,
    AgentSideConnection: FakeAgentSideConnection,
  };
});

vi.mock('./acpRpcDispatcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./acpRpcDispatcher.js')>();
  return {
    ...actual,
    GeminiAgent: vi.fn(() => ({ dispose: mocks.agentDispose })),
  };
});

vi.mock('../utils/cleanup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/cleanup.js')>();
  return {
    ...actual,
    runExitCleanup: mocks.runExitCleanup,
  };
});

vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    createWorkingStdio: () => ({ stdout: new PassThrough() }),
  };
});

describe('runAcpClient', () => {
  beforeEach(() => {
    mocks.disposeOrder.length = 0;
    mocks.agentDispose.mockClear();
    mocks.runExitCleanup.mockClear();
    FakeAgentSideConnection.lastInstance = undefined;
  });

  it('disposes the agent before the exit cleanup when the connection closes', async () => {
    const { runAcpClient } = await import('./acpStdioTransport.js');

    const running = runAcpClient({} as never, {} as never, {} as never);
    // The real transport binds process.stdin, which a test never closes; the
    // connection is settled directly instead.
    const connection = FakeAgentSideConnection.lastInstance;
    expect(connection).toBeDefined();

    connection!.resolveClosed();
    await running;

    expect(mocks.agentDispose).toHaveBeenCalledTimes(1);
    expect(mocks.runExitCleanup).toHaveBeenCalledTimes(1);
    expect(mocks.disposeOrder).toEqual(['dispose', 'cleanup']);
  });

  it('still runs the exit cleanup when disposing the agent fails', async () => {
    const { runAcpClient } = await import('./acpStdioTransport.js');

    mocks.agentDispose.mockImplementationOnce(() => {
      mocks.disposeOrder.push('dispose');
      throw new Error('dispose failed');
    });

    const running = runAcpClient({} as never, {} as never, {} as never);
    const connection = FakeAgentSideConnection.lastInstance;

    connection!.resolveClosed();
    await running;

    expect(mocks.runExitCleanup).toHaveBeenCalledTimes(1);
    expect(mocks.disposeOrder).toEqual(['dispose', 'cleanup']);
  });
});
