/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Config,
  createWorkingStdio,
  debugLogger,
} from '@google/gemini-cli-core';
import { runExitCleanup } from '../utils/cleanup.js';
import * as acp from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import type { LoadedSettings } from '../config/settings.js';
import type { CliArgs } from '../config/config.js';
import { GeminiAgent } from './acpRpcDispatcher.js';

export async function runAcpClient(
  config: Config,
  settings: LoadedSettings,
  argv: CliArgs,
) {
  const { stdout: workingStdout } = createWorkingStdio();
  const stdout = Writable.toWeb(workingStdout) as WritableStream;
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
  const stdin = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;

  const stream = acp.ndJsonStream(stdout, stdin);
  // The agent owns the sessions and their MCP server transports; hold on to
  // it so the close path can tear them down. An explicit `session/close`
  // disposes each session, but a client that just closes the pipe (a killed
  // terminal, an IDE crash) never sends it — without a dispose here the stdio
  // MCP server children and the `gemini` process itself stay alive (#30816).
  let agent: GeminiAgent | undefined;
  const connection = new acp.AgentSideConnection(
    (connection) =>
      (agent = new GeminiAgent(config, settings, argv, connection)),
    stream,
  );

  // SIGTERM/SIGINT handlers (in sdk.ts) don't fire when stdin closes.
  // We must explicitly await the connection close to flush telemetry.
  // try/finally (like the previous .finally()) ensures cleanup runs even on
  // stream errors, after the agent has been disposed.
  try {
    await connection.closed;
  } finally {
    try {
      await agent?.dispose();
    } catch (err) {
      debugLogger.error(`Error disposing agent on connection close: ${err}`);
    }
    await runExitCleanup();
  }
}
