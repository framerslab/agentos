import type { IncomingMessage } from 'node:http';
import { OpenAIConnectionRefusal } from '../../../core/providers/OpenAIKeyPool.js';
import { classifyKeyFailure } from '../../../core/providers/quotaErrors.js';

export function readUpgradeRefusal(
  response: IncomingMessage,
  message: (status: number | undefined, body: string) => string,
  reject: (error: Error) => void
): void {
  let body = '';
  response.on('data', (chunk: Buffer | string) => { body += chunk.toString(); });
  response.on('error', reject);
  response.on('end', () => {
    const status = response.statusCode;
    const details = message(status, body);
    reject(status === undefined ? new Error(details) : new OpenAIConnectionRefusal(details, {
      status,
      body,
      retryAfter: response.headers?.['retry-after'],
    }));
  });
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
