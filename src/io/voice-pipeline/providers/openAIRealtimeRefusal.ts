import type { IncomingMessage } from 'node:http';
import { OpenAIConnectionRefusal } from '../../../core/providers/OpenAIKeyPool.js';
import { classifyKeyFailure } from '../../../core/providers/quotaErrors.js';

/** The most of a refused upgrade's body kept for classification and the error; OpenAI's error envelopes are far smaller. */
const MAX_REFUSAL_BODY_CHARS = 8 * 1024;

export function readUpgradeRefusal(
  response: IncomingMessage,
  message: (status: number | undefined, body: string) => string,
  reject: (error: Error) => void
): void {
  let body = '';
  // The rest of the body is still read, so 'end' arrives, but not kept.
  response.on('data', (chunk: Buffer | string) => {
    if (body.length < MAX_REFUSAL_BODY_CHARS) body = (body + chunk.toString()).slice(0, MAX_REFUSAL_BODY_CHARS);
  });
  // The message always carries the status, read by VoicePipelineError.classifyError(), even when the body broke off.
  const rejectRefusal = (streamError?: Error): void => {
    const status = response.statusCode;
    if (status === undefined) {
      reject(streamError ?? new Error(message(status, body)));
      return;
    }
    const text = message(status, body);
    reject(new OpenAIConnectionRefusal(streamError ? `${text} (body interrupted: ${streamError.message})` : text, {
      status,
      body,
      retryAfter: response.headers?.['retry-after'],
    }));
  };
  response.on('error', (error: Error) => rejectRefusal(error));
  response.on('end', () => rejectRefusal());
}

/**
 * Translates the error of a session, an `error` frame's or the `status_details.error` of a failed reply, into the HTTP
 * answer it stands for, so the key pool and `VoicePipelineError.classifyError` read it as they read one. A key error, a
 * throttle and a server error get that answer's status; any other error stays a plain `Error`.
 *
 * A reply that ran into a rate limit fails with the code `inference_rate_limit_exceeded`, which OpenAI's reference does
 * not list (LiveKit's client names it:
 * https://github.com/livekit/agents/blob/main/livekit-agents/livekit/agents/llm/_realtime/openai.py).
 *
 * @param message - The error's message.
 * @param error - The error OpenAI sent, with its `code` and `type`.
 */
export function sessionRefusal(message: string, error: unknown): Error {
  if (!error || typeof error !== 'object') return new Error(message);
  const envelope = error as { status?: unknown; code?: unknown; type?: unknown };
  const names = (value: string): boolean => envelope.code === value || envelope.type === value;
  const body = JSON.stringify({ error });
  let status: number | undefined;
  if (typeof envelope.status === 'number') status = envelope.status;
  else if (classifyKeyFailure(403, body) === 'auth') status = 401;
  else if (classifyKeyFailure(429, body) === 'billing') status = 429;
  else if (names('rate_limit_exceeded') || names('inference_rate_limit_exceeded')) status = 429;
  else if (names('server_error')) status = 500;
  return status === undefined ? new Error(message) : new OpenAIConnectionRefusal(message, { status, body });
}
