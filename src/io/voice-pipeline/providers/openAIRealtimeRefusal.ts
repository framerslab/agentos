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

/** Translate key-related session error envelopes into the HTTP classifier's inputs. */
export function sessionRefusal(message: string, error: unknown): Error {
  if (!error || typeof error !== 'object') return new Error(message);
  const envelope = error as { status?: unknown; code?: unknown; type?: unknown };
  const body = JSON.stringify({ error });
  let status: number | undefined;
  if (typeof envelope.status === 'number') status = envelope.status;
  else if (classifyKeyFailure(403, body) === 'auth') status = 401;
  else if (classifyKeyFailure(429, body) === 'billing') status = 429;
  else if (envelope.code === 'rate_limit_exceeded' || envelope.type === 'rate_limit_exceeded') status = 429;
  return status === undefined ? new Error(message) : new OpenAIConnectionRefusal(message, { status, body });
}
