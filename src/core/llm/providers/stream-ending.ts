/**
 * @module core/llm/providers/stream-ending
 *
 * How a provider ends a stream whose body did not end it. A body can stop before the answer does (the connection
 * dropped, a proxy reached its time limit), and a consumer cannot tell half an answer from a whole one; or the server
 * can say it is done without the finish reason an answer ends on.
 */
import type { ModelCompletionChoice, ModelCompletionResponse } from './IProvider';

/**
 * The `error` of the final chunk of a stream whose body stopped before the answer did. It carries the code of a failed
 * connection, which another provider may not share. Whether the call goes on to one is the reader's decision, by what
 * it has shown its own caller, and none starts half an answer again: `streamText()` goes on while no part has reached
 * its consumer (thinking and pieces of a tool call are no part yet), the completion gateway while no text and no piece
 * of a tool call has reached the GMI.
 *
 * @param provider - The provider, as its messages name it.
 * @param failure - What reading the body failed with, when it did not just end.
 */
export function cutStreamError(provider: string, failure?: string): NonNullable<ModelCompletionResponse['error']> {
  return {
    message: `${provider} stream ended before the answer finished${failure ? `: ${failure}` : ''}`,
    type: 'stream_truncated',
    code: 'NETWORK_ERROR',
  };
}

/**
 * What `source` yields, ending instead of throwing when reading it fails. `reading.failure` then holds what it failed
 * with, so the code after the loop has one ending for a body that stopped and for one whose connection dropped.
 *
 * @param source - The events of a stream's body, whose only errors are failed reads.
 */
export async function* untilReadFails<T>(
  source: AsyncIterable<T>,
  reading: { failure?: Error },
): AsyncGenerator<T, void, undefined> {
  try {
    yield* source;
  } catch (error: unknown) {
    reading.failure = error instanceof Error ? error : new Error(String(error));
  }
}

/** A tool call as the pieces of a Chat Completions stream build it up. */
interface StreamedToolCall {
  id?: string;
  function?: { name?: string; arguments?: string };
  thoughtSignature?: string;
}

/**
 * The choice of the final chunk of a stream that said it was done (`[DONE]`) and gave no finish reason, as some servers
 * behind the Chat Completions API end it. The answer is whole: it stopped, or it called the tools that came.
 */
export function doneChoice(streamedCalls: Iterable<StreamedToolCall>): ModelCompletionChoice {
  const toolCalls = Array.from(streamedCalls).flatMap(({ id, function: fn, thoughtSignature }) =>
    id && fn?.name
      ? [{ id, type: 'function' as const, function: { name: fn.name, arguments: fn.arguments ?? '' }, ...(thoughtSignature ? { thoughtSignature } : {}) }]
      : [],
  );
  return {
    index: 0,
    message: { role: 'assistant', content: null, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
    finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
  };
}
