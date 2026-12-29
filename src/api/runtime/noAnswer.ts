/**
 * @module api/runtime/noAnswer
 *
 * The error of a provider that did not answer: a body without a choice, a stream that ended with no more than its
 * usage, or one that stopped with no final chunk. Read as an answer it is an empty or half one that finished, which the
 * caller cannot tell from the model's own.
 */
import { ProviderError } from '../../core/llm/providers/errors/ProviderError.js';
import type { ModelCompletionResponse } from '../../core/llm/providers/IProvider.js';

/** Whether a stream's chunk holds any of an answer: a choice, or a piece of one. A chunk of usage alone is a report. */
export function holdsAnswer(chunk: ModelCompletionResponse): boolean {
  return Boolean(chunk.choices?.length || chunk.responseTextDelta || chunk.refusalDelta || chunk.reasoningTextDelta || chunk.toolCallsDeltas?.length);
}

/**
 * The error to throw for it. Its status is the HTTP one for an unusable answer from upstream, so the call moves on to
 * the next provider, and the provider's failure is counted, as for that.
 *
 * @param providerId - The provider that answered.
 * @param answeredWith - What it answered with.
 */
export function noAnswerError(
  providerId: string,
  answeredWith: 'no choices' | 'an empty stream' | 'a stream that did not end' = 'no choices',
): ProviderError & { httpStatus: number } {
  return Object.assign(new ProviderError(`${providerId} answered with ${answeredWith}`, 'INVALID_RESPONSE', providerId), { httpStatus: 502 });
}
