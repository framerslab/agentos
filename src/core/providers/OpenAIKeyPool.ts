import { ApiKeyPool, keyPoolStrategyFromEnv, type ApiKeyPoolConfig } from './ApiKeyPool.js';
import { classifyKeyFailure, retryAfterMs, statusOfKinds } from './quotaErrors.js';

/**
 * A pool's strategy, and for a pool of another provider's keys that are sent in OpenAI's shape, the name its
 * exhaustion error carries (`OpenAI` when left out).
 */
export type OpenAIKeyPoolOptions = Pick<ApiKeyPoolConfig, 'strategy'> & { label?: string };

interface KeyRefusal {
  status: number;
  body?: string;
  retryAfter?: string | null;
}

/** A refused WebSocket upgrade, or an error of a session's setup or of one of its replies, as the HTTP answer it stands for. */
export class OpenAIConnectionRefusal extends Error {
  /**
   * @param message - The refusal's message.
   * @param refusal - Its status (for a session's error, the one its code stands for), body and Retry-After.
   * @param afterOutput - Whether the attempt had already produced output. The key is marked as for any refusal, and the
   *   attempt is not made again with another key.
   */
  constructor(message: string, readonly refusal: KeyRefusal, readonly afterOutput = false) {
    super(message);
  }

  /** The refusal's status, which `VoicePipelineError.classifyError` reads the failure's class from. */
  get status(): number {
    return this.refusal.status;
  }
}

/** Key selection for OpenAI transports that do not go through OpenAIProvider. */
export class OpenAIKeyPool extends ApiKeyPool {
  /** The provider named in the error raised when every key is out. */
  private readonly label: string;

  constructor(apiKey: string, providerId: string, options?: OpenAIKeyPoolOptions) {
    super(apiKey, { strategy: options?.strategy ?? keyPoolStrategyFromEnv('openai').strategy, id: providerId });
    this.label = options?.label ?? 'OpenAI';
  }

  /**
   * The first draw follows the pool's normal policy, including its resting-key fallback.
   * Hops use only usable keys and send to each at most once.
   */
  async run<T>(
    send: (key: string) => Promise<T>,
    refusalOf?: (value: T) => KeyRefusal | undefined | Promise<KeyRefusal | undefined>,
    options?: { recordSuccess?: boolean }
  ): Promise<T> {
    let key = this.next();
    if (this.size < 2) return send(key);
    if (!key) {
      const status = statusOfKinds(this.kindsSeen());
      throw new Error(`${this.label} key pool exhausted (HTTP ${status})`);
    }

    const tried = new Set<string>();
    for (;;) {
      tried.add(key);
      const at = Date.now();
      const result = await (async () => send(key))().then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      const refused = !result.ok && result.error instanceof OpenAIConnectionRefusal ? result.error : undefined;
      const refusal = result.ok ? await refusalOf?.(result.value) : refused?.refusal;

      if (refusal) {
        const kind = classifyKeyFailure(refusal.status, refusal.body ?? '');
        if (kind) {
          this.markFailed(key, kind, {
            at,
            status: refusal.status,
            retryAfterMs: retryAfterMs(refusal.retryAfter) ?? undefined,
          });
          // What an attempt has already produced is not produced again with another key.
          const nextKey = refused?.afterOutput ? '' : this.nextUsable(tried);
          if (nextKey) {
            key = nextKey;
            continue;
          }
        }
      } else if (result.ok && options?.recordSuccess !== false) {
        this.markSuccess(key, at);
      }

      if (result.ok) return result.value;
      throw result.error;
    }
  }

  /** Rotate on a health-check refusal without using success to clear request failures. */
  checkHealth<T extends KeyRefusal & { ok: boolean }>(check: (key: string) => Promise<T>): Promise<T> {
    return this.run(check, (result) => result.ok ? undefined : result, { recordSuccess: false });
  }

  /** Share the error body between classification and the caller's error handling. */
  fetch(
    send: (key: string) => Promise<Response>
  ): Promise<{ response: Response; key: string; readErrorText: () => Promise<string> }> {
    return this.run(async (key) => {
      const response = await send(key);
      let errorText: Promise<string> | undefined;
      return { response, key, readErrorText: () => (errorText ??= response.text()) };
    }, async ({ response, readErrorText }) => {
      if (response.ok) return undefined;
      return {
        status: response.status,
        body: await readErrorText().catch(() => ''),
        retryAfter: response.headers?.get('retry-after'),
      };
    });
  }
}

const MAX_ENDPOINT_POOLS = 64;
const endpointPools = new Map<string, OpenAIKeyPool>();

/** Reuse pools for clients that are constructed for each call, scoped to their credentials and endpoint. */
export function openAIEndpointKeyPool(
  apiKey: string,
  providerId: string,
  baseUrl: string,
  options?: OpenAIKeyPoolOptions & { organizationId?: string }
): OpenAIKeyPool {
  if (!apiKey.includes(',')) return new OpenAIKeyPool(apiKey, providerId, options);
  const strategy = options?.strategy ?? keyPoolStrategyFromEnv('openai').strategy ?? 'round-robin';
  const cacheKey = JSON.stringify([providerId, baseUrl, options?.organizationId ?? '', strategy, apiKey]);
  const cached = endpointPools.get(cacheKey);
  if (cached) {
    endpointPools.delete(cacheKey);
    endpointPools.set(cacheKey, cached);
    return cached;
  }
  const pool = new OpenAIKeyPool(apiKey, providerId, { strategy, ...(options?.label ? { label: options.label } : {}) });
  endpointPools.set(cacheKey, pool);
  if (endpointPools.size > MAX_ENDPOINT_POOLS) {
    const oldest = endpointPools.keys().next().value;
    if (oldest !== undefined) endpointPools.delete(oldest);
  }
  return pool;
}
