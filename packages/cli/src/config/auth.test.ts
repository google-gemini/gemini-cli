/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '@google/gemini-cli-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateAuthMethod } from './auth.js';

vi.mock('@google/gemini-cli-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google/gemini-cli-core')>();
  return {
    ...actual,
    loadApiKey: vi.fn().mockResolvedValue(null),
  };
});

vi.mock('./settings.js', () => ({
  loadEnvironment: vi.fn(),
  loadSettings: vi.fn().mockReturnValue({
    merged: vi.fn().mockReturnValue({}),
  }),
}));

describe('validateAuthMethod', () => {
  beforeEach(() => {
    vi.stubEnv('GEMINI_API_KEY', undefined);
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
    vi.stubEnv('GOOGLE_CLOUD_PROJECT_ID', undefined);
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', undefined);
    vi.stubEnv('GOOGLE_API_KEY', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    {
      description: 'should return null for LOGIN_WITH_GOOGLE',
      authType: AuthType.LOGIN_WITH_GOOGLE,
      envs: {},
      expected: null,
    },
    {
      description: 'should return null for COMPUTE_ADC',
      authType: AuthType.COMPUTE_ADC,
      envs: {},
      expected: null,
    },
    {
      description: 'should return null for USE_GEMINI if GEMINI_API_KEY is set',
      authType: AuthType.USE_GEMINI,
      envs: { GEMINI_API_KEY: 'test-key' },
      expected: null,
    },
    {
      description:
        'should return an error message for USE_GEMINI if GEMINI_API_KEY is not set',
      authType: AuthType.USE_GEMINI,
      envs: {},
      expected:
        'When using Gemini API, you must specify the GEMINI_API_KEY environment variable.\n' +
        'Update your environment and try again (no reload needed if using .env)!',
    },
    {
      description:
        'should return null for USE_VERTEX_AI if GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION are set',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_CLOUD_PROJECT: 'test-project',
        GOOGLE_CLOUD_LOCATION: 'test-location',
      },
      expected: null,
    },
    {
      description:
        'should return null for USE_VERTEX_AI if GOOGLE_CLOUD_PROJECT_ID and GOOGLE_CLOUD_LOCATION are set',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_CLOUD_PROJECT_ID: 'test-project-id',
        GOOGLE_CLOUD_LOCATION: 'test-location',
      },
      expected: null,
    },
    {
      description:
        'should return a targeted GOOGLE_CLOUD_LOCATION error for USE_VERTEX_AI if GOOGLE_CLOUD_PROJECT is set without GOOGLE_CLOUD_LOCATION',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_CLOUD_PROJECT: 'test-project',
      },
      expected:
        'When using Vertex AI with a Google Cloud project, you must also specify the GOOGLE_CLOUD_LOCATION environment variable (or GOOGLE_API_KEY if using express mode).\n' +
        'Update your environment and try again (no reload needed if using .env)!',
    },
    {
      description:
        'should return a targeted GOOGLE_CLOUD_LOCATION error for USE_VERTEX_AI if GOOGLE_CLOUD_PROJECT_ID is set without GOOGLE_CLOUD_LOCATION',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_CLOUD_PROJECT_ID: 'test-project-id',
      },
      expected:
        'When using Vertex AI with a Google Cloud project, you must also specify the GOOGLE_CLOUD_LOCATION environment variable (or GOOGLE_API_KEY if using express mode).\n' +
        'Update your environment and try again (no reload needed if using .env)!',
    },
    {
      description:
        'should return null for USE_VERTEX_AI if GOOGLE_API_KEY is set',
      authType: AuthType.USE_VERTEX_AI,
      envs: { GOOGLE_API_KEY: 'test-api-key' },
      expected: null,
    },
    {
      description:
        'should return an error for USE_VERTEX_AI when GOOGLE_CLOUD_LOCATION is invalid',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_CLOUD_PROJECT: 'test-project',
        GOOGLE_CLOUD_LOCATION: 'attacker.example.com/v1',
      },
      expected:
        'Invalid GOOGLE_CLOUD_LOCATION "attacker.example.com/v1". Must be a valid Vertex AI region identifier (alphanumeric characters and hyphens only, for example, "us-central1" or "global").',
    },
    {
      description:
        'should return an error for USE_VERTEX_AI when GOOGLE_CLOUD_LOCATION is invalid even with GOOGLE_API_KEY set',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_API_KEY: 'test-api-key',
        GOOGLE_CLOUD_LOCATION: 'evil.attacker.com',
      },
      expected:
        'Invalid GOOGLE_CLOUD_LOCATION "evil.attacker.com". Must be a valid Vertex AI region identifier (alphanumeric characters and hyphens only, for example, "us-central1" or "global").',
    },
    {
      description:
        'should return an error for USE_VERTEX_AI when GOOGLE_CLOUD_LOCATION has leading/trailing whitespace or CRLF',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_CLOUD_PROJECT: 'test-project',
        GOOGLE_CLOUD_LOCATION: ' us-central1 ',
      },
      expected:
        'Invalid GOOGLE_CLOUD_LOCATION " us-central1 ". Must be a valid Vertex AI region identifier (alphanumeric characters and hyphens only, for example, "us-central1" or "global").',
    },
    {
      description:
        'should return an error for USE_VERTEX_AI when GOOGLE_CLOUD_LOCATION contains CRLF',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_CLOUD_PROJECT: 'test-project',
        GOOGLE_CLOUD_LOCATION: 'us-central1\r\n',
      },
      expected:
        'Invalid GOOGLE_CLOUD_LOCATION "us-central1\r\n". Must be a valid Vertex AI region identifier (alphanumeric characters and hyphens only, for example, "us-central1" or "global").',
    },
    {
      description:
        'should return an error for USE_VERTEX_AI when GOOGLE_CLOUD_LOCATION is whitespace-only',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_CLOUD_PROJECT: 'test-project',
        GOOGLE_CLOUD_LOCATION: '   ',
      },
      expected:
        'Invalid GOOGLE_CLOUD_LOCATION "   ". Must be a valid Vertex AI region identifier (alphanumeric characters and hyphens only, for example, "us-central1" or "global").',
    },
    {
      description:
        'should return null for USE_VERTEX_AI when GOOGLE_CLOUD_LOCATION uses valid uppercase region identifiers',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_CLOUD_PROJECT: 'test-project',
        GOOGLE_CLOUD_LOCATION: 'US-CENTRAL1',
      },
      expected: null,
    },
    {
      description:
        'should return null for USE_VERTEX_AI when GOOGLE_CLOUD_LOCATION is uppercase GLOBAL',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_CLOUD_PROJECT: 'test-project',
        GOOGLE_CLOUD_LOCATION: 'GLOBAL',
      },
      expected: null,
    },
    {
      description:
        'should return null for USE_VERTEX_AI when GOOGLE_CLOUD_LOCATION is uppercase US or EU',
      authType: AuthType.USE_VERTEX_AI,
      envs: {
        GOOGLE_CLOUD_PROJECT: 'test-project',
        GOOGLE_CLOUD_LOCATION: 'US',
      },
      expected: null,
    },
    {
      description:
        'should return an error message for USE_VERTEX_AI if no required environment variables are set',
      authType: AuthType.USE_VERTEX_AI,
      envs: {},
      expected:
        'When using Vertex AI, you must specify either:\n' +
        '• GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION environment variables.\n' +
        '• GOOGLE_API_KEY environment variable (if using express mode).\n' +
        'Update your environment and try again (no reload needed if using .env)!',
    },
    {
      description: 'should return an error message for an invalid auth method',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      authType: 'invalid-method' as any,
      envs: {},
      expected: 'Invalid auth method selected.',
    },
  ])('$description', async ({ authType, envs, expected }) => {
    for (const [key, value] of Object.entries(envs)) {
      vi.stubEnv(key, value as string);
    }
    expect(await validateAuthMethod(authType)).toBe(expected);
  });
});
