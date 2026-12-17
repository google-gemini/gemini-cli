/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  formatSubagentEarlyTerminationGuidance,
  formatSubagentErrorForModel,
  formatSubagentErrorSummary,
  templateString,
} from './utils.js';
import { AgentTerminateMode, type AgentInputs } from './types.js';
import { InvalidStreamError } from '../core/geminiChat.js';
import { TerminalQuotaError } from '../utils/googleQuotaErrors.js';

describe('templateString', () => {
  it('should replace a single placeholder with a string value', () => {
    const template = 'Hello, ${name}!';
    const inputs: AgentInputs = { name: 'World' };
    const result = templateString(template, inputs);
    expect(result).toBe('Hello, World!');
  });

  it('should replace multiple unique placeholders', () => {
    const template = 'User: ${user}, Role: ${role}';
    const inputs: AgentInputs = { user: 'Alex', role: 'Admin' };
    const result = templateString(template, inputs);
    expect(result).toBe('User: Alex, Role: Admin');
  });

  it('should replace multiple instances of the same placeholder', () => {
    const template = '${greeting}, ${user}. Welcome, ${user}!';
    const inputs: AgentInputs = { greeting: 'Hi', user: 'Sam' };
    const result = templateString(template, inputs);
    expect(result).toBe('Hi, Sam. Welcome, Sam!');
  });

  it('should handle various data types for input values', () => {
    const template =
      'Name: ${name}, Age: ${age}, Active: ${isActive}, Plan: ${plan}, Score: ${score}';
    const inputs: AgentInputs = {
      name: 'Jo',
      age: 30,
      isActive: true,
      plan: null,
      score: undefined,
    };
    const result = templateString(template, inputs);
    // All values are converted to their string representations
    expect(result).toBe(
      'Name: Jo, Age: 30, Active: true, Plan: null, Score: undefined',
    );
  });

  it('should return the original string if no placeholders are present', () => {
    const template = 'This is a plain string with no placeholders.';
    const inputs: AgentInputs = { key: 'value' };
    const result = templateString(template, inputs);
    expect(result).toBe('This is a plain string with no placeholders.');
  });

  it('should correctly handle an empty template string', () => {
    const template = '';
    const inputs: AgentInputs = { key: 'value' };
    const result = templateString(template, inputs);
    expect(result).toBe('');
  });

  it('should ignore extra keys in the inputs object that are not in the template', () => {
    const template = 'Hello, ${name}.';
    const inputs: AgentInputs = { name: 'Alice', extra: 'ignored' };
    const result = templateString(template, inputs);
    expect(result).toBe('Hello, Alice.');
  });

  it('should throw an error if a required key is missing from the inputs', () => {
    const template = 'The goal is ${goal}.';
    const inputs: AgentInputs = { other_input: 'some value' };

    expect(() => templateString(template, inputs)).toThrow(
      'Template validation failed: Missing required input parameters: goal. Available inputs: other_input',
    );
  });

  it('should throw an error listing all missing keys if multiple are missing', () => {
    const template = 'Analyze ${file} with ${tool}.';
    const inputs: AgentInputs = { an_available_key: 'foo' };

    // Using a regex to allow for any order of missing keys in the error message
    expect(() => templateString(template, inputs)).toThrow(
      /Missing required input parameters: (file, tool|tool, file)/,
    );
  });

  it('should be case-sensitive with placeholder keys', () => {
    const template = 'Value: ${Key}';
    const inputs: AgentInputs = { key: 'some value' }; // 'key' is lowercase

    expect(() => templateString(template, inputs)).toThrow(
      'Template validation failed: Missing required input parameters: Key. Available inputs: key',
    );
  });

  it('should not replace malformed or incomplete placeholders', () => {
    const template =
      'This is {not_a_placeholder} and this is $$escaped. Test: ${valid}';
    const inputs: AgentInputs = { valid: 'works' };
    const result = templateString(template, inputs);
    expect(result).toBe(
      'This is {not_a_placeholder} and this is $$escaped. Test: works',
    );
  });

  it('should work correctly with an empty inputs object if the template has no placeholders', () => {
    const template = 'Static text.';
    const inputs: AgentInputs = {};
    const result = templateString(template, inputs);
    expect(result).toBe('Static text.');
  });
});

describe('formatSubagentErrorSummary', () => {
  it('should parse array-wrapped Google API 400 JSON errors cleanly', () => {
    const err = new Error(
      '[{"error":{"code":400,"message":"Request contains an invalid argument.","errors":[{"message":"Request contains an invalid argument.","domain":"global","reason":"badRequest"}],"status":"INVALID_ARGUMENT"}}]',
    );
    expect(formatSubagentErrorSummary(err)).toBe(
      'HTTP 400: Request contains an invalid argument.',
    );
  });

  it('should redact sensitive tokens in error messages', () => {
    const err = new Error(
      'Auth failed with api_key=AIzaSySecretTokenValue123456789',
    );
    const summary = formatSubagentErrorSummary(err);
    expect(summary).not.toContain('AIzaSySecretTokenValue123456789');
    expect(summary).toContain('[REDACTED]');
  });

  it('should not duplicate HTTP status when already in the error message', () => {
    const err = Object.assign(new Error('HTTP 503 service unavailable'), {
      status: 503,
    });
    expect(formatSubagentErrorSummary(err)).toBe(
      'HTTP 503 service unavailable',
    );
  });

  it('should still prefix HTTP status when digits appear inside a larger number', () => {
    const err = Object.assign(new Error('Input exceeds 1400000 tokens'), {
      status: 400,
    });
    expect(formatSubagentErrorSummary(err)).toBe(
      'HTTP 400: Input exceeds 1400000 tokens',
    );
  });
});

describe('formatSubagentErrorForModel', () => {
  it('should classify HTTP 400 API errors with non-blaming explanation, progress, and next steps', () => {
    const err = new Error(
      '[{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}]',
    );
    const result = formatSubagentErrorForModel('codebase_investigator', err, {
      completedToolCalls: 4,
      attemptedToolCalls: 5,
    });

    expect(result).toContain(
      "Subagent 'codebase_investigator' was interrupted before completing its task.",
    );
    expect(result).toContain(
      'Category: API request error (HTTP 400 / invalid argument)',
    );
    expect(result).toContain(
      'Details: HTTP 400: Request contains an invalid argument.',
    );
    expect(result).toContain('Completed 4 tool call(s)');
    expect(result).toContain('rather than a mistake in your delegation prompt');
    expect(result).toContain('Do not blindly retry');
    expect(result).not.toContain('"INVALID_ARGUMENT"');
  });

  it('should label non-INVALID_ARGUMENT HTTP 400 errors without mislabeling as invalid argument', () => {
    const preconditionErr = Object.assign(
      new Error('Precondition check failed.'),
      { status: 400, code: 'FAILED_PRECONDITION' },
    );
    const preconditionResult = formatSubagentErrorForModel(
      'codebase_investigator',
      preconditionErr,
    );
    expect(preconditionResult).toContain(
      'Category: API request error (HTTP 400)\n',
    );
    expect(preconditionResult).not.toContain('invalid argument');

    const explicitInvalidArgErr = Object.assign(
      new Error('Malformed tool schema'),
      { status: 400, code: 'INVALID_ARGUMENT' },
    );
    const explicitResult = formatSubagentErrorForModel(
      'codebase_investigator',
      explicitInvalidArgErr,
    );
    expect(explicitResult).toContain(
      'Category: API request error (HTTP 400 / invalid argument)',
    );
  });

  it('should classify HTTP 401/403 authentication errors', () => {
    const err = Object.assign(new Error('Invalid API key'), { status: 403 });
    const result = formatSubagentErrorForModel('codebase_investigator', err);
    expect(result).toContain(
      'Category: Authentication or authorization error (HTTP 403)',
    );
    expect(result).toContain('Inform the user clearly');
  });

  it('should classify quota errors (HTTP 429 and TerminalQuotaError)', () => {
    const err = new TerminalQuotaError('Daily quota exhausted');
    const result = formatSubagentErrorForModel('codebase_investigator', err);
    expect(result).toContain('Category: Rate limit or quota error (HTTP 429)');
    expect(result).toContain('Avoid immediately re-invoking');
  });

  it('should classify HTTP 5xx and network errors as transient', () => {
    const err = Object.assign(new Error('fetch failed'), {
      code: 'ECONNRESET',
    });
    const result = formatSubagentErrorForModel('codebase_investigator', err);
    expect(result).toContain('Category: Network or connection error');
    expect(result).toContain('retry the subagent once');
  });

  it('should classify InvalidStreamError clearly', () => {
    const err = new InvalidStreamError(
      'Model stream ended with malformed function call.',
      'MALFORMED_FUNCTION_CALL',
    );
    const result = formatSubagentErrorForModel('codebase_investigator', err, {
      completedToolCalls: 0,
      attemptedToolCalls: 1,
    });
    expect(result).toContain('Category: Model stream error');
    expect(result).toContain(
      'Started execution but failed before completing any tool calls.',
    );
  });
});

describe('formatSubagentEarlyTerminationGuidance', () => {
  it('should return undefined for GOAL and ABORTED', () => {
    expect(
      formatSubagentEarlyTerminationGuidance(AgentTerminateMode.GOAL),
    ).toBeUndefined();
    expect(
      formatSubagentEarlyTerminationGuidance(AgentTerminateMode.ABORTED),
    ).toBeUndefined();
  });

  it('should return actionable guidance for TIMEOUT, MAX_TURNS, ERROR_NO_COMPLETE_TASK_CALL, and ERROR', () => {
    expect(
      formatSubagentEarlyTerminationGuidance(AgentTerminateMode.TIMEOUT),
    ).toContain('time limit');
    expect(
      formatSubagentEarlyTerminationGuidance(AgentTerminateMode.MAX_TURNS),
    ).toContain('turn limit');
    expect(
      formatSubagentEarlyTerminationGuidance(
        AgentTerminateMode.ERROR_NO_COMPLETE_TASK_CALL,
      ),
    ).toContain('stopped without finalizing');
    expect(
      formatSubagentEarlyTerminationGuidance(AgentTerminateMode.ERROR),
    ).toContain('terminated with an error');
  });
});
