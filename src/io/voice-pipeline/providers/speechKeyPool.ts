import type { IncomingMessage } from 'node:http';
import type { ApiKeyPool } from '../../../core/providers/ApiKeyPool.js';
import { classifyKeyFailure, retryAfterMs, statusOfKinds, type KeyFailureKind } from '../../../core/providers/quotaErrors.js';

const MAX_UPGRADE_BODY_BYTES = 8_192;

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

/** Drain a refused upgrade and report its status, headers and bounded body, even on a read error. */
export function readUpgradeRefusal(
  response: IncomingMessage,
  handle: (status: number, body: string, retryAfter?: string, cause?: Error) => void,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  const finish = (cause?: Error): void => {
    if (settled) return;
    settled = true;
    handle(
      response.statusCode ?? 0,
      Buffer.concat(chunks, size).toString('utf8'),
      response.headers?.['retry-after'],
      cause,
    );
  };
  response.on('data', (chunk: Buffer) => {
    if (size >= MAX_UPGRADE_BODY_BYTES) return;
    const part = chunk.subarray(0, MAX_UPGRADE_BODY_BYTES - size);
    chunks.push(part);
    size += part.length;
  });
  response.on('error', finish);
  response.on('end', () => finish());
}
