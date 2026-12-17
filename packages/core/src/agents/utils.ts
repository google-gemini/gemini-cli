/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { AgentTerminateMode, type AgentInputs } from './types.js';
import { normalizeError, type NormalizedErrorInfo } from '../utils/errors.js';
import { sanitizeErrorMessage } from '../utils/agent-sanitization-utils.js';

const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

export interface SubagentFailureProgress {
  completedToolCalls: number;
  attemptedToolCalls: number;
}

function getNumericStatus(normalized: NormalizedErrorInfo): number | undefined {
  if (typeof normalized.status === 'number') {
    return normalized.status;
  }
  if (typeof normalized.code === 'number') {
    return normalized.code;
  }
  return undefined;
}

function formatNormalizedErrorSummary(normalized: NormalizedErrorInfo): string {
  const sanitizedMessage = sanitizeErrorMessage(normalized.message);
  const numericStatus = getNumericStatus(normalized);

  if (
    numericStatus !== undefined &&
    numericStatus >= 400 &&
    numericStatus < 600 &&
    !new RegExp(`\\b${numericStatus}\\b`).test(sanitizedMessage)
  ) {
    return `HTTP ${numericStatus}: ${sanitizedMessage}`;
  }

  return sanitizedMessage;
}

/**
 * Formats an error from subagent execution into a concise, sanitized summary.
 * Extracts clean messages from structured Google API JSON error payloads rather
 * than dumping raw JSON.
 */
export function formatSubagentErrorSummary(error: unknown): string {
  return formatNormalizedErrorSummary(normalizeError(error));
}

/**
 * Formats a subagent failure into a structured, actionable prompt for the main
 * orchestrator model (`llmContent`), avoiding raw JSON dumps and clarifying
 * responsibility and next steps.
 */
export function formatSubagentErrorForModel(
  agentName: string,
  error: unknown,
  progress?: SubagentFailureProgress,
): string {
  const normalized = normalizeError(error);
  const summary = formatNormalizedErrorSummary(normalized);
  const numericStatus = getNumericStatus(normalized);
  const stringCode =
    typeof normalized.code === 'string'
      ? normalized.code
      : typeof normalized.status === 'string'
        ? normalized.status
        : undefined;
  const errorName = error instanceof Error ? error.name : undefined;
  const lowerMessage = normalized.message.toLowerCase();

  let category: string;
  let explanation: string;
  let nextSteps: string[];

  if (numericStatus === 400 || errorName === 'BadRequestError') {
    const isInvalidArgument =
      stringCode === 'INVALID_ARGUMENT' ||
      lowerMessage.includes('invalid argument');
    category = isInvalidArgument
      ? 'API request error (HTTP 400 / invalid argument)'
      : 'API request error (HTTP 400)';
    explanation =
      'The model API rejected a request made during subagent execution. This is typically an internal subagent request or context formatting issue rather than a mistake in your delegation prompt.';
    nextSteps = [
      'Do not blindly retry the exact same subagent call, as it may fail again.',
      'Continue the task directly using your own tools (such as file reading, search, or shell tools), or re-invoke the subagent only with a significantly narrower scope.',
    ];
  } else if (
    numericStatus === 401 ||
    numericStatus === 403 ||
    errorName === 'UnauthorizedError' ||
    errorName === 'ForbiddenError' ||
    errorName === 'AccountSuspendedError'
  ) {
    const statusSuffix =
      numericStatus !== undefined ? ` (HTTP ${numericStatus})` : '';
    category = `Authentication or authorization error${statusSuffix}`;
    explanation =
      'The model API rejected the subagent request due to invalid credentials or missing permissions.';
    nextSteps = [
      'Do not retry the subagent until the authentication or permission issue is resolved.',
      'Inform the user clearly about the credential or permission error so they can fix their configuration.',
    ];
  } else if (
    numericStatus === 429 ||
    errorName === 'TerminalQuotaError' ||
    errorName === 'RetryableQuotaError'
  ) {
    category = 'Rate limit or quota error (HTTP 429)';
    explanation =
      'The subagent encountered an API rate limit or quota restriction.';
    nextSteps = [
      'Avoid immediately re-invoking the subagent.',
      'Complete the remaining work directly with your own tools if feasible, or inform the user about the quota/rate-limit constraint.',
    ];
  } else if (
    (numericStatus !== undefined &&
      numericStatus >= 500 &&
      numericStatus < 600) ||
    (stringCode !== undefined && NETWORK_ERROR_CODES.has(stringCode)) ||
    lowerMessage.includes('fetch failed')
  ) {
    category =
      numericStatus !== undefined
        ? `Transient API service error (HTTP ${numericStatus})`
        : 'Network or connection error';
    explanation =
      'A transient upstream service or network error interrupted the subagent.';
    nextSteps = [
      'Continue the remaining work directly using your own tools, or retry the subagent once with a focused objective.',
    ];
  } else if (errorName === 'InvalidStreamError') {
    category = 'Model stream error';
    explanation =
      'The subagent model produced an incomplete or malformed response stream and could not recover automatically.';
    nextSteps = [
      'Continue the task directly using your own tools, or re-invoke the subagent with a simpler, narrower objective.',
    ];
  } else {
    category = 'Subagent runtime error';
    explanation =
      'An unexpected runtime error interrupted the subagent before it could finish.';
    nextSteps = [
      'Do not blindly retry the identical call if the failure appears deterministic.',
      'Continue the task directly using your own tools, or inform the user if the underlying error requires their input.',
    ];
  }

  const lines = [
    `Subagent '${agentName}' was interrupted before completing its task.`,
    `Category: ${category}`,
    `Details: ${summary}`,
  ];

  if (progress && progress.completedToolCalls > 0) {
    lines.push(
      `Progress before interruption: Completed ${progress.completedToolCalls} tool call(s) before the error occurred; partial findings were not finalized.`,
    );
  } else if (progress && progress.attemptedToolCalls > 0) {
    lines.push(
      'Progress before interruption: Started execution but failed before completing any tool calls.',
    );
  }

  lines.push(`Note: ${explanation}`);
  lines.push('Next steps:');
  for (const step of nextSteps) {
    lines.push(`- ${step}`);
  }

  return lines.join('\n');
}

/**
 * Returns brief guidance for the main orchestrator when a subagent stops early
 * without reaching its goal (e.g., TIMEOUT, MAX_TURNS, protocol violation).
 * Returns undefined for normal GOAL completion.
 */
export function formatSubagentEarlyTerminationGuidance(
  reason: AgentTerminateMode,
): string | undefined {
  switch (reason) {
    case AgentTerminateMode.TIMEOUT:
      return 'Next steps: The subagent hit its time limit, so any findings above may be incomplete. Use what was gathered and continue directly with your own tools, or re-delegate a narrower subtask.';
    case AgentTerminateMode.MAX_TURNS:
      return 'Next steps: The subagent hit its turn limit, so any findings above may be incomplete. Use what was gathered and continue directly with your own tools, or re-delegate a narrower subtask.';
    case AgentTerminateMode.ERROR_NO_COMPLETE_TASK_CALL:
      return 'Next steps: The subagent stopped without finalizing its output. Continue directly with your own tools or re-invoke with a more focused prompt.';
    case AgentTerminateMode.ERROR:
      return 'Next steps: The subagent terminated with an error. Continue directly with your own tools rather than blindly retrying the identical call.';
    case AgentTerminateMode.GOAL:
    case AgentTerminateMode.ABORTED:
      return undefined;
    default:
      return undefined;
  }
}

/**
 * Replaces `${...}` placeholders in a template string with values from AgentInputs.
 *
 * @param template The template string containing placeholders.
 * @param inputs The AgentInputs object providing placeholder values.
 * @returns The populated string with all placeholders replaced.
 * @throws {Error} if any placeholder key is not found in the inputs.
 */
export function templateString(template: string, inputs: AgentInputs): string {
  const placeholderRegex = /\$\{(\w+)\}/g;

  // First, find all unique keys required by the template.
  const requiredKeys = new Set(
    Array.from(template.matchAll(placeholderRegex), (match) => match[1]),
  );

  // Check if all required keys exist in the inputs.
  const inputKeys = new Set(Object.keys(inputs));
  const missingKeys = Array.from(requiredKeys).filter(
    (key) => !inputKeys.has(key),
  );

  if (missingKeys.length > 0) {
    // Enhanced error message showing both missing and available keys
    throw new Error(
      `Template validation failed: Missing required input parameters: ${missingKeys.join(', ')}. ` +
        `Available inputs: ${Object.keys(inputs).join(', ')}`,
    );
  }

  // Perform the replacement using a replacer function.
  return template.replace(placeholderRegex, (_match, key) =>
    String(inputs[key]),
  );
}
