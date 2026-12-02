/**
 * @file OpperProvider.test.ts
 * OpperProvider runs the real OpenAI delegate against a stubbed fetch and
 * checks what reaches Opper's OpenAI-compatible endpoint
 * (`https://api.opper.ai/v3/compat`): the key, the URL, the body, the
 * streamed answer and the errors for a rejected key, a rate limit and a
 * malformed answer. Opper serves the model list at `GET /models` but no
 * single-model route, so the health check must list the models. No request
 * leaves the process.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import type { ModelCompletionResponse } from '../IProvider';
import { OpperProvider, type OpperProviderConfig } from '../implementations/OpperProvider';
import { AIModelProviderManager } from '../AIModelProviderManager';
import { PROVIDER_DEFAULTS } from '../../../../api/runtime/provider-defaults.js';

const BASE = 'https://api.opper.ai/v3/compat';
const KEY = 'opper-test-key';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function completion(model: string): Record<string, unknown> {
  return {
    id: 'chatcmpl-opper',
    object: 'chat.completion',
    created: 1,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
}

/** Every request sent since the last clear: its URL, method, bearer token and parsed body. */
function sent(): Array<{ url: string; method: string; authorization: string | null; body: Record<string, unknown> | undefined }> {
  return fetchMock.mock.calls.map(([url, init]) => {
    const request = (init ?? {}) as RequestInit;
    return {
      url: String(url),
      method: request.method ?? 'GET',
      authorization: new Headers(request.headers).get('authorization'),
      body: typeof request.body === 'string' ? (JSON.parse(request.body) as Record<string, unknown>) : undefined,
    };
  });
}

/** An initialized provider, with the model listing its initialize sent cleared. */
async function started(config: Partial<OpperProviderConfig> = {}): Promise<OpperProvider> {
  const provider = new OpperProvider();
  await provider.initialize({ apiKey: KEY, ...config });
  fetchMock.mockClear();
  return provider;
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url: unknown, init?: RequestInit) =>
    (init?.method ?? 'GET') === 'GET' ? json({ object: 'list', data: [] }) : json(completion('gpt-4o')),
  );
});

describe('OpperProvider initialization', () => {
  it('throws when the API key is missing, before any request', async () => {
    await expect(new OpperProvider().initialize({ apiKey: '' })).rejects.toThrow('API key is required');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("checks the key by listing the models at Opper's base URL", async () => {
    const provider = new OpperProvider();
    await provider.initialize({ apiKey: KEY });

    expect(provider.isInitialized).toBe(true);
    expect(provider.defaultModelId).toBe('gpt-4o');
    expect(sent()).toEqual([{ url: `${BASE}/models`, method: 'GET', authorization: `Bearer ${KEY}`, body: undefined }]);
  });

  it('is not ready after a later initialize whose key Opper rejects, as its delegate is not', async () => {
    const provider = await started();
    expect(provider.isInitialized).toBe(true);
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'Invalid API key' } }, 401));

    await expect(provider.initialize({ apiKey: 'opper-revoked-key' })).rejects.toThrow();

    expect(provider.isInitialized).toBe(false);
    expect(sent()[0]).toMatchObject({ url: `${BASE}/models`, method: 'GET', authorization: 'Bearer opper-revoked-key' });
  });

  it('is ready again after a later initialize succeeds', async () => {
    const provider = await started();
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'Invalid API key' } }, 401));
    await expect(provider.initialize({ apiKey: 'opper-revoked-key' })).rejects.toThrow();

    await provider.initialize({ apiKey: KEY });

    expect(provider.isInitialized).toBe(true);
  });

  it('is built by the provider manager for the provider id "opper"', async () => {
    const manager = new AIModelProviderManager();
    await manager.initialize({
      providers: [{ providerId: 'opper', enabled: true, isDefault: true, config: { apiKey: KEY } }],
    });
    try {
      expect(manager.getProvider('opper')).toBeInstanceOf(OpperProvider);
      expect(manager.getDefaultProvider()?.providerId).toBe('opper');
      expect(manager.getProviderForModel('claude-sonnet-4-6')?.providerId).toBe('opper');
    } finally {
      await manager.shutdown();
    }
  });
});

describe('OpperProvider requests', () => {
  it.each(['claude-sonnet-4-6', 'anthropic/claude-sonnet-4-6'])(
    'sends a chat completion for %s to Opper with the key and the model id as given',
    async (modelId) => {
      const provider = await started();
      fetchMock.mockResolvedValueOnce(json(completion(modelId)));

      const result = await provider.generateCompletion(modelId, [{ role: 'user', content: 'hello' }], {});

      const [request] = sent();
      expect(sent()).toHaveLength(1);
      expect(request).toMatchObject({ url: `${BASE}/chat/completions`, method: 'POST', authorization: `Bearer ${KEY}` });
      expect(request.body).toMatchObject({ model: modelId, messages: [{ role: 'user', content: 'hello' }], stream: false });
      expect(result.choices[0]?.message?.content).toBe('hi');
    },
  );

  it('sends to the base URL the config names', async () => {
    const provider = await started({ baseURL: 'https://opper-proxy.example/v3/compat' });

    await provider.generateCompletion('gpt-4o', [{ role: 'user', content: 'hello' }], {});

    expect(sent().map((request) => request.url)).toEqual(['https://opper-proxy.example/v3/compat/chat/completions']);
  });

  it('streams the answer and ends with a final chunk that carries the usage', async () => {
    const provider = await started();
    const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
      `data: ${JSON.stringify({
        id: 'chatcmpl-opper',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'claude-sonnet-4-6',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`;
    const usage = `data: ${JSON.stringify({
      id: 'chatcmpl-opper',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'claude-sonnet-4-6',
      choices: [],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    })}\n\n`;
    fetchMock.mockResolvedValueOnce(
      new Response(
        [chunk({ role: 'assistant', content: 'hel' }, null), chunk({ content: 'lo' }, null), chunk({}, 'stop'), usage, 'data: [DONE]\n\n'].join(''),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    );

    const chunks: ModelCompletionResponse[] = [];
    for await (const c of provider.generateCompletionStream('claude-sonnet-4-6', [{ role: 'user', content: 'hello' }], {})) {
      chunks.push(c);
    }

    const [request] = sent();
    expect(request).toMatchObject({ url: `${BASE}/chat/completions`, method: 'POST', authorization: `Bearer ${KEY}` });
    expect(request.body).toMatchObject({ model: 'claude-sonnet-4-6', stream: true });
    expect(chunks.map((c) => c.responseTextDelta ?? '').join('')).toBe('hello');
    const last = chunks[chunks.length - 1];
    expect(last?.isFinal).toBe(true);
    expect(last?.usage?.totalTokens).toBe(5);
  });

  it("sends embeddings to Opper's /embeddings endpoint", async () => {
    const provider = await started();
    fetchMock.mockResolvedValueOnce(
      json({
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
        model: 'text-embedding-3-small',
        usage: { prompt_tokens: 1, total_tokens: 1 },
      }),
    );

    const result = await provider.generateEmbeddings('text-embedding-3-small', ['hello']);

    const [request] = sent();
    expect(request).toMatchObject({ url: `${BASE}/embeddings`, method: 'POST', authorization: `Bearer ${KEY}` });
    expect(request.body).toMatchObject({ model: 'text-embedding-3-small', input: ['hello'] });
    expect(result.data[0]?.embedding).toEqual([0.1, 0.2]);
  });
});

describe('OpperProvider errors', () => {
  it('reports a rejected key as a client error with its status, and does not retry it', async () => {
    const provider = await started();
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'Invalid API key', type: 'authentication_error' } }, 401));

    await expect(provider.generateCompletion('gpt-4o', [{ role: 'user', content: 'hello' }], {})).rejects.toMatchObject({
      code: 'API_CLIENT_ERROR',
      httpStatus: 401,
    });
    expect(sent()).toHaveLength(1);
  });

  it('reports a rate limit as RATE_LIMIT_EXCEEDED with its status', async () => {
    const provider = await started();
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } }, 429));

    await expect(
      provider.generateCompletion('gpt-4o', [{ role: 'user', content: 'hello' }], { maxAttempts: 1 }),
    ).rejects.toMatchObject({ code: 'RATE_LIMIT_EXCEEDED', httpStatus: 429 });
    expect(sent()).toHaveLength(1);
  });

  it('answers a completion without choices with no choices, not a TypeError', async () => {
    const provider = await started();
    fetchMock.mockResolvedValueOnce(json({ id: 'chatcmpl-opper', object: 'chat.completion', created: 1, model: 'gpt-4o' }));

    const result = await provider.generateCompletion('gpt-4o', [{ role: 'user', content: 'hello' }], {});

    expect(result.choices).toEqual([]);
  });
});

describe('OpperProvider health and catalog', () => {
  it('checks health by listing the models, the route Opper serves, not GET /models/{id}', async () => {
    const provider = await started();

    expect(await provider.checkHealth()).toEqual({ isHealthy: true });
    expect(sent()).toEqual([{ url: `${BASE}/models`, method: 'GET', authorization: `Bearer ${KEY}`, body: undefined }]);
  });

  it('reports unhealthy when Opper rejects the key', async () => {
    const provider = await started();
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'Invalid API key' } }, 401));

    expect((await provider.checkHealth()).isHealthy).toBe(false);
  });

  it('keeps the auto-resolution defaults in step with the provider and its catalog', async () => {
    const provider = await started();
    const models = await provider.listAvailableModels();
    const ids = models.map((m) => m.modelId);

    expect(PROVIDER_DEFAULTS.opper.text).toBe(provider.defaultModelId);
    expect(ids).toContain(PROVIDER_DEFAULTS.opper.text);
    expect(ids).toContain(PROVIDER_DEFAULTS.opper.cheap);
    for (const model of models) expect(model.providerId).toBe('opper');
    expect(sent()).toEqual([]);
  });
});
