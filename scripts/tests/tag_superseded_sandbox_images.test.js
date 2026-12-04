/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_LIST_LIMIT,
  buildListImagesArgs,
  parseCliArgs,
  parseImageUri,
  normalizeTags,
  hasLifecycleTag,
  selectSupersededImages,
  tagSupersededImages,
} from '../tag_superseded_sandbox_images.js';

describe('tag_superseded_sandbox_images', () => {
  describe('parseImageUri', () => {
    it('parses an Artifact Registry image URI with tag', () => {
      expect(
        parseImageUri(
          'us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox:0.73.0-nightly.20261205.g12345678',
        ),
      ).toEqual({
        imageRepo: 'us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox',
        pushedTag: '0.73.0-nightly.20261205.g12345678',
      });
    });

    it('preserves registry port numbers before the last slash', () => {
      expect(parseImageUri('localhost:5000/gemini/sandbox:1.0.0')).toEqual({
        imageRepo: 'localhost:5000/gemini/sandbox',
        pushedTag: '1.0.0',
      });
    });

    it('throws when tag is missing', () => {
      expect(() =>
        parseImageUri('us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox'),
      ).toThrow(/must include a tag/);
      expect(() => parseImageUri('localhost:5000/gemini/sandbox')).toThrow(
        /must include a tag/,
      );
    });
  });

  describe('normalizeTags', () => {
    it('handles arrays, comma-separated strings, and empty values', () => {
      expect(normalizeTags(['0.72.0', ' update-available-abc '])).toEqual([
        '0.72.0',
        'update-available-abc',
      ]);
      expect(normalizeTags('0.72.0, 0.72.1')).toEqual(['0.72.0', '0.72.1']);
      expect(normalizeTags('')).toEqual([]);
      expect(normalizeTags(undefined)).toEqual([]);
    });
  });

  describe('hasLifecycleTag', () => {
    it('recognizes all standard lifecycle tag prefixes', () => {
      expect(hasLifecycleTag(['0.72.0', 'update-available-abc123'])).toBe(true);
      expect(hasLifecycleTag(['deprecated-public-image-abc123'])).toBe(true);
      expect(hasLifecycleTag(['no-new-use-public-image-abc123'])).toBe(true);
      expect(hasLifecycleTag(['sample-public-image-abc123'])).toBe(true);
      expect(hasLifecycleTag(['infrastructure-public-image-abc123'])).toBe(
        true,
      );
      expect(hasLifecycleTag(['0.72.0', '0.73.0-preview.2'])).toBe(false);
    });
  });

  describe('selectSupersededImages', () => {
    const baseImages = [
      {
        version: 'sha256:aaaa0000',
        createTime: '2026-12-05T02:00:00Z',
        tags: ['0.73.0-nightly.20261205.gnewer'],
        metadata: {
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        },
      },
      {
        version: 'sha256:bbbb1111',
        createTime: '2026-12-05T01:30:00Z',
        tags: ['0.73.0-nightly.20261205.gpushed'],
        metadata: {
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        },
      },
      {
        version: 'sha256:CCCC2222',
        createTime: '2026-12-04T01:30:00Z',
        tags: ['0.73.0-nightly.20261204.gold'],
        metadata: {
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        },
      },
      {
        version: 'sha256:dddd3333',
        createTime: '2026-12-03T01:30:00Z',
        tags: ['0.72.0', 'update-available-dddd3333'],
        metadata: {
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        },
      },
      {
        version: 'sha256:eeee4444',
        createTime: '2026-12-02T01:30:00Z',
        tags: [],
        metadata: {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
        },
      },
      {
        version: 'sha256:ffff5555',
        createTime: '2026-12-01T01:30:00Z',
        tags: ['0.72.0-preview.1'],
        metadata: {
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        },
      },
      {
        version: 'sha256:00006666',
        createTime: '2026-11-30T01:30:00Z',
        tags: [],
        metadata: {
          mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        },
      },
    ];

    it('selects only older images without lifecycle tags and skips OCI attachments and newer builds', () => {
      const result = selectSupersededImages(
        baseImages,
        '0.73.0-nightly.20261205.gpushed',
      );
      expect(result.foundPushedImage).toBe(true);
      expect(result.candidates).toEqual([
        {
          version: 'sha256:CCCC2222',
          createTime: '2026-12-04T01:30:00Z',
          existingTags: ['0.73.0-nightly.20261204.gold'],
          lifecycleTag: 'update-available-cccc2222',
        },
        {
          version: 'sha256:ffff5555',
          createTime: '2026-12-01T01:30:00Z',
          existingTags: ['0.72.0-preview.1'],
          lifecycleTag: 'update-available-ffff5555',
        },
        {
          version: 'sha256:00006666',
          createTime: '2026-11-30T01:30:00Z',
          existingTags: [],
          lifecycleTag: 'update-available-00006666',
        },
      ]);
    });

    it('reports foundPushedImage=false when pushed tag is absent', () => {
      const result = selectSupersededImages(baseImages, 'missing-tag');
      expect(result.foundPushedImage).toBe(false);
      expect(result.candidates).toEqual([]);
    });
  });

  describe('buildListImagesArgs', () => {
    it('sorts by createTime descending and applies the default limit', () => {
      expect(
        buildListImagesArgs(
          'us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox',
        ),
      ).toEqual([
        'artifacts',
        'docker',
        'images',
        'list',
        'us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox',
        '--include-tags',
        '--sort-by=~createTime',
        `--limit=${DEFAULT_LIST_LIMIT}`,
        '--format=json',
        '--quiet',
      ]);
    });

    it('respects a custom limit', () => {
      expect(
        buildListImagesArgs(
          'us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox',
          25,
        ),
      ).toContain('--limit=25');
    });
  });

  describe('parseCliArgs', () => {
    it('parses required and optional arguments', () => {
      expect(
        parseCliArgs([
          '--image',
          'us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox:0.73.0',
          '--limit=50',
          '--dry-run',
        ]),
      ).toEqual({
        imageUri: 'us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox:0.73.0',
        tagPrefix: 'update-available',
        limit: 50,
        dryRun: true,
      });
    });

    it('rejects non-positive --limit values', () => {
      expect(() =>
        parseCliArgs([
          '--image=us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox:0.73.0',
          '--limit=0',
        ]),
      ).toThrow(/Invalid --limit/);
      expect(() =>
        parseCliArgs([
          '--image=us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox:0.73.0',
          '--limit=abc',
        ]),
      ).toThrow(/Invalid --limit/);
    });
  });

  describe('tagSupersededImages', () => {
    const silentLogger = { log: vi.fn(), error: vi.fn() };

    it('skips non-Artifact-Registry image URIs', async () => {
      const listImages = vi.fn();
      const addTag = vi.fn();
      const result = await tagSupersededImages({
        imageUri: 'docker.io/google/gemini-cli-sandbox:0.73.0',
        listImages,
        addTag,
        logger: silentLogger,
      });
      expect(result.skipped).toBe(true);
      expect(listImages).not.toHaveBeenCalled();
      expect(addTag).not.toHaveBeenCalled();
    });

    it('retries listing until pushed tag is visible, then tags older digests', async () => {
      const imagesBeforeVisible = [
        {
          version: 'sha256:1111aaaa',
          createTime: '2026-12-04T01:00:00Z',
          tags: ['0.73.0-nightly.20261204.gold'],
          metadata: {
            mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
          },
        },
      ];
      const imagesAfterVisible = [
        {
          version: 'sha256:2222bbbb',
          createTime: '2026-12-05T01:00:00Z',
          tags: ['0.73.0-nightly.20261205.gnew'],
          metadata: {
            mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
          },
        },
        ...imagesBeforeVisible,
      ];

      const listImages = vi
        .fn()
        .mockReturnValueOnce(imagesBeforeVisible)
        .mockReturnValueOnce(imagesAfterVisible);
      const addTag = vi.fn();
      const sleep = vi.fn().mockResolvedValue(undefined);

      const result = await tagSupersededImages({
        imageUri:
          'us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox:0.73.0-nightly.20261205.gnew',
        listImages,
        addTag,
        sleep,
        retryDelayMs: 10,
        logger: silentLogger,
      });

      expect(sleep).toHaveBeenCalledTimes(1);
      expect(addTag).toHaveBeenCalledTimes(1);
      expect(addTag).toHaveBeenCalledWith(
        'us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox',
        'sha256:1111aaaa',
        'update-available-1111aaaa',
      );
      expect(result.tagged).toBe(1);
      expect(result.failed).toBe(0);
    });

    it('does not call addTag in dry-run mode', async () => {
      const listImages = vi.fn().mockReturnValue([
        {
          version: 'sha256:2222bbbb',
          createTime: '2026-12-05T01:00:00Z',
          tags: ['0.73.0-nightly.20261205.gnew'],
        },
        {
          version: 'sha256:1111aaaa',
          createTime: '2026-12-04T01:00:00Z',
          tags: ['0.73.0-nightly.20261204.gold'],
        },
      ]);
      const addTag = vi.fn();

      const result = await tagSupersededImages({
        imageUri:
          'us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox:0.73.0-nightly.20261205.gnew',
        dryRun: true,
        listImages,
        addTag,
        logger: silentLogger,
      });

      expect(addTag).not.toHaveBeenCalled();
      expect(result.tagged).toBe(1);
      expect(result.failed).toBe(0);
    });

    it('records failed tags without aborting remaining digests', async () => {
      const listImages = vi.fn().mockReturnValue([
        {
          version: 'sha256:3333cccc',
          createTime: '2026-12-05T01:00:00Z',
          tags: ['0.73.0-nightly.20261205.gnew'],
        },
        {
          version: 'sha256:2222bbbb',
          createTime: '2026-12-04T01:00:00Z',
          tags: ['0.73.0-nightly.20261204.gold'],
        },
        {
          version: 'sha256:1111aaaa',
          createTime: '2026-12-03T01:00:00Z',
          tags: ['0.73.0-nightly.20261203.golder'],
        },
      ]);
      const addTag = vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('transient error');
        })
        .mockImplementationOnce(() => undefined);

      const result = await tagSupersededImages({
        imageUri:
          'us-docker.pkg.dev/gemini-code-dev/gemini-cli/sandbox:0.73.0-nightly.20261205.gnew',
        listImages,
        addTag,
        logger: silentLogger,
      });

      expect(addTag).toHaveBeenCalledTimes(2);
      expect(result.tagged).toBe(1);
      expect(result.failed).toBe(1);
    });
  });
});
