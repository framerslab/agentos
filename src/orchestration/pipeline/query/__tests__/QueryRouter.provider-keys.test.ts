/**
 * @fileoverview The credentials QueryRouter hands its classifier and
 * generator: a route takes its own provider's key and endpoint, so one
 * vendor's key never reaches another, and a MiniMax key alone gives the
 * router MiniMax defaults.
 *
 * `generateText` is mocked to record the options of each call. The provider
 * manager the embedding step builds is mocked to record the provider and key
 * it is given and then to fail, so no case reaches the network and retrieval
 * falls back to keywords.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../api/generateText.js', () => ({
  generateText: vi.fn(),
}));

/** The provider and key each embedding step hands the provider manager, in order. */
const embeddingProviders = vi.hoisted(() => [] as Array<{ providerId: string; apiKey?: string }>);
/** The base URL each embedding step hands the provider manager, in order; undefined when it gives none. */
const embeddingBaseUrls = vi.hoisted(() => [] as Array<string | undefined>);

vi.mock('../../../../core/llm/providers/AIModelProviderManager.js', () => ({
  AIModelProviderManager: class {
    async initialize(config: { providers: Array<{ providerId: string; config: { apiKey?: string; baseUrl?: string } }> }): Promise<void> {
      for (const entry of config.providers) {
        embeddingProviders.push({ providerId: entry.providerId, apiKey: entry.config.apiKey });
        embeddingBaseUrls.push(entry.config.baseUrl);
      }
      throw new Error('embeddings are not used in these cases');
    }
  },
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual('node:fs');
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(true),
    readdirSync: vi.fn().mockReturnValue([
      { name: 'pricing.md', isDirectory: () => false, isFile: () => true },
    ]),
    readFileSync: vi.fn().mockReturnValue('# Pricing\n\nStarts at $19/month for the Starter plan.'),
  };
});

const FLASH = 'MiniMax-M3.1-Flash';

const PROVIDER_VARIABLES = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'TOGETHER_API_KEY',
  'MISTRAL_API_KEY',
  'XAI_API_KEY',
  'VENICE_API_KEY',
  'BF16_API_KEY',
  'OPENROUTER_API_KEY',
  'REQUESTY_API_KEY',
  'OPPER_API_KEY',
  'VOIGHT_API_KEY',
  'MINIMAX_API_KEY',
  'MINIMAX_BASE_URL',
  'OLLAMA_BASE_URL',
  'OPENAI_BASE_URL',
  'OPENROUTER_BASE_URL',
];

/** The classifier's answer, with its retrieval plan: tier 0, so the generator answers with no retrieval. */
function classifierReply() {
  return {
    text: JSON.stringify({
      thinking: 'Pricing is in the corpus.',
      tier: 0,
      strategy: 'none',
      confidence: 0.95,
      internal_knowledge_sufficient: true,
      suggested_sources: [],
      tools_needed: [],
      sources: { vector: false, bm25: false, graph: false, raptor: false, memory: false, multimodal: false },
      hyde: { enabled: false, hypothesisCount: 0 },
      memoryTypes: [],
      modalities: ['text'],
      temporal: { preferRecent: false, recencyBoost: 1.0, maxAgeMs: null },
      graphConfig: { maxDepth: 2, minEdgeWeight: 0.3 },
      raptorLayers: [0],
      deepResearch: false,
      skills: [],
      tools: [],
      extensions: [],
      requires_external_calls: false,
    }),
    provider: 'minimax',
    model: FLASH,
    usage: { promptTokens: 80, completionTokens: 30, totalTokens: 110 },
    toolCalls: [],
    finishReason: 'stop' as const,
  };
}

function answerReply() {
  return {
    text: 'The Starter plan costs $19/month.',
    provider: 'minimax',
    model: FLASH,
    usage: { promptTokens: 150, completionTokens: 60, totalTokens: 210 },
    toolCalls: [],
    finishReason: 'stop' as const,
  };
}

type CallOptions = { provider?: string; model?: string; apiKey?: string; baseUrl?: string };

/**
 * Loads the router and the mocked `generateText` afresh, after the case has
 * set its environment: the router's defaults are read from the environment
 * when its module loads.
 */
async function loadRouter() {
  vi.resetModules();
  const { QueryRouter } = await import('../QueryRouter.js');
  const { generateText } = await import('../../../../api/generateText.js');
  const mockGenerateText = vi.mocked(generateText);
  mockGenerateText.mockResolvedValueOnce(classifierReply() as never).mockResolvedValueOnce(answerReply() as never);
  return { QueryRouter, mockGenerateText };
}

async function routeOnce(
  QueryRouter: Awaited<ReturnType<typeof loadRouter>>['QueryRouter'],
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const router = new QueryRouter({
    knowledgeCorpus: ['/fake/docs'],
    graphEnabled: false,
    deepResearchEnabled: false,
    cacheResults: false,
    ...overrides,
  });
  await router.init();
  await router.route('How much does it cost?');
}

function callsOf(mockGenerateText: Awaited<ReturnType<typeof loadRouter>>['mockGenerateText']): CallOptions[] {
  return mockGenerateText.mock.calls.map(([options]) => options as CallOptions);
}

const MINIMAX_ROUTE = {
  classifierProvider: 'minimax',
  classifierModel: FLASH,
  generationProvider: 'minimax',
  generationModel: FLASH,
  generationModelDeep: FLASH,
};

const OPENAI_ROUTE = {
  classifierProvider: 'openai',
  classifierModel: 'gpt-4o-mini',
  generationProvider: 'openai',
  generationModel: 'gpt-4o-mini',
  generationModelDeep: 'gpt-4o',
};

describe('QueryRouter credentials per route', () => {
  beforeEach(() => {
    for (const name of PROVIDER_VARIABLES) vi.stubEnv(name, '');
    embeddingProviders.length = 0;
    embeddingBaseUrls.length = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults the classifier and the generator to MiniMax when its key is the only one set', async () => {
    vi.stubEnv('MINIMAX_API_KEY', 'test-minimax-key');
    vi.stubEnv('OLLAMA_BASE_URL', 'http://127.0.0.1:11434');
    const { QueryRouter, mockGenerateText } = await loadRouter();

    await routeOnce(QueryRouter);

    const calls = callsOf(mockGenerateText);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toMatchObject({ provider: 'minimax', model: FLASH, apiKey: 'test-minimax-key' });
      // Ollama's URL is not MiniMax's endpoint.
      expect(call.baseUrl).toBeUndefined();
    }
  });

  it.each([
    ['requesty', 'REQUESTY_API_KEY', 'openai/gpt-6-luna', undefined],
    ['opper', 'OPPER_API_KEY', 'gpt-6-luna', { providerId: 'opper', apiKey: 'test-only-key' }],
    ['voight', 'VOIGHT_API_KEY', 'qwen/qwen4-35b-a3b', undefined],
  ])('defaults the classifier and the generator to %s when its key is the only one set', async (provider, variable, model, embedding) => {
    vi.stubEnv(variable, 'test-only-key');
    const { QueryRouter, mockGenerateText } = await loadRouter();

    await routeOnce(QueryRouter);

    const calls = callsOf(mockGenerateText);
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call).toMatchObject({ provider, model, apiKey: 'test-only-key' });
    // Requesty names its models by maker, so it is asked for no embedding by the router's plain model id. Voight serves none.
    expect(embeddingProviders).toEqual(embedding ? [embedding] : []);
  });

  it.each([
    ['REQUESTY_API_KEY', 'MINIMAX_API_KEY', 'minimax'],
    ['OPPER_API_KEY', 'MINIMAX_API_KEY', 'minimax'],
    ['VOIGHT_API_KEY', 'MINIMAX_API_KEY', 'minimax'],
    ['REQUESTY_API_KEY', 'OPENROUTER_API_KEY', 'openrouter'],
  ])('keeps the provider an environment ran on when %s is set beside %s', async (added, before, provider) => {
    vi.stubEnv(added, 'test-added-key');
    vi.stubEnv(before, 'test-key-before');
    const { QueryRouter, mockGenerateText } = await loadRouter();

    await routeOnce(QueryRouter);

    for (const call of callsOf(mockGenerateText)) expect(call).toMatchObject({ provider, apiKey: 'test-key-before' });
  });

  it("defaults the classifier and the plain tiers to Claude Haiku 5.5 and the deep tiers to Claude Sonnet 5.5 when Anthropic's key is the only one set", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-anthropic-key');
    // The defaults are read from the environment when the module loads.
    vi.resetModules();
    const { DEFAULT_QUERY_ROUTER_CONFIG } = await import('../types.js');

    expect(DEFAULT_QUERY_ROUTER_CONFIG).toMatchObject({
      classifierProvider: 'anthropic',
      classifierModel: 'claude-haiku-5-5',
      generationProvider: 'anthropic',
      generationModel: 'claude-haiku-5-5',
      generationModelDeep: 'claude-sonnet-5-5',
    });
  });

  it("sends a MiniMax route MiniMax's key, never another vendor's", async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
    vi.stubEnv('MINIMAX_API_KEY', 'test-minimax-key');
    const { QueryRouter, mockGenerateText } = await loadRouter();

    await routeOnce(QueryRouter, MINIMAX_ROUTE);

    const calls = callsOf(mockGenerateText);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toMatchObject({ provider: 'minimax', apiKey: 'test-minimax-key' });
      expect(call.baseUrl).toBeUndefined();
    }
  });

  it("gives a MiniMax route no key of another vendor's when MiniMax has none", async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    const { QueryRouter, mockGenerateText } = await loadRouter();

    await routeOnce(QueryRouter, MINIMAX_ROUTE);

    const calls = callsOf(mockGenerateText);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.provider).toBe('minimax');
      expect(call.apiKey).toBeUndefined();
      expect(call.baseUrl).toBeUndefined();
    }
  });

  it('keeps the OpenRouter fallback of an OpenAI route', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    vi.stubEnv('MINIMAX_API_KEY', 'test-minimax-key');
    const { QueryRouter, mockGenerateText } = await loadRouter();

    await routeOnce(QueryRouter, {
      classifierProvider: 'openai',
      classifierModel: 'gpt-4o-mini',
      generationProvider: 'openai',
      generationModel: 'gpt-4o-mini',
      generationModelDeep: 'gpt-4o',
    });

    const calls = callsOf(mockGenerateText);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toMatchObject({
        provider: 'openai',
        apiKey: 'test-openrouter-key',
        baseUrl: 'https://openrouter.ai/api/v1',
      });
    }
  });

  it("gives OpenAI embeddings the OpenRouter key with OpenRouter's URL, never Anthropic's key", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-anthropic-key');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    const { QueryRouter } = await loadRouter();

    await routeOnce(QueryRouter, { embeddingProvider: 'openai' });

    expect(embeddingProviders).toEqual([{ providerId: 'openai', apiKey: 'test-openrouter-key' }]);
    expect(embeddingBaseUrls).toEqual(['https://openrouter.ai/api/v1']);
  });

  it("keeps a caller's embedding key on OpenAI when MiniMax's key is the only one set", async () => {
    vi.stubEnv('MINIMAX_API_KEY', 'test-minimax-key');
    const { QueryRouter } = await loadRouter();

    // The default embedding model is OpenAI's text-embedding-3-small; MiniMax publishes no embedding model.
    await routeOnce(QueryRouter, { embeddingProvider: 'openai', embeddingApiKey: 'test-openai-embedding-key' });

    expect(embeddingProviders).toEqual([{ providerId: 'openai', apiKey: 'test-openai-embedding-key' }]);
  });

  it('refuses a key whose providers it would take from the environment', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-anthropic-key');
    const { QueryRouter } = await loadRouter();
    const router = (overrides: Record<string, unknown>) => () => new QueryRouter({ knowledgeCorpus: ['/fake/docs'], ...overrides });

    expect(router({ apiKey: 'test-openai-inline-key' })).toThrow('set classifierProvider and generationProvider');
    expect(router({ baseUrl: 'https://gateway.example/v1', classifierProvider: 'openai' })).toThrow('set generationProvider with');
    expect(router({ embeddingApiKey: 'test-openai-embedding-key' })).toThrow('set embeddingProvider with');
    // Nothing given, or blank: the environment's provider and its own key.
    expect(router({ apiKey: '', baseUrl: ' ', embeddingApiKey: '' })).not.toThrow();
  });

  it("gives an embedding provider its own key, never another vendor's", async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
    vi.stubEnv('GEMINI_API_KEY', 'test-gemini-key');
    const { QueryRouter } = await loadRouter();

    await routeOnce(QueryRouter, { embeddingProvider: 'gemini', embeddingModel: 'gemini-embedding-2' });

    expect(embeddingProviders).toEqual([{ providerId: 'gemini', apiKey: 'test-gemini-key' }]);
  });

  it('builds no MiniMax embedding provider from an OpenAI key', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
    const { QueryRouter } = await loadRouter();

    await routeOnce(QueryRouter, { embeddingProvider: 'minimax' });

    // MiniMax's own key is unset, so the embedding step has no key and retrieval stays on keywords.
    expect(embeddingProviders).toEqual([]);
  });

  it("keeps the router's apiKey off an embedding provider of another vendor", async () => {
    vi.stubEnv('MINIMAX_API_KEY', 'test-minimax-key');
    const { QueryRouter } = await loadRouter();

    // The classifier and the generator take this key; embeddings default to OpenAI.
    await routeOnce(QueryRouter, { ...MINIMAX_ROUTE, apiKey: 'test-minimax-inline-key' });

    expect(embeddingProviders).toEqual([]);
  });

  it("gives embeddings the router's apiKey when they use the classifier's provider", async () => {
    const { QueryRouter } = await loadRouter();

    await routeOnce(QueryRouter, { classifierProvider: 'openai', generationProvider: 'openai', apiKey: 'test-openai-inline-key' });

    expect(embeddingProviders).toEqual([{ providerId: 'openai', apiKey: 'test-openai-inline-key' }]);
  });

  it("gives an embedding provider other than OpenAI no URL from the router, never OpenRouter's", async () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-gemini-key');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    const { QueryRouter } = await loadRouter();

    await routeOnce(QueryRouter, { embeddingProvider: 'gemini', embeddingModel: 'gemini-embedding-2' });

    expect(embeddingProviders).toEqual([{ providerId: 'gemini', apiKey: 'test-gemini-key' }]);
    expect(embeddingBaseUrls).toEqual([undefined]);
  });

  it.each([
    ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
    ['OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL'],
  ])('sends the %s of an OpenAI route, and of OpenAI embeddings, to the gateway %s names', async (keyVar, urlVar) => {
    vi.stubEnv(keyVar, 'test-gateway-key');
    vi.stubEnv(urlVar, ' https://gateway.example/v1\n');
    const { QueryRouter, mockGenerateText } = await loadRouter();

    await routeOnce(QueryRouter, { ...OPENAI_ROUTE, embeddingProvider: 'openai' });

    const calls = callsOf(mockGenerateText);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toMatchObject({ provider: 'openai', apiKey: 'test-gateway-key', baseUrl: 'https://gateway.example/v1' });
    }
    expect(embeddingProviders).toEqual([{ providerId: 'openai', apiKey: 'test-gateway-key' }]);
    expect(embeddingBaseUrls).toEqual(['https://gateway.example/v1']);
  });

  it("keeps the OpenRouter key off the gateway OpenAI's variable names", async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    vi.stubEnv('OPENAI_BASE_URL', 'https://openai-gateway.example/v1');
    const { QueryRouter, mockGenerateText } = await loadRouter();

    await routeOnce(QueryRouter, { ...OPENAI_ROUTE, embeddingProvider: 'openai' });

    for (const call of callsOf(mockGenerateText)) expect(call.baseUrl).toBe('https://openrouter.ai/api/v1');
    expect(embeddingBaseUrls).toEqual(['https://openrouter.ai/api/v1']);
  });

  it.each([
    ['embeddings', { embeddingProvider: 'openai', embeddingApiKey: 'test-inline-key' }],
    ['the router, which embeddings share', { ...OPENAI_ROUTE, embeddingProvider: 'openai', apiKey: 'test-inline-key' }],
  ])('sends a key given for %s where a call with that key goes', async (_for, overrides) => {
    vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.example/v1');
    const { QueryRouter } = await loadRouter();

    await routeOnce(QueryRouter, overrides);

    expect(embeddingProviders).toEqual([{ providerId: 'openai', apiKey: 'test-inline-key' }]);
    expect(embeddingBaseUrls).toEqual(['https://gateway.example/v1']);
  });

  it.each([
    ['its URL alone', { provider: 'openai', baseUrl: 'https://gateway.example/v1' }, 'test-openai-key'],
    ['its own key with it', { provider: 'openai', apiKey: 'test-default-key', baseUrl: 'https://gateway.example/v1' }, 'test-default-key'],
  ])("sends embeddings and calls to the gateway of a global default that names OpenAI, by %s", async (_what, def, apiKey) => {
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
    const { QueryRouter, mockGenerateText } = await loadRouter();
    const { setDefaultProvider } = await import('../../../../api/runtime/global-default.js');
    setDefaultProvider(def);

    await routeOnce(QueryRouter, { ...OPENAI_ROUTE, embeddingProvider: 'openai' });

    for (const call of callsOf(mockGenerateText)) expect(call).toMatchObject({ apiKey, baseUrl: 'https://gateway.example/v1' });
    expect(embeddingProviders).toEqual([{ providerId: 'openai', apiKey }]);
    expect(embeddingBaseUrls).toEqual(['https://gateway.example/v1']);
  });

  it('takes nothing for embeddings from a global default that names another provider, or none', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
    const { QueryRouter } = await loadRouter();
    const { setDefaultProvider } = await import('../../../../api/runtime/global-default.js');
    for (const def of [{ provider: 'anthropic', apiKey: 'k', baseUrl: 'https://gateway.example' }, { apiKey: 'k', baseUrl: 'https://gateway.example' }]) {
      embeddingProviders.length = 0;
      embeddingBaseUrls.length = 0;
      setDefaultProvider(def);

      await new QueryRouter({ knowledgeCorpus: ['/fake/docs'], embeddingProvider: 'openai', graphEnabled: false, deepResearchEnabled: false }).init();

      expect(embeddingProviders).toEqual([{ providerId: 'openai', apiKey: 'test-openai-key' }]);
      expect(embeddingBaseUrls).toEqual([undefined]);
    }
  });

  it('embeds on the Ollama OLLAMA_BASE_URL names, with no key', async () => {
    vi.stubEnv('OLLAMA_BASE_URL', 'http://ollama.internal:11434');
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
    const { QueryRouter } = await loadRouter();

    await routeOnce(QueryRouter, { ...OPENAI_ROUTE, embeddingProvider: 'ollama', embeddingModel: 'nomic-embed-text' });

    expect(embeddingProviders).toEqual([{ providerId: 'ollama', apiKey: undefined }]);
    expect(embeddingBaseUrls).toEqual(['http://ollama.internal:11434']);
  });

  it("keeps OpenRouter's URL for an OpenAI embedding provider on the OpenRouter key", async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    const { QueryRouter } = await loadRouter();

    await routeOnce(QueryRouter, { embeddingProvider: 'openai' });

    expect(embeddingProviders).toEqual([{ providerId: 'openai', apiKey: 'test-openrouter-key' }]);
    expect(embeddingBaseUrls).toEqual(['https://openrouter.ai/api/v1']);
  });

  it.each(['', ' \t\n '])(
    'keeps the OpenRouter fallback of an OpenAI route, and its URL for OpenAI embeddings, for a router baseUrl of %j, as with none',
    async (baseUrl) => {
      vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
      const { QueryRouter, mockGenerateText } = await loadRouter();

      await routeOnce(QueryRouter, {
        classifierProvider: 'openai',
        classifierModel: 'gpt-4o-mini',
        generationProvider: 'openai',
        generationModel: 'gpt-4o-mini',
        generationModelDeep: 'gpt-4o',
        embeddingProvider: 'openai',
        baseUrl,
      });

      const calls = callsOf(mockGenerateText);
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        // generateText reads a blank URL as unset, so a blank one here would send the OpenRouter key to OpenAI.
        expect(call).toMatchObject({ provider: 'openai', apiKey: 'test-openrouter-key', baseUrl: 'https://openrouter.ai/api/v1' });
      }
      expect(embeddingProviders).toEqual([{ providerId: 'openai', apiKey: 'test-openrouter-key' }]);
      expect(embeddingBaseUrls).toEqual(['https://openrouter.ai/api/v1']);
    },
  );

  it.each(['', ' \t\n '])(
    "keeps OpenRouter's URL for an OpenAI embedding provider on the OpenRouter key for an embeddingBaseUrl of %j, as with none",
    async (embeddingBaseUrl) => {
      vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
      const { QueryRouter } = await loadRouter();

      await routeOnce(QueryRouter, { embeddingProvider: 'openai', embeddingBaseUrl });

      expect(embeddingProviders).toEqual([{ providerId: 'openai', apiKey: 'test-openrouter-key' }]);
      expect(embeddingBaseUrls).toEqual(['https://openrouter.ai/api/v1']);
    },
  );
});
