/**
 * @file RequestyProvider.key-failover.test.ts
 * Several Requesty keys in one provider (the key pool v2 design): a key the
 * router rejects (its HTTP 403 "Invalid authorization token"), an unpaid key
 * (402) or a throttled key (429) is marked and the request is sent again at
 * once with the next usable key; the answer that takes out the last usable
 * key throws ALL_KEYS_FAILED, and so does every request while every key is
 * out, before anything is sent; a per-request override is never hopped. Only
 * fetch is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestyProvider } from '../implementations/RequestyProvider.js';
import { OpenAIProviderError } from '../errors/OpenAIProviderError.js';
import { InMemoryKeyPoolStateStore } from '../../../providers/KeyPoolStateStore.js';
import { keyFingerprint } from '../../../providers/ApiKeyPool.js';
import { LLMProviderHealthRegistry, classifyErrorStatus } from '../../../safety/LLMProviderHealthRegistry.js';

const request = vi.fn<typeof fetch>();

const CHAT_MODEL = { id: 'openai/gpt-4o-mini', description: 'mock model', context_window: 128000, input_price: 1.5e-7, output_price: 6e-7 };

async function mountProvider(
  apiKey: string,
  options: { models?: unknown[]; keyPool?: Record<string, unknown>; defaultModelId?: string } = {},
) {
  request.mockResolvedValueOnce(Response.json({ data: options.models ?? [CHAT_MODEL] }));
  const provider = new RequestyProvider();
  await provider.initialize({
    apiKey,
    keyPool: { strategy: 'ordered', ...(options.keyPool ?? {}) },
    ...(options.defaultModelId ? { defaultModelId: options.defaultModelId } : {}),
  });
  request.mockClear();
  return { provider };
}

function fetchAnswer(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

// Catalog entries as GET /v1/models lists them (USD per token): a free model and a dearer one beside CHAT_MODEL.
const FREE_MODEL = { id: 'meta-llama/llama-3.3-8b-instruct:free', context_window: 8000, input_price: 0, output_price: 0 };
const DEAR_MODEL = { id: 'anthropic/claude-opus-5.5', context_window: 200000, input_price: 1.5e-5, output_price: 7.5e-5 };
// The documented description of the router's 402 (https://docs.requesty.ai/api-reference/endpoint/chat-completions-create).
const balanceExhausted = { error: { origin: 'router', message: 'Payment required - organization balance exhausted.' } };

interface PoolView {
  recheck(): Promise<void>;
  snapshot(): Array<Record<string, unknown>>;
}

const contentChunk = {
  id: 'gen-1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'openai/gpt-4o-mini',
  choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: null }],
};

const okResponse = {
  id: 'gen-ok',
  object: 'chat.completion',
  created: 1,
  model: 'openai/gpt-4o-mini',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
};

// The envelope the router answered a bogus key with on 17 Oct 2026: HTTP 403.
const badToken = { error: { origin: 'router', message: 'Invalid authorization token' } };

const ask = (p: RequestyProvider) => p.generateCompletion('openai/gpt-4o-mini', [{ role: 'user', content: 'hi' }], {});

function bearers(): string[] {
  return request.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization')!);
}

describe('RequestyProvider key failover', () => {
  beforeEach(() => {
    request.mockReset();
    vi.stubGlobal('fetch', request);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('checks health once within ten seconds without changing the standing of any key', async () => {
    vi.useFakeTimers();
    const { provider } = await mountProvider('key_alpha_0001,key_beta_0002');
    const pool = (provider as unknown as { keyPool: PoolView }).keyPool;
    const before = pool.snapshot();
    request.mockResolvedValueOnce(fetchAnswer(403, badToken)).mockResolvedValue(fetchAnswer(200, { data: [] }));
    expect((await provider.checkHealth()).isHealthy).toBe(false);
    expect(bearers()).toEqual(['Bearer key_alpha_0001']);
    expect(pool.snapshot()).toEqual(before);

    request.mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    }));
    const health = provider.checkHealth();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
    expect(await health).toMatchObject({ isHealthy: false, details: { error: { code: 'REQUEST_TIMEOUT' } } });
    expect(request).toHaveBeenCalledTimes(2);
    await provider.shutdown();

    const single = (await mountProvider('key_alpha_0001')).provider;
    request.mockResolvedValueOnce(fetchAnswer(402, balanceExhausted));
    await expect(ask(single)).rejects.toMatchObject({ httpStatus: 402 });
    request.mockResolvedValueOnce(fetchAnswer(200, { data: [] }));
    expect((await single.checkHealth()).isHealthy).toBe(true);
    expect((single as unknown as { keyPool: PoolView }).keyPool.snapshot()[0]).toMatchObject({
      status: 'failed', kind: 'billing',
    });
    await single.shutdown();
  });

  it('uses the HTTP status for provider health when the message names a different status', async () => {
    const { provider } = await mountProvider('key_alpha_0001');
    request.mockResolvedValueOnce(fetchAnswer(400, { error: { message: '[401] upstream rejected model' } }));
    const failure = await ask(provider).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'API_CLIENT_ERROR', httpStatus: 400 });
    expect(classifyErrorStatus(failure)).toBe(400);
    const health = new LLMProviderHealthRegistry();
    health.recordFailure('requesty', failure);
    expect(health.isOpen('requesty')).toBe(false);
  });

  it.each([false, true])('masks credentials in an error event with earlier text=%s', async afterText => {
    const { provider } = await mountProvider('key_alpha_0001,key_beta_0002');
    request.mockImplementationOnce(async (_url, init) => {
      const authorization = new Headers(init?.headers).get('Authorization');
      const event = { error: { message: 'Failed for key_beta_0002', metadata: { authorization } } };
      const first = afterText ? `data: ${JSON.stringify(contentChunk)}\n\n` : '';
      return new Response(`${first}data: ${JSON.stringify(event)}\n\n`);
    });
    const stream = provider.generateCompletionStream(CHAT_MODEL.id, [{ role: 'user', content: 'hi' }], {
      apiKeyOverride: 'test-override',
    });
    const masked = { message: 'Failed for [redacted]', metadata: { authorization: 'Bearer [redacted]' } };
    if (afterText) {
      expect((await stream.next()).value).toMatchObject({ responseTextDelta: 'hello' });
      expect((await stream.next()).value).toMatchObject({
        isFinal: true, error: { message: masked.message, details: masked },
      });
    } else {
      await expect(stream.next()).rejects.toMatchObject({ message: masked.message, details: { error: masked } });
    }
    await provider.shutdown();
  });

  it('moves from a rejected key to the next usable one inside the request, and records the success', async () => {
    const { provider } = await mountProvider('key_alpha_0001,key_beta_0002');
    request.mockResolvedValueOnce(fetchAnswer(403, badToken)).mockResolvedValueOnce(fetchAnswer(200, okResponse));
    // One call, two sends: the caller gets the answer, not the rejected key's error.
    const answer = await ask(provider);
    expect(answer.choices[0]?.message?.content).toBe('hi');
    expect(bearers()).toEqual(['Bearer key_alpha_0001', 'Bearer key_beta_0002']);

    const pool = (provider as unknown as { keyPool: { snapshot(): Array<Record<string, unknown>> } }).keyPool;
    const [a, b] = pool.snapshot();
    expect(a).toMatchObject({ status: 'failed', kind: 'auth', failures: 1 });
    expect(b).toMatchObject({ status: 'ok' });
    expect(typeof b.lastOkAt).toBe('number');
  });

  it('throws ALL_KEYS_FAILED once the last key is out, and before sending while every key is out', async () => {
    const { provider } = await mountProvider('key_alpha_0001,key_beta_0002');
    request.mockResolvedValueOnce(fetchAnswer(403, badToken)).mockResolvedValueOnce(fetchAnswer(402, { error: { message: 'Insufficient credits' } }));
    // The request hops from the rejected key to the unpaid one; that key's answer takes out the last usable key, so
    // the request ends as the other providers' do: ALL_KEYS_FAILED, with that answer's status and message.
    const exhausted = await ask(provider).catch((e: unknown) => e);
    expect(exhausted).toBeInstanceOf(OpenAIProviderError);
    expect(exhausted).toMatchObject({ code: 'ALL_KEYS_FAILED', httpStatus: 402, message: 'Insufficient credits' });
    expect((exhausted as OpenAIProviderError).details).toMatchObject({ kinds: expect.arrayContaining(['auth', 'billing']) });
    expect(typeof ((exhausted as OpenAIProviderError).details as { retryAfterMs?: unknown }).retryAfterMs).toBe('number');
    expect(bearers()).toEqual(['Bearer key_alpha_0001', 'Bearer key_beta_0002']);

    const error = await ask(provider).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpenAIProviderError);
    expect(error).toMatchObject({ code: 'ALL_KEYS_FAILED' });
    expect((error as OpenAIProviderError).details).toMatchObject({ kinds: expect.arrayContaining(['auth', 'billing']) });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps a per-request override's failure its own, even when it takes out the last usable key", async () => {
    const { provider } = await mountProvider('key_alpha_0001,key_beta_0002');
    request.mockResolvedValueOnce(fetchAnswer(403, badToken)).mockResolvedValueOnce(fetchAnswer(403, badToken));
    // The pool's request takes out the first key and hops to the second, which answers too: every key is out.
    await expect(ask(provider)).rejects.toMatchObject({ code: 'ALL_KEYS_FAILED', httpStatus: 403 });
    // An override is the caller's choice: its answer comes back as it is, never as the pool's.
    request.mockResolvedValueOnce(fetchAnswer(403, badToken));
    await expect(
      provider.generateCompletion('openai/gpt-4o-mini', [{ role: 'user', content: 'hi' }], { apiKeyOverride: 'key_beta_0002' }),
    ).rejects.toMatchObject({ code: 'API_CLIENT_ERROR', httpStatus: 403 });
    expect(bearers()).toEqual(['Bearer key_alpha_0001', 'Bearer key_beta_0002', 'Bearer key_beta_0002']);
  });

  it("rests a throttled key for the server's Retry-After and moves the request to the next key", async () => {
    const { provider } = await mountProvider('key_alpha_0001,key_beta_0002');
    request
      .mockResolvedValueOnce(Response.json({ error: { message: 'Too many requests' } }, {
        status: 429, headers: { 'retry-after': '7' },
      }))
      .mockResolvedValueOnce(fetchAnswer(200, okResponse));
    const before = Date.now();
    const answer = await ask(provider);
    expect(answer.choices[0]?.message?.content).toBe('hi');
    expect(bearers()).toEqual(['Bearer key_alpha_0001', 'Bearer key_beta_0002']);
    const pool = (provider as unknown as { keyPool: { snapshot(): Array<Record<string, unknown>> } }).keyPool;
    const [a] = pool.snapshot();
    expect(a).toMatchObject({ status: 'resting', kind: 'quota' });
    expect((a.until as number) - before).toBeGreaterThan(6000);
    expect((a.until as number) - before).toBeLessThanOrEqual(7100);
  });

  it('initializes with every key out of rotation without the model listing, and runs the recheck timer', async () => {
    const store = new InMemoryKeyPoolStateStore();
    for (const [key, label] of [['key_alpha_0001', 'k00001'], ['key_beta_0002', 'k10002']] as const) {
      await store.save('requesty:all-out', {
        fingerprint: keyFingerprint(key),
        label,
        status: 'failed',
        kind: 'auth',
        failures: 1,
        lastFailAt: Date.now() - 1000,
        nextRecheckAt: Date.now() + 60 * 60_000,
        updatedAt: Date.now() - 1000,
        version: 1,
      });
    }
    const provider = new RequestyProvider();
    await provider.initialize({ apiKey: 'key_alpha_0001,key_beta_0002', keyPool: { strategy: 'ordered', id: 'requesty:all-out', store } });
    expect(provider.isInitialized).toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect((provider as unknown as { keyPool: { recheckTimer?: unknown } }).keyPool.recheckTimer).toBeDefined();
    await expect(ask(provider)).rejects.toMatchObject({ code: 'ALL_KEYS_FAILED' });
    expect(request).not.toHaveBeenCalled();
    await provider.shutdown();
  });

  it('never hops a per-request override, though it marks one that is also a pool key', async () => {
    const { provider } = await mountProvider('key_alpha_0001,key_beta_0002');
    request.mockResolvedValueOnce(fetchAnswer(403, badToken));
    await expect(
      provider.generateCompletion('openai/gpt-4o-mini', [{ role: 'user', content: 'hi' }], { apiKeyOverride: 'key_alpha_0001' }),
    ).rejects.toMatchObject({ code: 'API_CLIENT_ERROR', httpStatus: 403 });
    expect(bearers()).toEqual(['Bearer key_alpha_0001']);
    const pool = (provider as unknown as { keyPool: { snapshot(): Array<Record<string, unknown>> } }).keyPool;
    expect(pool.snapshot().map((s) => s.status)).toEqual(['failed', 'ok']);
  });

  it('probes a billing failure with the smallest billable completion on the cheapest priced model, and an auth failure with the models list', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-17T12:00:00Z'));
    try {
      const { provider } = await mountProvider('key_alpha_0001,key_beta_0002', {
        models: [DEAR_MODEL, FREE_MODEL, CHAT_MODEL],
        keyPool: { recheckMs: 1000 },
      });
      const pool = (provider as unknown as { keyPool: PoolView }).keyPool;
      request.mockResolvedValueOnce(fetchAnswer(402, balanceExhausted)).mockResolvedValueOnce(fetchAnswer(200, okResponse));
      await ask(provider);
      expect(pool.snapshot()[0]).toMatchObject({ status: 'failed', kind: 'billing', failures: 1 });

      // The recheck: a completion on the cheapest model with a price (never the free one), with the failed key; a 402
      // keeps it out and doubles the delay.
      request.mockClear();
      request.mockResolvedValueOnce(fetchAnswer(402, balanceExhausted));
      vi.advanceTimersByTime(1001);
      await pool.recheck();
      expect(request).toHaveBeenCalledTimes(1);
      const [url, init] = request.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://router.requesty.ai/v1/chat/completions');
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer key_alpha_0001');
      expect(JSON.parse(String(init.body))).toMatchObject({ model: 'openai/gpt-4o-mini', max_tokens: 16 });
      expect(pool.snapshot()[0]).toMatchObject({ status: 'failed', kind: 'billing', failures: 2 });

      // The balance is back: the next probe passes, the key is re-admitted and drawn first again.
      request.mockResolvedValueOnce(fetchAnswer(200, okResponse));
      vi.advanceTimersByTime(2001);
      await pool.recheck();
      expect(pool.snapshot()[0]).toMatchObject({ status: 'ok', failures: 0 });
      request.mockResolvedValueOnce(fetchAnswer(200, okResponse));
      await ask(provider);
      expect(bearers().at(-1)).toBe('Bearer key_alpha_0001');

      // An auth failure is probed with the models list, as before.
      request.mockResolvedValueOnce(fetchAnswer(403, badToken)).mockResolvedValueOnce(fetchAnswer(200, okResponse));
      await ask(provider);
      request.mockResolvedValueOnce(fetchAnswer(200, { data: [] }));
      vi.advanceTimersByTime(1001);
      await pool.recheck();
      const [authUrl, authInit] = request.mock.calls.at(-1)! as [string, RequestInit];
      expect(authUrl).toBe('https://router.requesty.ai/v1/models');
      expect(authInit.method).toBe('GET');
      expect(pool.snapshot()[0]).toMatchObject({ status: 'ok' });
      await provider.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('probes a billing failure on the default model when one is set, and has no verdict when only free models are listed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-17T12:00:00Z'));
    try {
      const withDefault = await mountProvider('key_alpha_0001,key_beta_0002', { keyPool: { recheckMs: 1000 }, defaultModelId: 'anthropic/claude-haiku-4.5' });
      request.mockResolvedValueOnce(fetchAnswer(402, balanceExhausted)).mockResolvedValueOnce(fetchAnswer(200, okResponse));
      await ask(withDefault.provider);
      request.mockClear();
      request.mockResolvedValueOnce(fetchAnswer(402, balanceExhausted));
      vi.advanceTimersByTime(1001);
      await (withDefault.provider as unknown as { keyPool: PoolView }).keyPool.recheck();
      expect(JSON.parse(String((request.mock.calls[0] as [string, RequestInit])[1].body))).toMatchObject({ model: 'anthropic/claude-haiku-4.5' });
      await withDefault.provider.shutdown();

      // Only a free model listed and no default: nothing is sent and the key stays out a longer while.
      const freeOnly = await mountProvider('key_alpha_0001,key_beta_0002', { models: [FREE_MODEL], keyPool: { recheckMs: 1000 } });
      const pool = (freeOnly.provider as unknown as { keyPool: PoolView }).keyPool;
      request.mockResolvedValueOnce(fetchAnswer(402, balanceExhausted)).mockResolvedValueOnce(fetchAnswer(200, okResponse));
      await ask(freeOnly.provider);
      request.mockClear();
      vi.advanceTimersByTime(1001);
      await pool.recheck();
      expect(request).not.toHaveBeenCalled();
      expect(pool.snapshot()[0]).toMatchObject({ status: 'failed', kind: 'billing', failures: 2 });
      await freeOnly.provider.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists the catalog with the probing key when the provider started with every key out, then probes on the cheapest priced model', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-17T12:00:00Z'));
    try {
      const store = new InMemoryKeyPoolStateStore();
      for (const [key, label] of [['key_alpha_0001', 'k00001'], ['key_beta_0002', 'k10002']] as const) {
        await store.save('requesty:billing-out', {
          fingerprint: keyFingerprint(key),
          label,
          status: 'failed',
          kind: 'billing',
          failures: 1,
          lastFailAt: Date.now() - 1000,
          nextRecheckAt: Date.now() + 1000,
          updatedAt: Date.now() - 1000,
          version: 1,
        });
      }
      const provider = new RequestyProvider();
      await provider.initialize({ apiKey: 'key_alpha_0001,key_beta_0002', keyPool: { strategy: 'ordered', recheckMs: 1000, id: 'requesty:billing-out', store } });
      expect(provider.isInitialized).toBe(true);
      expect(request).not.toHaveBeenCalled();

      // The catalog answers every key; the first key's balance is back, the second's is not.
      request.mockImplementation(async (url, init) => {
        const bearer = (init!.headers as Record<string, string>).Authorization;
        if (String(url).endsWith('/models')) return fetchAnswer(200, { data: [DEAR_MODEL, FREE_MODEL, CHAT_MODEL] });
        return bearer === 'Bearer key_alpha_0001' ? fetchAnswer(200, okResponse) : fetchAnswer(402, balanceExhausted);
      });
      vi.advanceTimersByTime(1001);
      const pool = (provider as unknown as { keyPool: PoolView }).keyPool;
      await pool.recheck();
      const calls = request.mock.calls as Array<[string, RequestInit]>;
      expect(calls.some(([url, init]) => url === 'https://router.requesty.ai/v1/models' && init.method === 'GET')).toBe(true);
      const completions = calls.filter(([url]) => url === 'https://router.requesty.ai/v1/chat/completions');
      expect(completions.map(([, init]) => (init.headers as Record<string, string>).Authorization).sort()).toEqual([
        'Bearer key_alpha_0001',
        'Bearer key_beta_0002',
      ]);
      for (const [, init] of completions) expect(JSON.parse(String(init.body))).toMatchObject({ model: 'openai/gpt-4o-mini', max_tokens: 16 });
      expect(pool.snapshot()[0]).toMatchObject({ status: 'ok', failures: 0 });
      expect(pool.snapshot()[1]).toMatchObject({ status: 'failed', kind: 'billing', failures: 2 });

      // The catalog the probe listed is kept, and the key that came back serves the next request.
      request.mockClear();
      expect((await provider.listAvailableModels()).map((model) => model.modelId)).toContain('openai/gpt-4o-mini');
      expect(request).not.toHaveBeenCalled();
      request.mockResolvedValueOnce(fetchAnswer(200, okResponse));
      await ask(provider);
      expect(bearers()).toEqual(['Bearer key_alpha_0001']);
      await provider.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a streamed request's error body, marks the rejected key and moves the stream to the next key", async () => {
    const { provider } = await mountProvider('key_alpha_0001,key_beta_0002');
    request
      .mockResolvedValueOnce(fetchAnswer(403, badToken))
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify(contentChunk)}\n\ndata: [DONE]\n\n`));
    const chunks = [];
    for await (const chunk of provider.generateCompletionStream('openai/gpt-4o-mini', [{ role: 'user', content: 'hi' }], {})) chunks.push(chunk);
    expect(chunks.filter((chunk) => chunk.error)).toEqual([]);
    expect(chunks.map((chunk) => chunk.responseTextDelta).filter(Boolean)).toEqual(['hello']);
    expect(bearers()).toEqual(['Bearer key_alpha_0001', 'Bearer key_beta_0002']);
    const pool = (provider as unknown as { keyPool: { snapshot(): Array<Record<string, unknown>> } }).keyPool;
    expect(pool.snapshot()[0]).toMatchObject({ status: 'failed', kind: 'auth', failures: 1 });
  });

  it("ends a streamed request whose every key is rejected with the body's message, the configured keys masked", async () => {
    const { provider } = await mountProvider('key_alpha_0001,key_beta_0002');
    const echoing = (key: string) => ({ error: { origin: 'router', message: `Invalid authorization token ${key}` } });
    request
      .mockResolvedValueOnce(fetchAnswer(403, echoing('key_alpha_0001')))
      .mockResolvedValueOnce(fetchAnswer(403, echoing('key_beta_0002')));
    const stream = provider.generateCompletionStream('openai/gpt-4o-mini', [{ role: 'user', content: 'hi' }], {});
    const failure = await stream.next().catch((error: unknown) => error);
    expect(failure).toMatchObject({
      name: 'OpenAIProviderError', code: 'ALL_KEYS_FAILED', httpStatus: 403, message: 'Invalid authorization token [redacted]',
    });
    expect(JSON.stringify(failure)).not.toContain('key_beta_0002');
    const pool = (provider as unknown as { keyPool: { snapshot(): Array<Record<string, unknown>> } }).keyPool;
    expect(pool.snapshot().map((state) => [state.status, state.kind])).toEqual([
      ['failed', 'auth'],
      ['failed', 'auth'],
    ]);
  });

  it("keeps a 400 as the request's fault: no mark", async () => {
    const { provider } = await mountProvider('key_alpha_0001,key_beta_0002');
    request.mockResolvedValueOnce(fetchAnswer(400, { error: { message: 'temperature must be at most 2' } }));
    await expect(ask(provider)).rejects.toMatchObject({ code: 'API_CLIENT_ERROR', httpStatus: 400 });
    const pool = (provider as unknown as { keyPool: { snapshot(): Array<Record<string, unknown>> } }).keyPool;
    expect(pool.snapshot().map((s) => s.status)).toEqual(['ok', 'ok']);
  });
});
