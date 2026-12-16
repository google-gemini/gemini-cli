/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import ignorePkg, { type Ignore } from 'ignore';
// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
const ignore = ((ignorePkg as unknown as { default?: () => Ignore }).default ??
  ignorePkg) as () => Ignore;
import { debugLogger } from './debugLogger.js';
import { homedir } from './paths.js';
import {
  getNormalizedRelativePath,
  expandWildcardDirectoryPatterns,
} from './ignorePathUtils.js';

export interface IgnoreFileFilter {
  isIgnored(filePath: string, isDirectory: boolean): boolean;
  getPatterns(): string[];
  getIgnoreFilePaths(): string[];
  hasPatterns(): boolean;
  clearCache?(): void;
}

/**
 * An ignore file parser that reads ignore files resolved relative to the project root,
 * or from explicit absolute and home-directory (`~`) paths.
 */
export class IgnoreFileParser implements IgnoreFileFilter {
  private projectRoot: string;
  private patterns: string[] = [];
  private ig = ignore();
  private readonly fileNames: string[];

  constructor(
    projectRoot: string,
    // The order matters: files listed earlier have higher priority.
    // It can be a single file name/pattern or an array of file names/patterns.
    input: string | string[],
    isPatterns = false,
  ) {
    this.projectRoot = path.resolve(projectRoot);
    if (isPatterns) {
      this.fileNames = [];
      const patterns = Array.isArray(input) ? input : [input];
      this.patterns.push(...patterns);
      this.ig.add(expandWildcardDirectoryPatterns(patterns));
    } else {
      this.fileNames = Array.isArray(input) ? input : [input];
      this.loadPatternsFromFiles();
    }
  }

  private loadPatternsFromFiles(): void {
    // Iterate in reverse order so that the first file in the list is processed last.
    // This gives the first file the highest priority, as patterns added later override earlier ones.
    for (const fileName of [...this.fileNames].reverse()) {
      const patterns = this.parseIgnoreFile(fileName);
      this.patterns.push(...patterns);
    }
    this.ig.add(expandWildcardDirectoryPatterns(this.patterns));
  }

  private resolveIgnoreFilePath(fileName: string): string {
    let resolvedInput = fileName;
    if (
      fileName === '~' ||
      fileName.startsWith('~/') ||
      (process.platform === 'win32' && fileName.startsWith('~\\'))
    ) {
      resolvedInput = path.join(homedir(), fileName.slice(1));
    }
    return path.resolve(this.projectRoot, resolvedInput);
  }

  private parseIgnoreFile(fileName: string): string[] {
    const patternsFilePath = this.resolveIgnoreFilePath(fileName);
    let content: string;
    try {
      content = fs.readFileSync(patternsFilePath, 'utf-8');
    } catch {
      debugLogger.debug(
        `Ignore file not found: ${patternsFilePath}, continue without it.`,
      );
      return [];
    }

    debugLogger.debug(`Loading ignore patterns from: ${patternsFilePath}`);

    return (content ?? '')
      .split(/\r\n|\n|\r/)
      .map((p) => p.trim())
      .filter((p) => p !== '' && !p.startsWith('#'));
  }

  isIgnored(filePath: string, isDirectory: boolean): boolean {
    if (this.patterns.length === 0) {
      return false;
    }

    const normalizedPath = getNormalizedRelativePath(
      this.projectRoot,
      filePath,
      isDirectory,
    );
    if (
      normalizedPath === null ||
      normalizedPath === '' ||
      normalizedPath === '/'
    ) {
      return false;
    }

    return this.ig.ignores(normalizedPath);
  }

  getPatterns(): string[] {
    return this.patterns;
  }

  getIgnoreFilePaths(): string[] {
    return this.fileNames
      .slice()
      .reverse()
      .map((fileName) => this.resolveIgnoreFilePath(fileName))
      .filter(
        (filePath) =>
          fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false,
      );
  }

  /**
   * Returns true if at least one ignore file exists and has patterns.
   */
  hasPatterns(): boolean {
    return this.patterns.length > 0;
  }
}
