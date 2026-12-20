/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config as CoreConfig } from '@google/gemini-cli-core';
import type { AgentFilesystem } from './types.js';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * SDK implementation of {@link AgentFilesystem} that enforces path-based
 * access policies from the core Config.
 *
 * Read operations return `null` when access is denied; write operations
 * throw an error.
 */
export class SdkAgentFilesystem implements AgentFilesystem {
  constructor(private readonly config: CoreConfig) {}

  private resolvePath(filePath: string): string {
    return path.resolve(this.config.getWorkingDir(), filePath);
  }

  async readFile(filePath: string): Promise<string | null> {
    const resolvedPath = this.resolvePath(filePath);
    const error = this.config.validatePathAccess(resolvedPath, 'read');
    if (error) {
      // For now, if access is denied, we can either throw or return null.
      // Returning null makes sense for "file not found or readable".
      return null;
    }
    try {
      return await fs.readFile(resolvedPath, 'utf-8');
    } catch {
      return null;
    }
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    const resolvedPath = this.resolvePath(filePath);
    const error = this.config.validatePathAccess(resolvedPath, 'write');
    if (error) {
      throw new Error(error);
    }
    await fs.writeFile(resolvedPath, content, 'utf-8');
  }
}
