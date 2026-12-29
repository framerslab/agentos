import type { IncomingMessage } from 'node:http';
import { keyFingerprint, type ApiKeyPool } from '../../../core/providers/ApiKeyPool.js';
import { classifyKeyFailure, retryAfterMs, statusOfKinds, type KeyFailureKind } from '../../../core/providers/quotaErrors.js';

const MAX_UPGRADE_BODY_BYTES = 8_192;
const UPGRADE_BODY_TIMEOUT_MS = 1_000;

/** Speech vendors that participate in ordered multi-key account failover. */
export type SpeechAccountProvider = 'cartesia' | 'elevenlabs' | 'deepgram';

/** Account failover notice carrying 1-based list slots and never any credential text. */
export interface SpeechKeyFailoverEvent {
  provider: SpeechAccountProvider;
  /** 1-based position of the refused account in the active pool. */
  fromSlot: number;
  /** 1-based position of the next account tried, or null when every account is out. */
  toSlot: number | null;
  /** Total deduplicated accounts configured in the active pool. */
  total: number;
  /** Why the account was set aside. */
  reason: 'quota' | 'auth';
  /** HTTP status returned by the refused account. */
  status: number;
}

/** Attributes attached to an Error thrown by {@link fetchWithSpeechKeyFailover}. */
export interface SpeechBatchFailureDetails {
  status: number;
  body: string;
  quotaExhausted: boolean;
  allKeysExhausted: boolean;
}

/** Parse a single key, comma-separated key list, or string array into trimmed unique keys in order. */
export function parseSpeechKeys(keys: string | readonly string[]): string[] {
  const raw = typeof keys === 'string' ? keys.split(',') : keys;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Matches ElevenLabs quota/credit refusal messages after `_` and `-` are normalized to spaces
 * (covering both machine codes like `quota_exceeded` and prose messages like `insufficient credits`).
 */
const ELEVENLABS_QUOTA_RE =
  /quota (?:(?:is|has been) )?(?:exceeded|exhausted|used up)|exceeded (?:your )?(?:monthly )?quota|insufficient (?:credits?|quota)/i;
const GENERIC_QUOTA_BODY_RE =
  /quota_exceeded|insufficient[_\s-]*(?:quota|credits?|funds?|balance)|credit[_\s-]*balance/i;

/**
 * Classify whether a batch speech HTTP error means THIS account is out of credit (`'quota'`)
 * or disabled/invalid (`'auth'`), leaving request-shape and request-pace (`429 rate_limit`,
 * `400`, `404`, `422`, `5xx`) errors as `null` so a healthy first account stays first.
 */
export function classifySpeechAccountRefusal(
  provider: SpeechAccountProvider,
  status: number,
  body: string,
): 'quota' | 'auth' | null {
  if (status === 402 || status === 456) return 'quota';
  if (provider === 'elevenlabs') {
    // Normalize `quota_exceeded` tokens and hyphenated phrases so one space-separated regex covers both.
    if ((status === 401 || status === 429) && ELEVENLABS_QUOTA_RE.test(body.replace(/[_-]/g, ' '))) {
      return 'quota';
    }
    if (status === 401) return 'auth';
    if (status === 403 && classifyKeyFailure(status, body) === 'auth') return 'auth';
    return null;
  }
  // Server errors (5xx) and bad-input errors (400/404/422) never bench a key; 429 stays null unless the body reports quota exhaustion (e.g. Cartesia 429 quota_exceeded vs 429 rate_limit).
  if (status >= 500 || status === 400 || status === 404 || status === 422) {
    return null;
  }
  if (GENERIC_QUOTA_BODY_RE.test(body)) return 'quota';
  if (status === 401) return 'auth';
  if (status === 403 && classifyKeyFailure(status, body, provider === 'deepgram' ? 'deepgram' : undefined) === 'auth') {
    return 'auth';
  }
  return null;
}

function attachSpeechFailure(
  message: string,
  details: SpeechBatchFailureDetails,
): Error & SpeechBatchFailureDetails {
  return Object.assign(new Error(message), details);
}

async function waitForPoolReady(pool: ApiKeyPool, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!signal) {
    await pool.ready();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    pool.ready().then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
  signal.throwIfAborted();
}

/**
 * Execute a one-shot HTTP speech synthesis call against an {@link ApiKeyPool}.
 *
 * - Single-key pools send their key once and leave pool state untouched.
 * - Multi-key pools rotate immediately on `'quota'` or `'auth'` account refusals,
 *   resting the refused key so topped-up credit is retried automatically after
 *   cooldown without a restart, and waiting for due recovery probes when needed.
 * - Request-pace (`429 rate_limit`), bad-input (`400`/`404`/`422`), `5xx`, and
 *   network/timeout errors never rotate to a second account.
 */
export async function fetchWithSpeechKeyFailover(options: {
  provider: SpeechAccountProvider;
  pool: ApiKeyPool;
  keys?: readonly string[];
  signal?: AbortSignal;
  send: (key: string) => Promise<Response>;
  formatError: (status: number, body: string) => string;
  onKeyFailover?: (event: SpeechKeyFailoverEvent) => void;
}): Promise<Response> {
  const { provider, pool, signal, send, formatError, onKeyFailover } = options;
  await waitForPoolReady(pool, signal);

  if (pool.size <= 1) {
    const singleKey = pool.next();
    const res = await send(singleKey);
    if (res.ok) return res;
    const body = await res.text().catch(() => '');
    const refusal = classifySpeechAccountRefusal(provider, res.status, body);
    throw attachSpeechFailure(formatError(res.status, body), {
      status: res.status,
      body,
      quotaExhausted: refusal === 'quota',
      allKeysExhausted: refusal !== null,
    });
  }

  let key = pool.nextUsable() || (await pool.nextAfterProbes(signal, { usableOnly: true }));
  signal?.throwIfAborted();
  if (!key) {
    const kinds = pool.snapshot().flatMap((state) => (state.kind ? [state.kind] : []));
    const status = kinds.length ? statusOfKinds(kinds) : 402;
    const quotaExhausted = kinds.includes('quota') || kinds.includes('billing');
    const body = quotaExhausted ? 'quota_exceeded' : 'all speech API keys out of rotation';
    throw attachSpeechFailure(formatError(status, body), {
      status,
      body,
      quotaExhausted,
      allKeysExhausted: true,
    });
  }

  const tried = new Set<string>();
  let sawQuota = false;
  for (;;) {
    tried.add(key);
    const at = Date.now();
    const fp = keyFingerprint(key);
    const res = await send(key);
    if (res.ok) {
      // Only restore the key when no concurrent request recorded a failure at or after `at`.
      const current = pool.snapshot().find((s) => s.fingerprint === fp);
      if (!current || current.lastFailAt === undefined || current.lastFailAt < at) {
        pool.markSuccess(key, at);
      }
      return res;
    }
    const body = await res.text().catch(() => '');
    const refusal = classifySpeechAccountRefusal(provider, res.status, body);
    if (!refusal) {
      throw attachSpeechFailure(formatError(res.status, body), {
        status: res.status,
        body,
        quotaExhausted: false,
        allKeysExhausted: false,
      });
    }
    if (refusal === 'quota') sawQuota = true;
    pool.markFailed(key, refusal, {
      at,
      status: res.status,
      retryAfterMs: retryAfterMs(res.headers?.get('retry-after')) ?? undefined,
    });
    const nextKey = pool.nextUsable(tried);
    const snapshot = pool.snapshot();
    const fromIdx = snapshot.findIndex((s) => s.fingerprint === fp);
    const nextFp = nextKey ? keyFingerprint(nextKey) : '';
    const toIdx = nextKey ? snapshot.findIndex((s) => s.fingerprint === nextFp) : -1;
    onKeyFailover?.({
      provider,
      fromSlot: fromIdx >= 0 ? fromIdx + 1 : tried.size,
      toSlot: toIdx >= 0 ? toIdx + 1 : null,
      total: snapshot.length || pool.size,
      reason: refusal,
      status: res.status,
    });
    if (nextKey) {
      key = nextKey;
      continue;
    }
    const kinds = snapshot.flatMap((state) => (state.kind ? [state.kind] : []));
    throw attachSpeechFailure(formatError(res.status, body), {
      status: res.status,
      body,
      quotaExhausted: sawQuota || kinds.includes('quota') || kinds.includes('billing'),
      allKeysExhausted: true,
    });
  }
}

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
