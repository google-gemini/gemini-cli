/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'node:path';
import { WorkspaceContext } from '../utils/workspaceContext.js';

/**
 * AsyncLocalStorage for scoped workspace context overrides.
 *
 * When a subagent declares additional workspace directories, its execution
 * runs inside this store. `Config.getWorkspaceContext()` checks this store
 * first, allowing per-agent workspace scoping without mutating the shared
 * Config instance.
 *
 * This follows the same pattern as `toolCallContext` and `promptIdContext`.
 */
const workspaceContextOverride = new AsyncLocalStorage<
  WorkspaceContext | undefined
>();
const memoryInboxAccessOverride = new AsyncLocalStorage<boolean>();
const autoMemoryExtractionWriteAccessOverride =
  new AsyncLocalStorage<boolean>();
const waitingForConfirmationOverride = new AsyncLocalStorage<
  ((waiting: boolean) => void) | undefined
>();

/**
 * Returns the current workspace context override, if any.
 * Called by `Config.getWorkspaceContext()` to check for per-agent scoping.
 */
export function getWorkspaceContextOverride(): WorkspaceContext | undefined {
  return workspaceContextOverride.getStore();
}

/**
 * Runs a function with a scoped workspace context override.
 * Any calls to `Config.getWorkspaceContext()` within `fn` will return
 * the scoped context instead of the default (or clear an inherited override
 * when `scopedContext` is undefined).
 *
 * @param scopedContext The workspace context to use within the scope, or undefined to clear.
 * @param fn The function to run.
 * @returns The result of the function.
 */
export function runWithScopedWorkspaceContext<T>(
  scopedContext: WorkspaceContext | undefined,
  fn: () => T,
): T {
  return workspaceContextOverride.run(scopedContext, fn);
}

/**
 * Returns true when the current async execution is allowed to access the
 * canonical auto-memory inbox patch files.
 */
export function hasScopedMemoryInboxAccess(): boolean {
  return memoryInboxAccessOverride.getStore() === true;
}

/**
 * Runs a function with access to the canonical auto-memory inbox patch files
 * explicitly set to `enabled` (default true). Passing false isolates nested
 * child subagents from inheriting a parent's inbox access.
 */
export function runWithScopedMemoryInboxAccess<T>(
  fn: () => T,
  enabled = true,
): T {
  return memoryInboxAccessOverride.run(enabled, fn);
}

/**
 * Returns true when the current async execution is using the narrow
 * auto-memory extraction write allowlist.
 */
export function hasScopedAutoMemoryExtractionWriteAccess(): boolean {
  return autoMemoryExtractionWriteAccessOverride.getStore() === true;
}

/**
 * Runs a function with the auto-memory extraction write allowlist explicitly
 * set to `enabled` (default true). Passing false isolates nested child
 * subagents from inheriting a parent's extraction write restriction.
 */
export function runWithScopedAutoMemoryExtractionWriteAccess<T>(
  fn: () => T,
  enabled = true,
): T {
  return autoMemoryExtractionWriteAccessOverride.run(enabled, fn);
}

/**
 * Returns the enclosing subagent's confirmation-wait callback, if any.
 * Used by nested subagents so pausing for user confirmation also pauses
 * ancestor subagent deadline timers.
 */
export function getWaitingForConfirmationCallback():
  | ((waiting: boolean) => void)
  | undefined {
  return waitingForConfirmationOverride.getStore();
}

/**
 * Runs a function with an `onWaitingForConfirmation` callback bound in
 * AsyncLocalStorage so nested subagent executions can propagate wait state
 * up to ancestor deadline timers.
 */
export function runWithWaitingForConfirmationCallback<T>(
  callback: ((waiting: boolean) => void) | undefined,
  fn: () => T,
): T {
  return waitingForConfirmationOverride.run(callback, fn);
}

/**
 * Creates a {@link WorkspaceContext} that extends a parent's directories
 * with additional ones.
 *
 * @param parentContext The parent workspace context.
 * @param additionalDirectories Extra directories to include.
 * @returns A new WorkspaceContext with the combined directories.
 */
export function createScopedWorkspaceContext(
  parentContext: WorkspaceContext,
  additionalDirectories: string[],
): WorkspaceContext {
  if (additionalDirectories.length === 0) {
    return parentContext;
  }

  const parentDirs = [...parentContext.getDirectories()];
  if (parentDirs.length === 0) {
    throw new Error(
      'Cannot create scoped workspace context: parent has no directories',
    );
  }

  // Reject overly broad directories (filesystem roots) to prevent
  // accidentally granting access to the entire filesystem.
  for (const dir of additionalDirectories) {
    if (path.resolve(dir) === path.parse(path.resolve(dir)).root) {
      throw new Error(
        `Cannot add filesystem root "${dir}" as a workspace directory`,
      );
    }
  }

  // WorkspaceContext's first constructor argument is the primary targetDir.
  // getDirectories() returns targetDir first, so parentDirs[0] is always it.
  return new WorkspaceContext(parentDirs[0], [
    ...parentDirs.slice(1),
    ...additionalDirectories,
  ]);
}
