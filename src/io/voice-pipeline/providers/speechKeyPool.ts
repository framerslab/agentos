import type { IncomingMessage } from 'node:http';
import type { ApiKeyPool } from '../../../core/providers/ApiKeyPool.js';
import { classifyKeyFailure, retryAfterMs, statusOfKinds, type KeyFailureKind } from '../../../core/providers/quotaErrors.js';

const MAX_UPGRADE_BODY_BYTES = 8_192;
const UPGRADE_BODY_TIMEOUT_MS = 1_000;

/** Draw a usable streaming credential, preserving the single-key pool's behavior. */
export function drawSpeechKey(pool: ApiKeyPool): string {
  const key = pool.size > 1 ? pool.nextUsable() : pool.next();
  if (key) return key;
  const kinds = pool.snapshot().flatMap(({ kind }) => kind ? [kind] : []);
  throw Object.assign(new Error('No usable speech API key available'), {
    status: kinds.length ? statusOfKinds(kinds) : 401,
  });
}

/** An HTTP refusal that may affect the standing of a speech credential. */
export class SpeechRequestError extends Error {
  private readonly kind: KeyFailureKind | null;

  constructor(
    message: string,
    readonly status: number,
    body: string,
    private readonly retryAfter?: string | null,
    readonly cause?: Error,
  ) {
    super(message);
    this.name = 'SpeechRequestError';
    this.kind = classifyKeyFailure(status, body);
  }

  /** Record a key-specific refusal and indicate whether the caller can try another key. */
  markFailed(pool: ApiKeyPool, key: string, at: number): boolean {
    if (!this.kind || pool.size < 2) return false;
    pool.markFailed(key, this.kind, {
      at,
      status: this.status,
      retryAfterMs: retryAfterMs(this.retryAfter) ?? undefined,
    });
    return true;
  }
}

/** Report a refused upgrade with its HTTP status and as much of its body as the read limits allow. */
export function readUpgradeRefusal(
  response: IncomingMessage,
  handle: (status: number, body: string, retryAfter?: string, cause?: Error) => void,
): void {
  const status = response.statusCode ?? 0;
  const retryAfter = response.headers?.['retry-after'];
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  const finish = (cause?: Error): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    response.off('data', onData);
    handle(status, Buffer.concat(chunks, size).toString('utf8'), retryAfter, cause);
  };
  const onData = (chunk: Buffer): void => {
    const remaining = MAX_UPGRADE_BODY_BYTES - size;
    // Copy the prefix of a truncated chunk so its full buffer is not retained.
    const part = chunk.length > remaining ? Buffer.from(chunk.subarray(0, remaining)) : chunk;
    chunks.push(part);
    size += part.length;
    if (size === MAX_UPGRADE_BODY_BYTES) finish();
  };
  const timer = setTimeout(() => finish(new Error('Upgrade refusal body read timed out')), UPGRADE_BODY_TIMEOUT_MS);
  response.on('error', finish);
  response.once('end', () => finish());
  response.once('close', () => finish());
  response.on('data', onData);
}
