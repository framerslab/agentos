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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import type { ModelCompletionResponse } from '../IProvider';
import { OpperProvider, type OpperProviderConfig } from '../implementations/OpperProvider';
import { AIModelProviderManager } from '../AIModelProviderManager';
import { PROVIDER_DEFAULTS } from '../../../../api/runtime/provider-defaults.js';
import { setLogger, resetLoggerFactory } from '../../../logging/loggerFactory.js';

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

describe("OpperProvider names Opper in the transport's events", () => {
  const logged: Array<Record<string, unknown>> = [];
  beforeEach(() => {
    logged.length = 0;
    setLogger(pino({ level: 'debug', base: undefined }, { write(line: string) { logged.push(JSON.parse(line) as Record<string, unknown>); } }));
  });
  afterEach(() => resetLoggerFactory());

  it('tags a retry after a rate limit with provider opper, not openai', async () => {
    const provider = await started();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
      }),
    );
    fetchMock.mockResolvedValueOnce(json(completion('gpt-4o')));

    await provider.generateCompletion('gpt-4o', [{ role: 'user', content: 'hello' }], {});

    const retries = logged.filter((line) => line.event === 'llm.retry');
    expect(retries.length).toBeGreaterThan(0);
    for (const line of retries) expect(line.provider).toBe('opper');
  });

  it('tags its start and stop with provider opper', async () => {
    const provider = await started();
    await provider.shutdown();

    const events = logged.filter((line) => line.event === 'llm.provider_ready' || line.event === 'llm.provider_stopped');
    expect(events.map((line) => line.provider)).toEqual(['opper', 'opper']);
  });
});

describe('OpperProvider reports the cost Opper billed', () => {
  it('takes a completion\'s cost from the X-Opper-Cost header', async () => {
    const provider = await started();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(completion('gpt-4o')), {
        status: 200,
        headers: { 'content-type': 'application/json', 'X-Opper-Cost': '0.0123' },
      }),
    );

    const result = await provider.generateCompletion('gpt-4o', [{ role: 'user', content: 'hello' }], {});

    expect(result.usage?.costUSD).toBeCloseTo(0.0123, 12);
  });

  it("reports no cost for an answer that carries none, never OpenAI's list price for the model id", async () => {
    const provider = await started();

    const result = await provider.generateCompletion('gpt-4o', [{ role: 'user', content: 'hello' }], {});

    expect(result.usage?.totalTokens).toBe(4);
    expect(result.usage?.costUSD).toBeUndefined();
  });

  it('takes a streamed answer\'s cost from the cost on its usage chunk', async () => {
    const provider = await started();
    const usage = `data: ${JSON.stringify({
      id: 'chatcmpl-opper',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-4o',
      choices: [],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      cost: 0.0042,
    })}\n\n`;
    const text = `data: ${JSON.stringify({
      id: 'chatcmpl-opper',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-4o',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    })}\n\n`;
    fetchMock.mockResolvedValueOnce(
      new Response([text, usage, 'data: [DONE]\n\n'].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );

    const chunks: ModelCompletionResponse[] = [];
    for await (const c of provider.generateCompletionStream('gpt-4o', [{ role: 'user', content: 'hello' }], {})) chunks.push(c);

    expect(chunks[chunks.length - 1]?.usage?.costUSD).toBeCloseTo(0.0042, 12);
  });

  it("takes an embedding's cost from the X-Opper-Cost header, and reports none without it", async () => {
    const provider = await started();
    const answer = {
      object: 'list',
      data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
      model: 'text-embedding-3-small',
      usage: { prompt_tokens: 1, total_tokens: 1 },
    };
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json', 'X-Opper-Cost': '0.00002' } }),
    );
    fetchMock.mockResolvedValueOnce(json(answer));

    const reported = await provider.generateEmbeddings('text-embedding-3-small', ['hello']);
    const unreported = await provider.generateEmbeddings('text-embedding-3-small', ['hello']);

    expect(reported.usage.costUSD).toBeCloseTo(0.00002, 12);
    expect(unreported.usage.costUSD).toBeUndefined();
  });
});

describe('AIModelProviderManager resolves a model id alone to Opper when Opper is the default', () => {
  /** OpenAI's model list names gpt-4o, so OpenAI's catalog and Opper's both list it. */
  function listingGpt4o(): void {
    fetchMock.mockImplementation(async (_url: unknown, init?: RequestInit) =>
      (init?.method ?? 'GET') === 'GET'
        ? json({ object: 'list', data: [{ id: 'gpt-4o', object: 'model', created: 1, owned_by: 'openai' }] })
        : json(completion('gpt-4o')),
    );
  }

  async function managerWith(defaultId: 'openai' | 'opper'): Promise<AIModelProviderManager> {
    listingGpt4o();
    const manager = new AIModelProviderManager();
    await manager.initialize({
      providers: [
        { providerId: 'openai', enabled: true, isDefault: defaultId === 'openai', config: { apiKey: 'openai-test-key' } },
        { providerId: 'opper', enabled: true, isDefault: defaultId === 'opper', config: { apiKey: KEY } },
      ],
    });
    return manager;
  }

  it('sends a model id both catalogs list to the default, Opper, though OpenAI registered first', async () => {
    const manager = await managerWith('opper');
    try {
      expect(manager.getProviderForModel('gpt-4o')?.providerId).toBe('opper');
    } finally {
      await manager.shutdown();
    }
  });

  it('keeps that id on OpenAI when OpenAI is the default', async () => {
    const manager = await managerWith('openai');
    try {
      expect(manager.getProviderForModel('gpt-4o')?.providerId).toBe('openai');
    } finally {
      await manager.shutdown();
    }
  });

  it("sends a vendor/model id to Opper, not to the vendor's own provider, when Opper is the default", async () => {
    const manager = await managerWith('opper');
    try {
      expect(manager.getProviderForModel('openai/gpt-4o')?.providerId).toBe('opper');
      expect(manager.getVendorPinningGateway('openai/gpt-4o')?.providerId).toBe('opper');
      expect(manager.getVendorPinningGateway('gpt-4o')).toBeUndefined();
    } finally {
      await manager.shutdown();
    }
  });

  it("sends a vendor/model id to the vendor's provider when Opper is not the default", async () => {
    const manager = await managerWith('openai');
    try {
      expect(manager.getProviderForModel('openai/gpt-4o')?.providerId).toBe('openai');
      expect(manager.getVendorPinningGateway('openai/gpt-4o')).toBeUndefined();
    } finally {
      await manager.shutdown();
    }
  });
});
