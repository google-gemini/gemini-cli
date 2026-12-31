/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Storage commits cannot be cancelled once started. Attribute only those
// commits to their connection; retiring it must not wait for a peer or user.
const credentialWrites = new WeakMap<AbortSignal, Set<Promise<void>>>();

export async function writeMcpCredential(
  signal: AbortSignal | undefined,
  commit: () => Promise<void>,
): Promise<void> {
  signal?.throwIfAborted();
  const result = commit();
  if (!signal) return result;
  const writes = credentialWrites.get(signal) ?? new Set<Promise<void>>();
  credentialWrites.set(signal, writes);
  writes.add(result);
  try {
    await result;
  } finally {
    writes.delete(result);
    if (!writes.size) credentialWrites.delete(signal);
  }
}

export function pendingMcpCredentialWrites(signal?: AbortSignal) {
  const writes = signal && credentialWrites.get(signal);
  // The caller has already aborted the signal, so nothing new can enter.
  if (writes?.size) return Promise.allSettled(writes);
  return undefined;
}
