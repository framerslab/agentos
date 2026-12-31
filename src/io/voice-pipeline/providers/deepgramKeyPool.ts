import { trimEnd } from '../../../core/utils/trimCharacters.js';
import type { IncomingMessage } from 'node:http';
import { ApiKeyPool, keyPoolStrategyFromEnv, type ApiKeyPoolConfig, type ProbeResult } from '../../../core/providers/ApiKeyPool.js';
import { getKeyPool } from '../../../core/providers/ApiKeyPoolRegistry.js';
import { classifyKeyFailure, retryAfterMs, statusOfKinds, type KeyFailureKind } from '../../../core/providers/quotaErrors.js';
import { ProviderError } from '../../../core/llm/providers/errors/ProviderError.js';
import { readUpgradeRefusal } from './speechKeyPool.js';

const PROJECTS_URL = 'https://api.deepgram.com/v1/projects';
const startedPools = new WeakSet<ApiKeyPool>();

/** The endpoint and HTTP transport that own a provider's credentials. */
export interface DeepgramProbeTarget {
  baseUrl?: string;
  /** Set when baseUrl is a complete operation URL. */
  endpoint?: 'listen' | 'speak';
  fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
}

function projectsUrl(target?: DeepgramProbeTarget): string | undefined {
  if (target?.baseUrl === undefined) return PROJECTS_URL;
  try {
    const url = new URL(target.baseUrl);
    if (url.protocol === 'ws:') url.protocol = 'http:';
    if (url.protocol === 'wss:') url.protocol = 'https:';
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    const path = trimEnd(url.pathname, '/');
    if (target.endpoint && !path.endsWith(`/${target.endpoint}`)) return undefined;
    const basePath = target.endpoint ? path.slice(0, -target.endpoint.length - 1) : path;
    url.pathname = `${basePath}/projects`;
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

function fetchProjects(
  url: string,
  key: string,
  timeoutMs: number,
  fetchImpl: NonNullable<DeepgramProbeTarget['fetchImpl']> = fetch,
) {
  return fetchImpl(url, {
    headers: { Authorization: `Token ${key}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Check a Deepgram credential without sending audio or text. */
export async function deepgramHealthProbe(key: string, target?: DeepgramProbeTarget) {
  const start = Date.now();
  const url = projectsUrl(target);
  if (!url) return { ok: false, status: 0, latencyMs: Date.now() - start };
  const response = await fetchProjects(url, key, 1_000, target?.fetchImpl);
  await response.body?.cancel().catch(() => undefined);
  return { ok: response.ok, status: response.status, latencyMs: Date.now() - start };
}

async function probeDeepgramKey(
  url: string,
  key: string,
  timeoutMs: number,
  fetchImpl?: DeepgramProbeTarget['fetchImpl'],
): Promise<ProbeResult> {
  const response = await fetchProjects(url, key, timeoutMs, fetchImpl);
  if (response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return 'ok';
  }
  return classifyKeyFailure(response.status, await response.text(), 'deepgram') ?? 'unknown';
}

function deepgramPoolConfig(
  config?: ApiKeyPoolConfig,
  env?: Record<string, string | undefined>,
  target?: DeepgramProbeTarget,
): ApiKeyPoolConfig {
  const url = projectsUrl(target);
  return {
    ...config,
    id: config?.id ?? 'deepgram:DEEPGRAM_API_KEY',
    strategy: config?.strategy ?? keyPoolStrategyFromEnv('deepgram', env).strategy,
    probe: config?.probe ?? (url
      ? (key) => probeDeepgramKey(url, key, config?.probeTimeoutMs ?? 10_000, target?.fetchImpl)
      : undefined),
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
export function createDeepgramKeyPool(
  apiKey: string,
  config?: ApiKeyPoolConfig | ApiKeyPool,
  target?: DeepgramProbeTarget,
): ApiKeyPool {
  return config instanceof ApiKeyPool
    ? config
    : startRechecks(new ApiKeyPool(apiKey, deepgramPoolConfig(config, undefined, target)));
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
  readUpgradeRefusal(response, (status, body, retryAfter, cause) => {
    reject(new DeepgramRequestError(
      `${label}: HTTP ${status}${body ? `: ${body.slice(0, 300)}` : ''}`,
      status,
      body,
      retryAfter,
      cause,
    ));
  });
}

/** Run a batch request or WebSocket opening, trying each usable key at most once. */
export async function withDeepgramKey<T>(pool: ApiKeyPool, send: (key: string) => Promise<T>): Promise<T> {
  await pool.ready();
  return withReadyDeepgramKey(pool, send);
}

/**
 * Run with a pool whose standing has been loaded. When a key is usable,
 * start the first attempt in the caller's turn so a reconnect can be shared.
 */
export async function withReadyDeepgramKey<T>(pool: ApiKeyPool, send: (key: string) => Promise<T>): Promise<T> {
  if (pool.size < 2) return send(pool.next());

  let key = pool.nextUsable() || await pool.nextAfterProbes(undefined, { usableOnly: true });
  if (!key) throw allKeysFailed(pool);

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
