import axios, { type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentOSConfig, gmiModelDefaultsFor } from '../AgentOSConfig.js';
import { AIModelProviderManager } from '../../llm/providers/AIModelProviderManager.js';
import { PROVIDER_ROWS, type ProviderRow } from '../../llm/providers/provider-rows.js';
import { resolveModelOption, resolveProvider } from '../../../api/model.js';

describe('createAgentOSConfig provider defaults', () => {
  let originalAdapter: typeof axios.defaults.adapter;
  let requests: InternalAxiosRequestConfig[];
  let manager: AIModelProviderManager;

  beforeEach(() => {
    vi.stubEnv('DATABASE_URL', 'file:./provider-config-test.sqlite');
    vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    vi.stubEnv('REQUESTY_API_KEY', '');
    for (const { urlVar } of Object.values(PROVIDER_ROWS as Record<string, ProviderRow>)) if (urlVar) vi.stubEnv(urlVar, '');
    vi.stubEnv('OLLAMA_BASE_URL', 'http://localhost:11434');
    vi.stubEnv('ENABLE_UTILITY_AI', 'false');
    originalAdapter = axios.defaults.adapter;
    requests = [];
    manager = new AIModelProviderManager();
    // Exercise provider initialization without contacting a model service.
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      if (input !== 'https://api.openai.com/v1/models') {
        throw new Error(`Unexpected fetch request: ${String(input)}`);
      }
      return Response.json({ data: [] });
    }));
    const adapter: AxiosAdapter = async (config) => {
      requests.push(config);
      return { data: { data: [], models: [] }, status: 200, statusText: 'OK', headers: {}, config };
    };
    axios.defaults.adapter = adapter;
  });

  afterEach(async () => {
    await manager.shutdown();
    axios.defaults.adapter = originalAdapter;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('uses the OpenAI text default when no provider is enabled', () => {
    expect(gmiModelDefaultsFor([])).toEqual({ defaultLlmProviderId: 'openai', defaultLlmModelId: 'gpt-6.3-astra' });
  });

  it.each([
    ['openai', 'gpt-6.3-astra'],
    ['openrouter', 'openai/gpt-6-luna'],
    ['ollama', 'llama3.2'],
  ] as const)('passes the configured default model to %s', async (providerId, modelId) => {
    const config = await createAgentOSConfig();
    await manager.initialize(config.modelProviderManagerConfig);
    const provider = manager.getProvider(providerId);
    if (!provider) throw new Error(`Missing provider: ${providerId}`);
    expect(provider.defaultModelId).toBe(modelId);
  });

  it.each(['openai', 'openrouter', 'requesty', 'minimax', 'ollama'])(
    'gives %s the default model a model-less API call to it resolves to',
    async (providerId) => {
      vi.stubEnv('REQUESTY_API_KEY', 'test-requesty-key');
      vi.stubEnv('MINIMAX_API_KEY', 'test-minimax-key');
      const config = await createAgentOSConfig();
      const entry = config.modelProviderManagerConfig.providers.find((p) => p.providerId === providerId);
      if (!entry) throw new Error(`Missing provider entry: ${providerId}`);
      expect((entry.config as { defaultModelId?: string }).defaultModelId).toBe(resolveModelOption({ provider: providerId }, 'text').modelId);
    },
  );

  it.each([
    ['OpenAI', { OPENAI_API_KEY: 'test-openai-key' }, 'openai', 'gpt-6.3-astra'],
    ['OpenRouter', { OPENAI_API_KEY: '' }, 'openrouter', 'openai/gpt-6-luna'],
    ['Requesty', { OPENAI_API_KEY: '', OPENROUTER_API_KEY: '', REQUESTY_API_KEY: 'test-requesty-key' }, 'requesty', 'openai/gpt-6.2-sol'],
    ['Ollama', { OPENAI_API_KEY: '', OPENROUTER_API_KEY: '', MINIMAX_API_KEY: '' }, 'ollama', 'llama3.2'],
  ] as const)(
    "makes the default entry's provider and default model the GMI default when %s is the default provider",
    async (_name, env, providerId, modelId) => {
      vi.stubEnv('MINIMAX_API_KEY', '');
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const config = await createAgentOSConfig();
      const defaultEntry = config.modelProviderManagerConfig.providers.find((p) => p.isDefault);
      expect(defaultEntry?.providerId).toBe(providerId);
      expect(config.gmiManagerConfig.defaultGMIBaseConfigDefaults).toEqual({
        defaultLlmProviderId: providerId,
        defaultLlmModelId: modelId,
      });
    },
  );

  it('makes MiniMax the manager default and the GMI default when its key is the only cloud key', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('MINIMAX_API_KEY', 'test-minimax-key');
    const config = await createAgentOSConfig();
    expect(config.gmiManagerConfig.defaultGMIBaseConfigDefaults).toEqual({
      defaultLlmProviderId: 'minimax',
      defaultLlmModelId: 'MiniMax-M3.1-Flash',
    });
    await manager.initialize(config.modelProviderManagerConfig);
    const provider = manager.getDefaultProvider();
    expect(provider?.providerId).toBe('minimax');
    expect(provider?.defaultModelId).toBe('MiniMax-M3.1-Flash');
  });

  it('uses the longer local-model timeout for Ollama requests', async () => {
    const config = await createAgentOSConfig();
    await manager.initialize(config.modelProviderManagerConfig);
    const provider = manager.getProvider('ollama');
    if (!provider) throw new Error('Missing Ollama provider');
    await provider.listAvailableModels();
    expect(requests.find((request) => request.url === '/tags')?.timeout).toBe(120000);
  });

  it('sends the OpenAI key to the gateway OPENAI_BASE_URL names, and nothing to api.openai.com', async () => {
    vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.example/v1');
    const asked: string[] = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      asked.push(String(input));
      return Response.json({ data: [] });
    }));

    const config = await createAgentOSConfig();
    await manager.initialize(config.modelProviderManagerConfig);

    expect(manager.getProvider('openai')?.isInitialized).toBe(true);
    expect([...new Set(asked)]).toEqual(['https://gateway.example/v1/models']);
  });

  it.each([
    ['openrouter', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', '', 'https://openrouter.ai/api/v1'],
    ['openrouter', 'OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL', 'https://gateway.example/or', 'https://gateway.example/or'],
    ['requesty', 'REQUESTY_API_KEY', 'REQUESTY_BASE_URL', '', 'https://router.requesty.ai/v1'],
    ['requesty', 'REQUESTY_API_KEY', 'REQUESTY_BASE_URL', 'https://gateway.example/rq', 'https://gateway.example/rq'],
  ])('sends the %s key (%s) with %s=%j to %s', async (providerId, keyVar, urlVar, url, sentTo) => {
    for (const name of ['OPENAI_API_KEY', 'OPENROUTER_API_KEY']) vi.stubEnv(name, '');
    vi.stubEnv(keyVar, 'test-key');
    vi.stubEnv(urlVar, url);
    if (providerId === 'requesty') {
      vi.mocked(fetch).mockImplementation(async () => Response.json({ data: [] }));
    }

    const config = await createAgentOSConfig();
    await manager.initialize(config.modelProviderManagerConfig);

    expect(manager.getProvider(providerId)?.isInitialized).toBe(true);
    if (providerId === 'requesty') {
      expect(fetch).toHaveBeenCalledWith(`${sentTo}/models`, expect.objectContaining({
        method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer test-key' }),
      }));
      expect(vi.mocked(fetch).mock.calls.every(([input]) => input === `${sentTo}/models`)).toBe(true);
      return;
    }
    // Ollama, which the factory always configures, is asked on localhost beside it.
    const asked = requests.map((request) => axios.getUri(request)).filter((url) => !url.startsWith('http://localhost:11434'));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((url) => !url.startsWith(`${sentTo}/`))).toEqual([]);
  });
});

describe('the providers createAgentOSConfig takes from the environment, beside a generateText() call', () => {
  /** Every provider that serves text for a key: the ones a call can pick from the environment. */
  const keyed = Object.entries(PROVIDER_ROWS as Record<string, ProviderRow>).flatMap(([id, row]) =>
    row.keyVar && row.models?.text ? [[id, row.keyVar, row.urlVar] as const] : [],
  );

  beforeEach(() => {
    vi.stubEnv('ENABLE_UTILITY_AI', 'false');
    for (const { keyVar, urlVar } of Object.values(PROVIDER_ROWS as Record<string, ProviderRow>)) {
      for (const name of [keyVar, urlVar]) if (name) vi.stubEnv(name, '');
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const entriesFromEnvironment = async () =>
    (await createAgentOSConfig()).modelProviderManagerConfig.providers.map((entry) => ({
      providerId: entry.providerId,
      config: entry.config as { apiKey?: string; baseURL?: string },
    }));

  // A provider with a row and no entry here is one generateText() reaches from its key and AgentOS.create() ignores.
  it.each(keyed)('gives %s the key and the address the call takes', async (providerId, keyVar, urlVar) => {
    vi.stubEnv(keyVar, `key-of-${providerId}`);
    if (urlVar) vi.stubEnv(urlVar, `  https://gateway.example/${providerId}\n`);

    const call = resolveProvider(providerId, 'a-model');
    const entry = (await entriesFromEnvironment()).find((candidate) => candidate.providerId === providerId);

    expect(entry?.config.apiKey).toBe(`key-of-${providerId}`);
    expect(entry?.config.apiKey).toBe(call.apiKey);
    expect(entry?.config.baseURL).toBe(urlVar ? `https://gateway.example/${providerId}` : undefined);
    expect(entry?.config.baseURL).toBe(call.baseUrl);
  });

  it.each(['', ' \t\n'])('leaves the address to each provider for base-URL variables of %j, as with none', async (blank) => {
    for (const [, keyVar, urlVar] of keyed) {
      vi.stubEnv(keyVar, 'k');
      if (urlVar) vi.stubEnv(urlVar, blank);
    }
    vi.stubEnv('OLLAMA_BASE_URL', blank);

    const entries = await entriesFromEnvironment();

    expect(entries.map((entry) => entry.providerId).sort()).toEqual([...keyed.map(([id]) => id), 'ollama'].sort());
    // Absent, not undefined: OpenAIProvider spreads its config over its own endpoint.
    expect(entries.filter((entry) => 'baseURL' in entry.config)).toEqual([
      { providerId: 'ollama', config: expect.objectContaining({ baseURL: 'http://localhost:11434' }) },
    ]);
  });
});
