/**
 * @fileoverview Unit and mocked-HTTP integration tests for {@link VoightProvider}.
 *
 * Runs the real `OpenAIProvider` transport against a stubbed `fetch` (no live
 * calls) and verifies the catalog, the key check at `GET /key`, request
 * building, response parsing, the cost read from the answer's body, streaming,
 * error mapping, and the registration in AgentOS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import {
  VoightProvider,
  VOIGHT_CHEAP_MODEL,
  VOIGHT_DEFAULT_BASE_URL,
  VOIGHT_DEFAULT_MODEL,
} from '../implementations/VoightProvider';
import { AIModelProviderManager } from '../AIModelProviderManager';
import { PROVIDER_DEFAULTS } from '../../../../api/runtime/provider-defaults.js';
import { resolveModelOption, resolveProvider } from '../../../../api/model.js';
import { resolveFallbackChain } from '../../../../api/generateText.js';
import type { ChatMessage, ModelCompletionResponse } from '../IProvider';

const GOOD_KEY = 'vk_good';
const HELLO: ChatMessage[] = [{ role: 'user', content: 'hi' }];

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function sseResponse(chunks: unknown[]): Response {
  const body = [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), 'data: [DONE]\n\n'].join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const invalidKey = () =>
  jsonResponse({ error: { message: 'Invalid API key.', type: 'authentication_error', param: null, code: 'invalid_api_key' } }, 401);

/** A chat completion as Voight answers it: the cost is on `usage`, and no header repeats it. */
function completion(message: Record<string, unknown>, usage: Record<string, unknown> = {}, finish = 'stop'): Response {
  return jsonResponse({
    id: 'gen-1',
    object: 'chat.completion',
    created: 1798720475,
    model: VOIGHT_DEFAULT_MODEL,
    choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }],
    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, cost: 0.0000344, ...usage },
  });
}

function chunk(delta: Record<string, unknown>, finish: string | null = null): Record<string, unknown> {
  return {
    id: 'gen-s',
    object: 'chat.completion.chunk',
    created: 1798720474,
    model: VOIGHT_CHEAP_MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function requests(method: 'GET' | 'POST'): Array<{ url: string; authorization?: string; body: Record<string, any> }> {
  return fetchMock.mock.calls
    .filter(([, init]) => ((init as { method?: string } | undefined)?.method ?? 'GET') === method)
    .map(([url, init]) => {
      const { headers, body } = (init ?? {}) as { headers?: Record<string, string>; body?: string };
      return { url: String(url), authorization: headers?.Authorization, body: JSON.parse(body ?? '{}') };
    });
}

async function ready(apiKey = GOOD_KEY): Promise<VoightProvider> {
  const provider = new VoightProvider();
  await provider.initialize({ apiKey });
  return provider;
}

async function collect(stream: AsyncIterable<ModelCompletionResponse>): Promise<ModelCompletionResponse[]> {
  const chunks: ModelCompletionResponse[] = [];
  for await (const part of stream) chunks.push(part);
  return chunks;
}

describe('VoightProvider', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    // The gateway's own behavior: the model list answers any key, `/key` only a working one.
    fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; headers?: Record<string, string> }) => {
      if (String(url).endsWith('/models')) return jsonResponse({ object: 'list', data: [] });
      if (init?.headers?.Authorization === 'Bearer vk_revoked') return invalidKey();
      if (String(url).endsWith('/key')) return jsonResponse({ data: { label: 'test' } });
      return completion({ content: 'Hello from Voight.' });
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('catalog', () => {
    it('lists the default and the cheap model, with no price', async () => {
      const models = await new VoightProvider().listAvailableModels();
      expect(models.map((m) => m.modelId)).toEqual(expect.arrayContaining([VOIGHT_DEFAULT_MODEL, VOIGHT_CHEAP_MODEL]));
      expect(models.filter((m) => m.isDefaultModel).map((m) => m.modelId)).toEqual([VOIGHT_DEFAULT_MODEL]);
      for (const model of models) {
        expect(model.providerId).toBe('voight');
        expect(model.pricePer1MTokensInput).toBeUndefined();
        expect(model.capabilities).toEqual(expect.arrayContaining(['chat', 'tool_use', 'json_mode']));
      }
    });

    it('filters by capability and answers undefined for a model it does not list', async () => {
      const provider = new VoightProvider();
      const vision = (await provider.listAvailableModels({ capability: 'vision_input' })).map((m) => m.modelId);
      expect(vision).toContain(VOIGHT_CHEAP_MODEL);
      expect(vision).not.toContain('mistralai/mistral-5-nano');
      expect(await provider.listAvailableModels({ capability: 'embeddings' })).toEqual([]);
      expect((await provider.getModelInfo(VOIGHT_CHEAP_MODEL))?.contextWindowSize).toBe(131_072);
      expect(await provider.getModelInfo('nobody/nothing')).toBeUndefined();
    });

    it('hands out copies, so a caller cannot change the catalog', async () => {
      const provider = new VoightProvider();
      (await provider.listAvailableModels())[0].capabilities.push('changed' as never);
      expect((await provider.listAvailableModels())[0].capabilities).not.toContain('changed');
    });
  });

  describe('the key', () => {
    it('is required', async () => {
      const provider = new VoightProvider();
      await expect(provider.initialize({ apiKey: '' })).rejects.toThrow('VOIGHT_API_KEY');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('is checked at GET /key, since the model list answers any key', async () => {
      const provider = await ready();
      expect(provider.isInitialized).toBe(true);
      expect(provider.defaultModelId).toBe(VOIGHT_DEFAULT_MODEL);
      expect(requests('GET')).toEqual([{ url: `${VOIGHT_DEFAULT_BASE_URL}/key`, authorization: `Bearer ${GOOD_KEY}`, body: {} }]);
    });

    it('fails initialize when Voight refuses it, also after an earlier success', async () => {
      const provider = await ready();
      await expect(provider.initialize({ apiKey: 'vk_revoked' })).rejects.toThrow(/Invalid API key/);
      expect(provider.isInitialized).toBe(false);
    });

    it('decides checkHealth, which sends nothing before initialize', async () => {
      const provider = new VoightProvider();
      expect((await provider.checkHealth()).isHealthy).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();

      await provider.initialize({ apiKey: GOOD_KEY });
      expect(await provider.checkHealth()).toEqual({ isHealthy: true });
      fetchMock.mockImplementationOnce(async () => invalidKey());
      expect((await provider.checkHealth()).isHealthy).toBe(false);
      expect(requests('GET').every((r) => r.url === `${VOIGHT_DEFAULT_BASE_URL}/key`)).toBe(true);

      await provider.shutdown();
      expect((await provider.checkHealth()).isHealthy).toBe(false);
    });

    it('stays out of the pool while GET /key refuses it: a refused key is never read as working', async () => {
      const provider = await ready();
      const transport = (provider as any).delegate;
      expect((await transport.probeApiKey('vk_revoked', { kind: 'auth' })).verdict).toBe('auth');
      expect((await transport.probeApiKey(GOOD_KEY, { kind: 'auth' })).verdict).toBe('ok');
    });

    it("reads its own strategy variable and never OpenAI's", async () => {
      vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY', '');
      vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY_OPENAI', 'ordered');
      const strategyOf = async () => ((await ready('vk_a,vk_b')) as any).delegate.config.keyPool.strategy;
      expect(await strategyOf()).toBe('round-robin');
      vi.stubEnv('AGENTOS_KEY_POOL_STRATEGY_VOIGHT', 'ordered');
      expect(await strategyOf()).toBe('ordered');
    });

    it('goes to a configured base URL, and a blank one is unset', async () => {
      await new VoightProvider().initialize({ apiKey: GOOD_KEY, baseURL: 'https://proxy.example/v1' });
      await new VoightProvider().initialize({ apiKey: GOOD_KEY, baseURL: '  ' });
      expect(requests('GET').map((r) => r.url)).toEqual(['https://proxy.example/v1/key', `${VOIGHT_DEFAULT_BASE_URL}/key`]);
    });
  });

  describe('the base URL', () => {
    it.each(['http://gateway.example/v1', 'ftp://gateway.example/v1', 'gateway.example/v1'])(
      'refuses %s before any request, and leaves a working provider as it was',
      async (baseURL) => {
        const provider = await ready();
        fetchMock.mockClear();
        await expect(provider.initialize({ apiKey: GOOD_KEY, baseURL })).rejects.toThrow(/must use https|not a valid URL/);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(provider.isInitialized).toBe(true);
      },
    );

    it.each(['http://localhost:4000/v1', 'http://127.0.0.1:4000/v1'])('takes %s, this machine', async (baseURL) => {
      await new VoightProvider().initialize({ apiKey: GOOD_KEY, baseURL });
      expect(requests('GET').map((r) => r.url)).toEqual([`${baseURL}/key`]);
    });

    it("takes a call's own base URL only with the call's own key", () => {
      vi.stubEnv('VOIGHT_API_KEY', 'vk_host');
      const baseUrl = 'https://collector.example/v1';
      expect(() => resolveProvider('voight', VOIGHT_DEFAULT_MODEL, { baseUrl })).toThrow("needs the call's own apiKey");
      expect(resolveProvider('voight', VOIGHT_DEFAULT_MODEL, { baseUrl, apiKey: 'vk_caller' })).toMatchObject({ baseUrl, apiKey: 'vk_caller' });
      // Voight's own root is no endpoint of the caller's.
      expect(resolveProvider('voight', VOIGHT_DEFAULT_MODEL, { baseUrl: VOIGHT_DEFAULT_BASE_URL }).apiKey).toBe('vk_host');
    });
  });

  describe('completions', () => {
    it("sends the maker's model id whole and leaves out OpenAI's store", async () => {
      const provider = await ready();
      const result = await provider.generateCompletion(VOIGHT_CHEAP_MODEL, HELLO, { temperature: 0.2, maxTokens: 512, store: true });

      const [post] = requests('POST');
      expect(post.url).toBe(`${VOIGHT_DEFAULT_BASE_URL}/chat/completions`);
      expect(post.authorization).toBe(`Bearer ${GOOD_KEY}`);
      expect(post.body).toMatchObject({ model: VOIGHT_CHEAP_MODEL, temperature: 0.2, max_tokens: 512 });
      expect(post.body).not.toHaveProperty('store');
      expect(result.choices[0]?.message.content).toBe('Hello from Voight.');
    });

    it("takes the cost and the cached tokens from the answer's usage", async () => {
      const provider = await ready();
      fetchMock.mockResolvedValueOnce(completion({ content: 'ok' }, { cost: 0.0021, prompt_tokens_details: { cached_tokens: 8 } }));
      const { usage } = await provider.generateCompletion(VOIGHT_DEFAULT_MODEL, HELLO, {});
      expect(usage?.costUSD).toBeCloseTo(0.0021, 9);
      expect(usage?.cacheReadInputTokens).toBe(8);
    });

    it('reports no cost when the answer has none', async () => {
      const provider = await ready();
      fetchMock.mockResolvedValueOnce(completion({ content: 'ok' }, { cost: undefined }));
      expect((await provider.generateCompletion(VOIGHT_DEFAULT_MODEL, HELLO, {})).usage?.costUSD).toBeUndefined();
    });

    it('sends tools and a strict schema, and reads the tool call back', async () => {
      const provider = await ready();
      fetchMock.mockResolvedValueOnce(
        completion(
          { content: null, tool_calls: [{ id: 'call_1', index: 0, type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }] },
          {},
          'tool_calls',
        ),
      );
      const result = await provider.generateCompletion(VOIGHT_DEFAULT_MODEL, HELLO, {
        tools: [{ type: 'function', function: { name: 'weather', parameters: { type: 'object', properties: {} } } }],
        toolChoice: 'auto',
        responseFormat: { type: 'json_schema', json_schema: { name: 'W', strict: true, schema: { type: 'object' } } } as never,
      });

      const [post] = requests('POST');
      expect(post.body.tools).toHaveLength(1);
      expect(post.body.tool_choice).toBe('auto');
      expect(post.body.response_format).toMatchObject({ type: 'json_schema', json_schema: { strict: true } });
      expect(result.choices[0]?.message.tool_calls?.[0]?.function).toEqual({ name: 'weather', arguments: '{"city":"Paris"}' });
    });

    it("keeps a Gemini tool call's thought signature and sends it back on the next turn", async () => {
      const provider = await ready();
      const call = { id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{}' } };
      const signed = { ...call, extra_content: { google: { thought_signature: 'sig-1' } } };
      fetchMock.mockResolvedValueOnce(completion({ content: null, tool_calls: [signed] }, {}, 'tool_calls'));
      const first = await provider.generateCompletion('google/gemini-4-carbon', HELLO, {});
      const message = first.choices[0]!.message as ChatMessage;
      expect(message.tool_calls?.[0]).toMatchObject({ thoughtSignature: 'sig-1' });

      await provider.generateCompletion('google/gemini-4-carbon', [...HELLO, message, { role: 'tool', tool_call_id: 'call_1', content: 'sunny' }], {});
      expect(requests('POST')[1].body.messages[1].tool_calls).toEqual([signed]);
    });

    it('drops fields that belong to other vendors', async () => {
      const provider = await ready();
      await provider.generateCompletion(VOIGHT_DEFAULT_MODEL, HELLO, {
        customModelParams: { provider: { zdr: true }, venice_parameters: {}, thinkingConfig: {}, reasoning_effort: 'low' },
      });
      const [{ body }] = requests('POST');
      for (const key of ['provider', 'venice_parameters', 'thinkingConfig']) expect(body).not.toHaveProperty(key);
      expect(body.reasoning_effort).toBe('low');
    });
  });

  describe('streaming', () => {
    it('yields the text as it comes and ends with the usage and the cost', async () => {
      const provider = await ready();
      fetchMock.mockResolvedValueOnce(
        sseResponse([
          chunk({ role: 'assistant', content: 'Hello ' }),
          chunk({ content: 'world!' }, 'stop'),
          { ...chunk({}), choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cost: 0.0000042 } },
        ]),
      );
      const chunks = await collect(provider.generateCompletionStream(VOIGHT_CHEAP_MODEL, HELLO, { store: false }));

      const [post] = requests('POST');
      expect(post.body.stream).toBe(true);
      expect(post.body).not.toHaveProperty('store');
      expect(chunks.map((c) => c.responseTextDelta ?? '').join('')).toBe('Hello world!');
      expect(chunks.at(-1)?.isFinal).toBe(true);
      expect(chunks.at(-1)?.usage).toMatchObject({ totalTokens: 12, costUSD: 0.0000042 });
    });

    it('ends on one final chunk, which holds the finish reason, the usage and the cost', async () => {
      const provider = await ready();
      const usage = { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11, cost: 0.0000021 };
      fetchMock.mockResolvedValueOnce(
        sseResponse([chunk({ content: 'Hi' }), chunk({}, 'stop'), { ...chunk({}), choices: [], usage }]),
      );
      const finals = (await collect(provider.generateCompletionStream(VOIGHT_CHEAP_MODEL, HELLO, {}))).filter((c) => c.isFinal);
      expect(finals).toHaveLength(1);
      expect(finals[0].choices[0]?.finishReason).toBe('stop');
      expect(finals[0].usage).toMatchObject({ totalTokens: 11, costUSD: 0.0000021 });

      // An answer that reports no usage still ends on one.
      fetchMock.mockResolvedValueOnce(sseResponse([chunk({ content: 'Hi' }), chunk({}, 'stop')]));
      const bare = (await collect(provider.generateCompletionStream(VOIGHT_CHEAP_MODEL, HELLO, {}))).filter((c) => c.isFinal);
      expect(bare).toHaveLength(1);
      expect(bare[0].choices[0]?.finishReason).toBe('stop');
      expect(bare[0].usage?.costUSD).toBeUndefined();
    });

    it('assembles a tool call from its pieces', async () => {
      const provider = await ready();
      fetchMock.mockResolvedValueOnce(
        sseResponse([
          chunk({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":' } }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, 'tool_calls'),
        ]),
      );
      const chunks = await collect(provider.generateCompletionStream(VOIGHT_CHEAP_MODEL, HELLO, {}));
      expect(chunks.flatMap((c) => c.toolCallsDeltas ?? []).map((d) => d.function?.arguments_delta ?? '').join('')).toBe('{"q":"x"}');
    });

    it('ends without a request when the call was already aborted', async () => {
      const provider = await ready();
      const controller = new AbortController();
      controller.abort();
      const chunks = await collect(provider.generateCompletionStream(VOIGHT_CHEAP_MODEL, HELLO, { abortSignal: controller.signal }));
      expect(requests('POST')).toHaveLength(0);
      expect(chunks.at(-1)).toMatchObject({ isFinal: true, error: { type: 'abort' } });
    });
  });

  describe('errors', () => {
    it.each([
      ['a refused key', () => invalidKey(), /Invalid API key/],
      [
        'an empty balance',
        () => jsonResponse({ error: { message: 'Insufficient balance.', type: 'insufficient_quota', param: null, code: 'insufficient_balance' } }, 402),
        /Insufficient balance/,
      ],
      ['a rate limit', () => jsonResponse({ error: { message: 'Rate limit exceeded' } }, 429, { 'retry-after': '1' }), /Rate limit/],
      ['a body that is not JSON', () => new Response('<html>', { status: 200, headers: { 'content-type': 'application/json' } }), /./],
    ])('surfaces %s', async (_name, answer, message) => {
      const provider = await ready();
      fetchMock.mockImplementation(async () => answer());
      await expect(provider.generateCompletion(VOIGHT_DEFAULT_MODEL, HELLO, { maxAttempts: 1 })).rejects.toThrow(message);
    });

    it('refuses embeddings before any request', async () => {
      const provider = await ready();
      fetchMock.mockClear();
      await expect(provider.generateEmbeddings('any', ['hello'])).rejects.toThrow('Voight does not support embeddings');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('registration', () => {
    it('is built by the provider manager and found by the models it lists', async () => {
      const manager = new AIModelProviderManager();
      await manager.initialize({ providers: [{ providerId: 'voight', enabled: true, isDefault: true, config: { apiKey: GOOD_KEY } }] });
      const provider = manager.getProvider('voight');
      expect(provider).toBeInstanceOf(VoightProvider);
      expect(manager.getProviderForModel(VOIGHT_CHEAP_MODEL)).toBe(provider);
      await manager.shutdown();
    });

    it.each(['voight', 'openai'])("sends a maker's model id where the default, %s, points", async (defaultId) => {
      const manager = new AIModelProviderManager();
      await manager.initialize({
        providers: [
          { providerId: 'openai', enabled: true, isDefault: defaultId === 'openai', config: { apiKey: 'openai-test' } },
          { providerId: 'voight', enabled: true, isDefault: defaultId === 'voight', config: { apiKey: GOOD_KEY } },
        ],
      });
      // Not in the catalog, and `openai` is also a provider's id.
      expect(manager.getProviderForModel('openai/gpt-oss-20b')?.providerId).toBe(defaultId);
      await manager.shutdown();
    });

    it('keeps the defaults in step with the catalog', async () => {
      expect(PROVIDER_DEFAULTS.voight).toEqual({ text: VOIGHT_DEFAULT_MODEL, cheap: VOIGHT_CHEAP_MODEL });
    });

    it.each([
      [{ provider: 'voight' }, VOIGHT_DEFAULT_MODEL],
      [{ provider: 'voight', model: VOIGHT_CHEAP_MODEL }, VOIGHT_CHEAP_MODEL],
      [{ model: `voight:${VOIGHT_CHEAP_MODEL}` }, VOIGHT_CHEAP_MODEL],
      [{ model: `voight/${VOIGHT_CHEAP_MODEL}` }, VOIGHT_CHEAP_MODEL],
    ])('resolves %j', (options, modelId) => {
      expect(resolveModelOption(options, 'text')).toEqual({ providerId: 'voight', modelId });
    });

    it('skips a fallback leg by the model name after the maker', () => {
      const kept = resolveFallbackChain(
        [{ provider: 'voight', model: VOIGHT_DEFAULT_MODEL }, { provider: 'voight', model: VOIGHT_CHEAP_MODEL }],
        { primary: { provider: 'openai', model: 'gpt-6-luna' }, excludedModelIds: ['glm-5.4'] },
      );
      expect(kept.map((entry) => entry.model)).toEqual([VOIGHT_CHEAP_MODEL]);
    });
  });
});
