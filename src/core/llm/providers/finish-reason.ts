/**
 * Why a text call ended.
 * - `stop`: the model finished, or the provider gave no reason this library knows.
 * - `length`: a token limit cut the answer short.
 * - `tool-calls`: the last step asked for tools, and no round was left to answer in.
 * - `content_filter`: a provider's filter stopped the answer.
 * - `other`: the provider stopped for another reason that leaves the answer unfinished, such as an invalid tool call or a
 *   turn it paused.
 * - `error`: the call failed.
 */
export type FinishReason = 'stop' | 'length' | 'tool-calls' | 'content_filter' | 'other' | 'error';

/** Whether a call ended with an answer the model had not finished. */
export function leftUnfinished(reason: string | undefined): boolean {
  return reason === 'length' || reason === 'tool-calls' || reason === 'content_filter' || reason === 'other';
}

/** Gemini candidate reasons that mean a filter stopped the answer (https://ai.google.dev/api/generate-content, `FinishReason`). */
export const GEMINI_FILTER_REASONS: ReadonlySet<string> = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'MODEL_ARMOR',
  'ESCALATION',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);

/** The other Gemini reasons that end an answer before the model had finished it. */
const GEMINI_UNFINISHED_REASONS: ReadonlySet<string> = new Set([
  'OTHER',
  'LANGUAGE',
  'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL',
  'TOO_MANY_TOOL_CALLS',
  'MISSING_THOUGHT_SIGNATURE',
  'MALFORMED_RESPONSE',
  'PUP_LIMITED_DISABLED',
  'IMAGE_OTHER',
  'NO_IMAGE',
]);

/**
 * Map the provider's word to the reason callers and observers read.
 *
 * @param raw - The provider's finish reason.
 * @param askedForTools - Whether the step asked for tools that are run. When it did not (it called none, or a refusal
 *   message cancelled them), a reason that names tool calls says nothing: the answer is what came.
 */
export function normalizeFinishReason(raw: string | null | undefined, askedForTools = true): FinishReason {
  if (typeof raw !== 'string') return 'stop';
  switch (raw.toLowerCase()) {
    case 'length':
    case 'max_tokens':
    case 'model_length':
    case 'model_context_window_exceeded':
    case 'continuation':
      return 'length';
    case 'tool-calls':
    case 'tool_calls':
    case 'tool_use':
    case 'function_call':
      return askedForTools ? 'tool-calls' : 'stop';
    case 'content_filter':
    case 'refusal':
      return 'content_filter';
    case 'pause_turn':
      return 'other';
    case 'error':
      return 'error';
    default: {
      const word = raw.toUpperCase();
      if (GEMINI_FILTER_REASONS.has(word)) return 'content_filter';
      return GEMINI_UNFINISHED_REASONS.has(word) ? 'other' : 'stop';
    }
  }
}
