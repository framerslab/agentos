/**
 * Why a text call ended. A natural end or an unknown reason gives `stop`.
 * A token limit gives `length`. A provider filter gives `content_filter`.
 * A final tool request gives `tool-calls`. A failed call gives `error`.
 */
export type FinishReason = 'stop' | 'length' | 'tool-calls' | 'content_filter' | 'error';

/** Gemini candidate reasons that mean a filter stopped the answer. */
export const GEMINI_FILTER_REASONS: ReadonlySet<string> = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);

/**
 * Map the provider's word to the reason callers and observers read.
 * A refusal message cancels tool calls beside it. A cap or filter still counts.
 */
export function normalizeFinishReason(raw: string | null | undefined, refused = false): FinishReason {
  if (typeof raw !== 'string') return 'stop';
  switch (raw.toLowerCase()) {
    case 'length':
    case 'max_tokens':
    case 'model_length':
    case 'model_context_window_exceeded':
      return 'length';
    case 'tool-calls':
    case 'tool_calls':
    case 'tool_use':
    case 'function_call':
      return refused ? 'stop' : 'tool-calls';
    case 'content_filter':
    case 'refusal':
      return 'content_filter';
    case 'error':
      return 'error';
    default:
      return GEMINI_FILTER_REASONS.has(raw.toUpperCase()) ? 'content_filter' : 'stop';
  }
}
