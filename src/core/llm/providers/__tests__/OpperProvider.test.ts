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

import type { ChatMessage, ModelCompletionResponse } from '../IProvider';
import { OpperProvider, type OpperProviderConfig } from '../implementations/OpperProvider';
import { OpenAIProvider, openAiReasoningCapabilities, openAiReasoningContextWindow } from '../implementations/OpenAIProvider';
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
    expect(provider.defaultModelId).toBe('gpt-6.2-sol');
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
    // The two OpenAI models have the tools, input and context window OpenAIProvider gives them.
    for (const id of ['gpt-6.2-sol', 'gpt-6-luna']) {
      expect(models.find((m) => m.modelId === id)).toMatchObject({
        capabilities: expect.arrayContaining(openAiReasoningCapabilities(id)),
        contextWindowSize: openAiReasoningContextWindow(id),
      });
    }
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
  /** OpenAI's model list names `id`, so OpenAI's catalog lists it beside Opper's. */
  function openAILists(id: string): void {
    fetchMock.mockImplementation(async (_url: unknown, init?: RequestInit) =>
      (init?.method ?? 'GET') === 'GET'
        ? json({ object: 'list', data: [{ id, object: 'model', created: 1, owned_by: 'openai' }] })
        : json(completion(id)),
    );
  }

  async function managerWith(defaultId: 'openai' | 'opper', listed = 'gpt-6.2-sol'): Promise<AIModelProviderManager> {
    openAILists(listed);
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
      expect(manager.getProviderForModel('gpt-6.2-sol')?.providerId).toBe('opper');
    } finally {
      await manager.shutdown();
    }
  });

  // OpenAI ends both on 2027-01-14. Until then a caller with Opper as its default who names one still reaches Opper.
  it.each(['gpt-4o', 'gpt-4o-mini'])('still sends %s to the default, Opper, though OpenAI lists it too', async (id) => {
    const manager = await managerWith('opper', id);
    try {
      expect(manager.getProviderForModel(id)?.providerId).toBe('opper');
    } finally {
      await manager.shutdown();
    }
  });

  it('keeps that id on OpenAI when OpenAI is the default', async () => {
    const manager = await managerWith('openai');
    try {
      expect(manager.getProviderForModel('gpt-6.2-sol')?.providerId).toBe('openai');
    } finally {
      await manager.shutdown();
    }
  });

  it("sends a vendor/model id to Opper, not to the vendor's own provider, when Opper is the default", async () => {
    const manager = await managerWith('opper');
    try {
      expect(manager.getProviderForModel('openai/gpt-6.2-sol')?.providerId).toBe('opper');
      expect(manager.getVendorPinningGateway('openai/gpt-6.2-sol')?.providerId).toBe('opper');
      expect(manager.getVendorPinningGateway('gpt-6.2-sol')).toBeUndefined();
    } finally {
      await manager.shutdown();
    }
  });

  it("sends a vendor/model id to the vendor's provider when Opper is not the default", async () => {
    const manager = await managerWith('openai');
    try {
      expect(manager.getProviderForModel('openai/gpt-6.2-sol')?.providerId).toBe('openai');
      expect(manager.getVendorPinningGateway('openai/gpt-6.2-sol')).toBeUndefined();
    } finally {
      await manager.shutdown();
    }
  });
});

describe("OpperProvider sends its key only over https, or plain http to this machine", () => {
  it.each(['http://opper-proxy.example/v3/compat', 'http://localhost.example/v3/compat', 'not a url'])(
    'refuses the base URL %j before any request, and stays not ready',
    async (baseURL) => {
      const provider = new OpperProvider();

      await expect(provider.initialize({ apiKey: KEY, baseURL })).rejects.toThrow(/https|not a valid URL/);

      expect(provider.isInitialized).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(['http://localhost:8080/v3/compat', 'http://127.0.0.1:8080/v3/compat', 'https://opper-proxy.example/v3/compat'])(
    'accepts the base URL %s',
    async (baseURL) => {
      const provider = new OpperProvider();

      await provider.initialize({ apiKey: KEY, baseURL });

      expect(provider.isInitialized).toBe(true);
      expect(sent()).toEqual([{ url: `${baseURL}/models`, method: 'GET', authorization: `Bearer ${KEY}`, body: undefined }]);
    },
  );
});

describe('OpperProvider judges a vendor/model id by its model name', () => {
  it('sends the effort and the output-token field for openai/gpt-5-mini as it does for gpt-5-mini, naming the id whole', async () => {
    const provider = await started();
    const options = { effort: 'high' as const, maxTokens: 100, temperature: 0.5 };

    await provider.generateCompletion('gpt-5-mini', [{ role: 'user', content: 'hello' }], options);
    await provider.generateCompletion('openai/gpt-5-mini', [{ role: 'user', content: 'hello' }], options);

    const [bare, pinned] = sent().map((request) => request.body!);
    expect(bare.reasoning_effort).toBeDefined();
    expect(pinned).toMatchObject({ model: 'openai/gpt-5-mini', reasoning_effort: bare.reasoning_effort, max_completion_tokens: 100 });
    expect(pinned).not.toHaveProperty('temperature');
    expect(pinned).not.toHaveProperty('max_tokens');
  });

  it('sends the effort on a streamed openai/gpt-5-mini call too', async () => {
    const provider = await started();
    fetchMock.mockResolvedValueOnce(
      new Response(
        `data: ${JSON.stringify({
          id: 'chatcmpl-opper',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'openai/gpt-5-mini',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    );

    for await (const _chunk of provider.generateCompletionStream('openai/gpt-5-mini', [{ role: 'user', content: 'hello' }], { effort: 'high' })) {
      // drained
    }

    expect(sent()[0]?.body).toMatchObject({ model: 'openai/gpt-5-mini', stream: true });
    expect(sent()[0]?.body?.reasoning_effort).toBeDefined();
  });

  it("finds a pinned model's catalog entry by its model name and names the pinned id", async () => {
    const provider = await started();

    const info = await provider.getModelInfo('anthropic/claude-sonnet-4-6');

    expect(info).toMatchObject({ modelId: 'anthropic/claude-sonnet-4-6', providerId: 'opper', contextWindowSize: 1000000 });
    expect(await provider.getModelInfo('claude-sonnet-4-6')).toMatchObject({ modelId: 'claude-sonnet-4-6', contextWindowSize: 1000000 });
    expect(await provider.getModelInfo('anthropic/not-a-listed-model')).toBeUndefined();
  });
});

describe("OpperProvider carries Gemini's thought signature from a tool call to the request with its result", () => {
  const tools = [{ type: 'function' as const, function: { name: 'lookup', description: 'Looks a word up.', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }];

  /** The second turn's messages: the question, the assistant's tool call as the first turn returned it, and its result. */
  function secondTurn(toolCalls: ChatMessage['tool_calls']): ChatMessage[] {
    return [
      { role: 'user', content: 'look up x' },
      { role: 'assistant', content: null, tool_calls: toolCalls },
      { role: 'tool', tool_call_id: 'call_1', content: '{"found":true}' },
    ];
  }

  it.each([
    { label: 'extra_content.google.thought_signature', call: { extra_content: { google: { thought_signature: 'sig-gemini-1' } } } },
    { label: 'the older top-level thought_signature', call: { thought_signature: 'sig-gemini-1' } },
  ])('reads the signature a whole answer carries as $label and sends it back', async ({ call }) => {
    const provider = await started();
    fetchMock.mockResolvedValueOnce(
      json({
        id: 'chatcmpl-opper',
        object: 'chat.completion',
        created: 1,
        model: 'gemini-3-pro',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' }, ...call }],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }),
    );

    const first = await provider.generateCompletion('gemini-3-pro', [{ role: 'user', content: 'look up x' }], { tools });
    const toolCalls = first.choices[0]?.message?.tool_calls;
    expect(toolCalls?.[0]).toMatchObject({ id: 'call_1', thoughtSignature: 'sig-gemini-1' });

    await provider.generateCompletion('gemini-3-pro', secondTurn(toolCalls), { tools });

    const messages = sent()[1]?.body?.messages as Array<Record<string, unknown>>;
    expect(messages[1]?.tool_calls).toEqual([
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'lookup', arguments: '{"q":"x"}' },
        extra_content: { google: { thought_signature: 'sig-gemini-1' } },
      },
    ]);
    expect(messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
  });

  it('reads the signature a streamed answer carries and sends it back on the streamed second turn', async () => {
    const provider = await started();
    const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
      `data: ${JSON.stringify({
        id: 'chatcmpl-opper',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'gemini-3-pro',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`;
    const stream = (parts: string[]) =>
      new Response([...parts, 'data: [DONE]\n\n'].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    fetchMock.mockResolvedValueOnce(
      stream([
        chunk(
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'lookup', arguments: '' },
                extra_content: { google: { thought_signature: 'sig-gemini-2' } },
              },
            ],
          },
          null,
        ),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"q":"x"}' } }] }, null),
        chunk({}, 'tool_calls'),
      ]),
    );

    const chunks: ModelCompletionResponse[] = [];
    for await (const c of provider.generateCompletionStream('gemini-3-pro', [{ role: 'user', content: 'look up x' }], { tools })) {
      chunks.push(c);
    }
    const final = chunks.find((c) => c.isFinal && c.choices[0]?.message?.tool_calls?.length);
    const toolCalls = final?.choices[0]?.message?.tool_calls;
    expect(toolCalls).toEqual([
      { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' }, thoughtSignature: 'sig-gemini-2' },
    ]);
    expect(chunks.flatMap((c) => c.toolCallsDeltas ?? []).find((d) => d.thoughtSignature)?.thoughtSignature).toBe('sig-gemini-2');

    fetchMock.mockResolvedValueOnce(stream([chunk({ role: 'assistant', content: 'found it' }, 'stop')]));
    for await (const _c of provider.generateCompletionStream('gemini-3-pro', secondTurn(toolCalls), { tools })) {
      // drained
    }

    const messages = sent()[1]?.body?.messages as Array<Record<string, unknown>>;
    expect(messages[1]?.tool_calls).toEqual([
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'lookup', arguments: '{"q":"x"}' },
        extra_content: { google: { thought_signature: 'sig-gemini-2' } },
      },
    ]);
  });

  it("never sends the signature to OpenAI's own API, whose schema has no such field", async () => {
    const openai = new OpenAIProvider();
    await openai.initialize({ apiKey: 'openai-test-key' });
    fetchMock.mockClear();

    await openai.generateCompletion(
      'gpt-4o',
      secondTurn([{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' }, thoughtSignature: 'sig-gemini-1' }]),
      { tools },
    );

    const messages = sent()[0]?.body?.messages as Array<Record<string, unknown>>;
    expect(messages[1]?.tool_calls).toEqual([{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }]);
    await openai.shutdown();
  });
});

describe('OpperProvider keeps the cost Opper reported for a Responses result marked failed and sent again', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('adds the failed attempt\'s reported cost to the answer\'s', async () => {
    const provider = await started();
    const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
    const costed = (body: unknown, cost: string): Response =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', 'X-Opper-Cost': cost } });
    fetchMock
      .mockResolvedValueOnce(
        costed({ id: 'resp_1', object: 'response', model: 'gpt-5.4', status: 'failed', error: { code: 'server_error', message: 'The model failed.' }, output: [], usage }, '0.01'),
      )
      .mockResolvedValueOnce(
        costed(
          { id: 'resp_2', object: 'response', model: 'gpt-5.4', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }], usage },
          '0.02',
        ),
      );
    vi.useFakeTimers();

    // A GPT-5 tool call goes to /responses.
    const call = provider.generateCompletion('gpt-5.4', [{ role: 'user', content: 'hello' }], {
      tools: [{ type: 'function', function: { name: 'lookup', description: 'Looks a word up.', parameters: { type: 'object', properties: {} } } }],
      maxAttempts: 2,
    });
    await vi.runAllTimersAsync();
    const result = await call;

    expect(sent().map((request) => request.url)).toEqual([`${BASE}/responses`, `${BASE}/responses`]);
    expect(result.usage?.costUSD).toBeCloseTo(0.03, 12);
  });
});

describe('AIModelProviderManager sends a catalog-listed vendor/model id to the default gateway, as GMI does', () => {
  it('resolves openai/text-embedding-3-small, which OpenAI\'s catalog lists, to Opper when Opper is the default', async () => {
    fetchMock.mockImplementation(async (_url: unknown, init?: RequestInit) =>
      (init?.method ?? 'GET') === 'GET'
        ? json({ object: 'list', data: [{ id: 'openai/text-embedding-3-small', object: 'model', created: 1, owned_by: 'openai' }] })
        : json(completion('gpt-4o')),
    );
    const managerWith = async (defaultId: 'openai' | 'opper'): Promise<AIModelProviderManager> => {
      const manager = new AIModelProviderManager();
      await manager.initialize({
        providers: [
          { providerId: 'openai', enabled: true, isDefault: defaultId === 'openai', config: { apiKey: 'openai-test-key' } },
          { providerId: 'opper', enabled: true, isDefault: defaultId === 'opper', config: { apiKey: KEY } },
        ],
      });
      return manager;
    };

    const viaOpper = await managerWith('opper');
    try {
      expect(await viaOpper.getProvider('openai')?.getModelInfo('openai/text-embedding-3-small')).toBeDefined();
      expect(viaOpper.getProviderForModel('openai/text-embedding-3-small')?.providerId).toBe('opper');
    } finally {
      await viaOpper.shutdown();
    }
    const viaOpenAI = await managerWith('openai');
    try {
      expect(viaOpenAI.getProviderForModel('openai/text-embedding-3-small')?.providerId).toBe('openai');
    } finally {
      await viaOpenAI.shutdown();
    }
  });
});

describe('OpperProvider keeps the state it serves when a later config is refused, and sends nothing once stopped', () => {
  it('keeps the default model of the config it serves when the delegate refuses a later one', async () => {
    const provider = await started({ defaultModelId: 'claude-sonnet-4-6' });

    await expect(provider.initialize({ apiKey: KEY, defaultModelId: 'gpt-4o-mini', keyPool: { cooldownMs: 0 } })).rejects.toThrow();

    expect(provider.isInitialized).toBe(true);
    expect(provider.defaultModelId).toBe('claude-sonnet-4-6');
  });

  it('reports unhealthy after shutdown without sending a request', async () => {
    const provider = await started();
    await provider.shutdown();
    fetchMock.mockClear();

    expect((await provider.checkHealth()).isHealthy).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('AIModelProviderManager serves a replaced provider by its own catalog', () => {
  it('drops the catalog memberships of the instance a later entry with the same id replaced', async () => {
    fetchMock.mockImplementation(async (_url: unknown, init?: RequestInit) => {
      if ((init?.method ?? 'GET') !== 'GET') return json(completion('gpt-6.2-sol'));
      // The first OpenAI entry's key lists gpt-6.2-sol, the second's only gpt-6-luna; Opper serves its own catalog.
      const id = new Headers(init?.headers).get('authorization') === 'Bearer openai-first-key' ? 'gpt-6.2-sol' : 'gpt-6-luna';
      return json({ object: 'list', data: [{ id, object: 'model', created: 1, owned_by: 'openai' }] });
    });
    const manager = new AIModelProviderManager();
    await manager.initialize({
      providers: [
        { providerId: 'opper', enabled: true, config: { apiKey: KEY } },
        { providerId: 'openai', enabled: true, isDefault: true, config: { apiKey: 'openai-first-key' } },
        { providerId: 'openai', enabled: true, isDefault: true, config: { apiKey: 'openai-second-key' } },
      ],
    });
    try {
      // The OpenAI instance served now does not list gpt-6.2-sol, so the default's preference no longer takes it there:
      // it goes to Opper, the first catalog that listed it.
      expect(manager.getProviderForModel('gpt-6.2-sol')?.providerId).toBe('opper');
      expect(manager.getProviderForModel('gpt-6-luna')?.providerId).toBe('openai');
    } finally {
      await manager.shutdown();
    }
  });
});
