/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LIFECYCLE_TAG_PREFIXES = [
  'update-available-',
  'deprecated-public-image-',
  'no-new-use-public-image-',
  'sample-public-image-',
  'infrastructure-public-image-',
];

const OCI_MANIFEST_MEDIA_TYPE = 'application/vnd.oci.image.manifest.v1+json';
const GCLOUD_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const DEFAULT_TAG_PREFIX = 'update-available';
export const DEFAULT_LIST_LIMIT = 100;
const DEFAULT_LOOKUP_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 5000;

/**
 * Splits a Docker image URI (`repo:tag`) into repository and tag parts.
 * Only splits on a colon appearing after the final slash so registry host ports
 * are preserved.
 */
export function parseImageUri(imageUri) {
  if (!imageUri || typeof imageUri !== 'string') {
    throw new Error('Image URI must be a non-empty string.');
  }
  const trimmed = imageUri.trim();
  const lastSlash = trimmed.lastIndexOf('/');
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= lastSlash || lastColon === trimmed.length - 1) {
    throw new Error(
      `Image URI "${trimmed}" must include a tag (expected "<repo>:<tag>").`,
    );
  }
  return {
    imageRepo: trimmed.slice(0, lastColon),
    pushedTag: trimmed.slice(lastColon + 1),
  };
}

/**
 * Normalizes the `tags` field from `gcloud artifacts docker images list --format=json`.
 */
export function normalizeTags(tags) {
  if (Array.isArray(tags)) {
    return tags
      .map((tag) => String(tag).trim())
      .filter((tag) => tag.length > 0);
  }
  if (typeof tags === 'string' && tags.trim().length > 0) {
    return tags
      .split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);
  }
  return [];
}

/**
 * Returns true if the image already carries a recognized lifecycle tag.
 */
export function hasLifecycleTag(tags) {
  return tags.some((tag) =>
    LIFECYCLE_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix)),
  );
}

/**
 * Selects digests that were uploaded strictly before the newly pushed image
 * and do not already carry a lifecycle tag.
 */
export function selectSupersededImages(
  images,
  pushedTag,
  tagPrefix = DEFAULT_TAG_PREFIX,
) {
  const normalized = images.map((img) => ({
    ...img,
    normalizedTags: normalizeTags(img.tags),
  }));

  const pushedImage = normalized.find((img) =>
    img.normalizedTags.includes(pushedTag),
  );
  if (!pushedImage) {
    return { foundPushedImage: false, candidates: [] };
  }

  const pushedTimeMs = Date.parse(
    pushedImage.createTime || pushedImage.updateTime || '',
  );
  if (Number.isNaN(pushedTimeMs)) {
    throw new Error(
      `Unable to parse createTime for pushed image "${pushedTag}" (${pushedImage.version}).`,
    );
  }

  const candidates = [];
  for (const img of normalized) {
    if (!img.version || img.version === pushedImage.version) {
      continue;
    }

    const shaMatch = /^sha256:([0-9a-fA-F]+)$/.exec(img.version);
    if (!shaMatch) {
      continue;
    }

    // Skip untagged OCI image manifests (e.g. OCI attachments / attestations).
    if (
      img.normalizedTags.length === 0 &&
      img.metadata?.mediaType === OCI_MANIFEST_MEDIA_TYPE
    ) {
      continue;
    }

    if (hasLifecycleTag(img.normalizedTags)) {
      continue;
    }

    const imgTimeMs = Date.parse(img.createTime || img.updateTime || '');
    if (Number.isNaN(imgTimeMs) || imgTimeMs >= pushedTimeMs) {
      continue;
    }

    candidates.push({
      version: img.version,
      createTime: img.createTime,
      existingTags: img.normalizedTags,
      lifecycleTag: `${tagPrefix}-${shaMatch[1].toLowerCase()}`,
    });
  }

  candidates.sort(
    (a, b) => Date.parse(b.createTime || '') - Date.parse(a.createTime || ''),
  );

  return { foundPushedImage: true, pushedImage, candidates };
}

export function buildListImagesArgs(imageRepo, limit = DEFAULT_LIST_LIMIT) {
  const args = [
    'artifacts',
    'docker',
    'images',
    'list',
    imageRepo,
    '--include-tags',
    '--sort-by=~createTime',
  ];
  if (limit > 0) {
    args.push(`--limit=${limit}`);
  }
  args.push('--format=json', '--quiet');
  return args;
}

function defaultListImages(imageRepo, limit = DEFAULT_LIST_LIMIT) {
  const stdout = execFileSync('gcloud', buildListImagesArgs(imageRepo, limit), {
    encoding: 'utf-8',
    maxBuffer: GCLOUD_MAX_BUFFER_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(stdout || '[]');
  return Array.isArray(parsed) ? parsed : [];
}

function defaultAddTag(imageRepo, digest, tag) {
  execFileSync(
    'gcloud',
    [
      'artifacts',
      'docker',
      'tags',
      'add',
      `${imageRepo}@${digest}`,
      `${imageRepo}:${tag}`,
      '--quiet',
    ],
    {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function tagSupersededImages({
  imageUri,
  tagPrefix = DEFAULT_TAG_PREFIX,
  limit = DEFAULT_LIST_LIMIT,
  dryRun = false,
  lookupAttempts = DEFAULT_LOOKUP_ATTEMPTS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  listImages = defaultListImages,
  addTag = defaultAddTag,
  sleep = defaultSleep,
  logger = console,
}) {
  const { imageRepo, pushedTag } = parseImageUri(imageUri);

  if (!imageRepo.includes('-docker.pkg.dev/')) {
    logger.log(
      `Skipping Artifact Registry lifecycle tagging for non-AR image: ${imageRepo}`,
    );
    return { skipped: true, tagged: 0, failed: 0, candidates: [] };
  }

  let selection = { foundPushedImage: false, candidates: [] };
  for (let attempt = 1; attempt <= lookupAttempts; attempt++) {
    const images = listImages(imageRepo, limit);
    selection = selectSupersededImages(images, pushedTag, tagPrefix);
    if (selection.foundPushedImage) {
      break;
    }
    if (attempt < lookupAttempts) {
      logger.log(
        `Tag "${pushedTag}" not yet visible in ${imageRepo} (attempt ${attempt}/${lookupAttempts}); retrying...`,
      );
      await sleep(retryDelayMs);
    }
  }

  if (!selection.foundPushedImage) {
    throw new Error(
      `Pushed tag "${pushedTag}" was not found in ${imageRepo} after ${lookupAttempts} attempt(s).`,
    );
  }

  const { candidates } = selection;
  if (candidates.length === 0) {
    logger.log(
      `No superseded untagged images found older than ${pushedTag} in ${imageRepo}.`,
    );
    return { skipped: false, tagged: 0, failed: 0, candidates };
  }

  logger.log(
    `${dryRun ? '[DRY-RUN] ' : ''}Found ${candidates.length} superseded image(s) older than ${pushedTag} in ${imageRepo}.`,
  );

  let tagged = 0;
  let failed = 0;

  for (const candidate of candidates) {
    if (dryRun) {
      logger.log(
        `[DRY-RUN] Would tag ${imageRepo}@${candidate.version} -> ${candidate.lifecycleTag} (existing: ${candidate.existingTags.join(', ') || 'none'})`,
      );
      tagged++;
      continue;
    }

    try {
      addTag(imageRepo, candidate.version, candidate.lifecycleTag);
      logger.log(
        `Tagged ${imageRepo}@${candidate.version} with ${candidate.lifecycleTag}`,
      );
      tagged++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(
        `Failed to tag ${imageRepo}@${candidate.version} with ${candidate.lifecycleTag}: ${message}`,
      );
      failed++;
    }
  }

  logger.log(
    `Lifecycle tagging summary for ${imageRepo}: ${tagged} tagged, ${failed} failed.`,
  );

  return { skipped: false, tagged, failed, candidates };
}

export function parseCliArgs(argv) {
  let imageUri = '';
  let tagPrefix = DEFAULT_TAG_PREFIX;
  let limit = DEFAULT_LIST_LIMIT;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--image' && i + 1 < argv.length) {
      imageUri = argv[++i];
    } else if (arg.startsWith('--image=')) {
      imageUri = arg.slice('--image='.length);
    } else if (arg === '--tag-prefix' && i + 1 < argv.length) {
      tagPrefix = argv[++i];
    } else if (arg.startsWith('--tag-prefix=')) {
      tagPrefix = arg.slice('--tag-prefix='.length);
    } else if (arg === '--limit' && i + 1 < argv.length) {
      limit = parseLimit(argv[++i]);
    } else if (arg.startsWith('--limit=')) {
      limit = parseLimit(arg.slice('--limit='.length));
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!imageUri) {
    throw new Error(
      'Missing required argument: --image <LOCATION-docker.pkg.dev/project/repo/image:tag>',
    );
  }

  return { imageUri, tagPrefix, limit, dryRun };
}

function parseLimit(rawValue) {
  if (!/^[1-9]\d*$/.test(rawValue)) {
    throw new Error(
      `Invalid --limit value "${rawValue}": must be a positive integer.`,
    );
  }
  return Number.parseInt(rawValue, 10);
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  try {
    const { imageUri, tagPrefix, limit, dryRun } = parseCliArgs(
      process.argv.slice(2),
    );
    const result = await tagSupersededImages({
      imageUri,
      tagPrefix,
      limit,
      dryRun,
    });
    if (result.failed > 0) {
      process.exit(1);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
