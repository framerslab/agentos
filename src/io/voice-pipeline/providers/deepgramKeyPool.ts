import type { IncomingMessage } from 'node:http';
import { ApiKeyPool, keyPoolStrategyFromEnv, type ApiKeyPoolConfig, type ProbeResult } from '../../../core/providers/ApiKeyPool.js';
import { getKeyPool } from '../../../core/providers/ApiKeyPoolRegistry.js';
import { classifyKeyFailure, retryAfterMs, statusOfKinds, type KeyFailureKind } from '../../../core/providers/quotaErrors.js';
import { ProviderError } from '../../../core/llm/providers/errors/ProviderError.js';

const PROJECTS_URL = 'https://api.deepgram.com/v1/projects';
const MAX_UPGRADE_BODY_BYTES = 8_192;
const startedPools = new WeakSet<ApiKeyPool>();

function fetchProjects(key: string, timeoutMs: number) {
  return fetch(PROJECTS_URL, {
    headers: { Authorization: `Token ${key}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Check a Deepgram credential without sending audio or text. */
export async function deepgramHealthProbe(key: string) {
  const start = Date.now();
  const response = await fetchProjects(key, 1_000);
  await response.body?.cancel();
  return { ok: response.ok, status: response.status, latencyMs: Date.now() - start };
}

async function probeDeepgramKey(key: string, timeoutMs: number): Promise<ProbeResult> {
  const response = await fetchProjects(key, timeoutMs);
  if (response.ok) {
    await response.body?.cancel();
    return 'ok';
  }
  return classifyKeyFailure(response.status, await response.text(), 'deepgram') ?? 'unknown';
}

function deepgramPoolConfig(config?: ApiKeyPoolConfig, env?: Record<string, string | undefined>): ApiKeyPoolConfig {
  return {
    ...config,
    id: config?.id ?? 'deepgram:DEEPGRAM_API_KEY',
    strategy: config?.strategy ?? keyPoolStrategyFromEnv('deepgram', env).strategy,
    probe: config?.probe ?? ((key) => probeDeepgramKey(key, config?.probeTimeoutMs ?? 10_000)),
  };
}

function startRechecks(pool: ApiKeyPool): ApiKeyPool {
  if (pool.size > 1 && !startedPools.has(pool)) {
    pool.startRechecks();
    startedPools.add(pool);
  }
  return pool;
}

/** Use the supplied pool or build a pool owned by this provider. */
export function createDeepgramKeyPool(apiKey: string, config?: ApiKeyPoolConfig | ApiKeyPool): ApiKeyPool {
  return config instanceof ApiKeyPool ? config : startRechecks(new ApiKeyPool(apiKey, deepgramPoolConfig(config)));
}

/** Share the environment's Deepgram pool across speech providers. */
export function deepgramKeyPoolFromEnv(env: Record<string, string | undefined>): ApiKeyPool {
  return startRechecks(getKeyPool('DEEPGRAM_API_KEY', () => deepgramPoolConfig(undefined, env), env['DEEPGRAM_API_KEY'] ?? ''));
}

function allKeysFailed(pool: ApiKeyPool) {
  const kinds = Array.from(new Set(
    pool.snapshot().map((state) => state.kind).filter((kind): kind is KeyFailureKind => kind !== undefined),
  ));
  const retryAfterMs = pool.soonestReturnMs();
  const error = new ProviderError('Every Deepgram API key is out of rotation.', 'ALL_KEYS_FAILED', 'deepgram', {
    kinds,
    retryAfterMs,
  });
  return Object.assign(error, { status: statusOfKinds(kinds) });
}

/** Draw a key after loading its standing and giving any due probes a chance to finish. */
export async function drawDeepgramKey(pool: ApiKeyPool): Promise<string> {
  await pool.ready();
  if (pool.size < 2) return pool.next();
  const key = await pool.nextAfterProbes(undefined, { usableOnly: true });
  if (!key) throw allKeysFailed(pool);
  return key;
}

/** An HTTP refusal of a Deepgram request or WebSocket upgrade. */
class DeepgramRequestError extends Error {
  readonly kind: KeyFailureKind | null;

  constructor(
    message: string,
    readonly status: number,
    body: string,
    readonly retryAfter?: string | null,
    readonly cause?: Error,
  ) {
    super(message);
    this.name = 'DeepgramRequestError';
    this.kind = classifyKeyFailure(status, body, 'deepgram');
  }
}

/** Consume a refused upgrade and retain its HTTP status, Retry-After and error envelope. */
export function readDeepgramUpgradeRefusal(
  response: IncomingMessage,
  label: string,
  reject: (error: Error) => void,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  response.on('data', (chunk: Buffer) => {
    if (size >= MAX_UPGRADE_BODY_BYTES) return;
    const part = chunk.subarray(0, MAX_UPGRADE_BODY_BYTES - size);
    chunks.push(part);
    size += part.length;
  });
  let settled = false;
  const refuse = (cause?: Error): void => {
    if (settled) return;
    settled = true;
    const body = Buffer.concat(chunks, size).toString('utf8');
    reject(new DeepgramRequestError(
      `${label}: HTTP ${response.statusCode}${body ? `: ${body.slice(0, 300)}` : ''}`,
      response.statusCode ?? 0,
      body,
      response.headers?.['retry-after'],
      cause,
    ));
  };
  // The status, headers and any bytes already received still apply when the body is cut short.
  response.on('error', refuse);
  response.on('end', () => refuse());
}

/** Run a batch request or WebSocket opening, trying each usable key at most once. */
export async function withDeepgramKey<T>(pool: ApiKeyPool, send: (key: string) => Promise<T>): Promise<T> {
  let key = await drawDeepgramKey(pool);
  if (pool.size < 2) return send(key);

  const tried = new Set<string>();
  for (;;) {
    tried.add(key);
    const at = Date.now();
    try {
      const result = await send(key);
      pool.markSuccess(key, at);
      return result;
    } catch (error) {
      if (!(error instanceof DeepgramRequestError) || !error.kind) throw error;
      pool.markFailed(key, error.kind, {
        at,
        status: error.status,
        retryAfterMs: retryAfterMs(error.retryAfter) ?? undefined,
      });
      key = pool.nextUsable(tried);
      if (!key) {
        // A concurrent result may have restored a key this request has already used.
        if (pool.usable() > 0) throw error;
        throw allKeysFailed(pool);
      }
    }
  }
}

/** Make a batch request, reading a refusal body once for classification and reporting. */
export function fetchWithDeepgramKey(
  pool: ApiKeyPool,
  send: (key: string) => Promise<Response>,
  failureMessage: (status: number, body: string) => string,
): Promise<Response> {
  return withDeepgramKey(pool, async (key) => {
    const response = await send(key);
    if (response.ok) return response;
    const body = await response.text().catch(() => '');
    throw new DeepgramRequestError(
      failureMessage(response.status, body),
      response.status,
      body,
      response.headers?.get('retry-after'),
    );
  });
}
