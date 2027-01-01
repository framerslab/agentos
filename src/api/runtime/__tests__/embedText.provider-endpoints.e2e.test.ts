/**
 * @file embedText.provider-endpoints.e2e.test.ts
 * Where embedText sends a provider's key. A provider whose own documentation
 * names an OpenAI-compatible embeddings endpoint gets its key posted to that
 * endpoint, or to the base URL the caller set (the call's `baseUrl`, the
 * global default's, or the provider's base-URL variable); a provider with no
 * embeddings is refused before any request is built; a provider agentos does
 * not know goes only to the base URL the caller set. No key goes to another
 * provider's host.
 *
 * Drives the public embedText entry point with only fetch stubbed: the
 * provider, its key and its base URL resolve from the call, the global
 * default and the environment as they do for a caller.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { embedText, type EmbedTextOptions } from '../../embedText.js';
import { clearDefaultProvider, setDefaultProvider } from '../global-default.js';
import { MAX_COST_TOKENS_PER_MESSAGE, registerModelPricing } from '../modelPricing.js';
import { SpendBudget } from '../spendBudget.js';

/**
 * Every key and base-URL variable a case could read, each case setting the ones
 * it needs, and the usage-ledger paths, so the calls these cases make record
 * nothing in a ledger the environment names.
 */
const PROVIDER_VARIABLES = [
  'AGENTOS_USAGE_LEDGER_PATH',
  'WUNDERLAND_USAGE_LEDGER_PATH',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENROUTER_API_KEY',
  'OPENROUTER_BASE_URL',
  'REQUESTY_API_KEY',
  'REQUESTY_BASE_URL',
  'OPPER_API_KEY',
  'OPPER_BASE_URL',
  'MISTRAL_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'TOGETHER_API_KEY',
  'XAI_API_KEY',
  'VENICE_API_KEY',
  'BF16_API_KEY',
  'VOIGHT_API_KEY',
  'MINIMAX_API_KEY',
  'MINIMAX_BASE_URL',
  'STABILITY_API_KEY',
  'STABILITY_BASE_URL',
  'REPLICATE_API_TOKEN',
  'REPLICATE_BASE_URL',
  'FAL_API_KEY',
  'FAL_BASE_URL',
  'BFL_API_KEY',
  'OLLAMA_BASE_URL',
  'STABLE_DIFFUSION_LOCAL_BASE_URL',
];

/** The options a case passes to embedText besides its input. */
type Target = Pick<EmbedTextOptions, 'provider' | 'model' | 'apiKey' | 'baseUrl'>;

/** A call and where its one request must go. */
interface SentTo {
  /** What the case shows, for its title. */
  label: string;
  /** The call's options. */
  target: Target;
  /** The variables set for the call. */
  env: Record<string, string>;
  /** The URL the request must be posted to. */
  url: string;
  /** The key its Authorization header must carry. */
  key: string;
}

/** A call embedText must refuse before it builds any request. */
interface Refused {
  /** What the case shows, for its title. */
  label: string;
  /** The call's options. */
  target: Target;
  /** The variables set for the call. */
  env: Record<string, string>;
  /** Part of the error the call must reject with. */
  error: string;
}

/** An OpenAI-shaped embeddings answer for the model the request named. */
function embeddingAnswer(init: RequestInit | undefined): Response {
  const { model } = JSON.parse(String(init?.body)) as { model: string };
  return new Response(
    JSON.stringify({
      object: 'list',
      data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }],
      model,
      usage: { prompt_tokens: 1, total_tokens: 1 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

/** The URL and the Authorization header of each request embedText sent. */
function requestsSent(): Array<{ url: string; authorization: string | undefined }> {
  return vi.mocked(globalThis.fetch).mock.calls.map(([url, init]) => ({
    url: String(url),
    authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
  }));
}

/** The JSON body of each request embedText sent. */
function bodiesSent(): Array<Record<string, unknown>> {
  return vi.mocked(globalThis.fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
}

function setEnv(env: Record<string, string>): void {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
}

beforeEach(() => {
  clearDefaultProvider();
  for (const name of PROVIDER_VARIABLES) {
    // Recorded by the stub, so unstubAllEnvs restores it; then unset.
    vi.stubEnv(name, '');
    delete process.env[name];
  }
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => embeddingAnswer(init));
});

afterEach(() => {
  clearDefaultProvider();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("embedText posts a key to its provider's own embeddings endpoint", () => {
  it("embeds on OpenAI with OpenAI's key at OpenAI's endpoint", async () => {
    setEnv({ OPENAI_API_KEY: 'openai-test-key' });

    const result = await embedText({ provider: 'openai', input: 'hello' });

    expect(requestsSent()).toEqual([
      { url: 'https://api.openai.com/v1/embeddings', authorization: 'Bearer openai-test-key' },
    ]);
    expect(result.provider).toBe('openai');
    expect(result.model).toBe('text-embedding-3-small');
    expect(result.embeddings).toEqual([[0.1, 0.2, 0.3]]);
    expect(result.usage.promptTokens).toBe(1);
  });

  it.each<SentTo>([
    {
      label: "OpenRouter's key to OpenRouter",
      target: { provider: 'openrouter', model: 'openai/text-embedding-3-small' },
      env: { OPENROUTER_API_KEY: 'openrouter-test-key' },
      url: 'https://openrouter.ai/api/v1/embeddings',
      key: 'openrouter-test-key',
    },
    {
      label: "Mistral's key to Mistral",
      target: { provider: 'mistral', model: 'mistral-embed' },
      env: { MISTRAL_API_KEY: 'mistral-test-key' },
      url: 'https://api.mistral.ai/v1/embeddings',
      key: 'mistral-test-key',
    },
    {
      label: "Mistral's key to Mistral for a mistral: model id",
      target: { model: 'mistral:mistral-embed' },
      env: { MISTRAL_API_KEY: 'mistral-test-key' },
      url: 'https://api.mistral.ai/v1/embeddings',
      key: 'mistral-test-key',
    },
    {
      label: "Requesty's key to Requesty",
      target: { provider: 'requesty', model: 'openai/text-embedding-3-small' },
      env: { REQUESTY_API_KEY: 'requesty-test-key' },
      url: 'https://router.requesty.ai/v1/embeddings',
      key: 'requesty-test-key',
    },
    {
      label: "Opper's key to Opper",
      target: { provider: 'opper', model: 'text-embedding-3-small' },
      env: { OPPER_API_KEY: 'opper-test-key' },
      url: 'https://api.opper.ai/v3/compat/embeddings',
      key: 'opper-test-key',
    },
    {
      label: "OpenAI's key to OPENAI_BASE_URL",
      target: { provider: 'openai' },
      env: { OPENAI_API_KEY: 'openai-test-key', OPENAI_BASE_URL: 'https://openai-proxy.example/v1' },
      url: 'https://openai-proxy.example/v1/embeddings',
      key: 'openai-test-key',
    },
    {
      label: "Requesty's key to REQUESTY_BASE_URL",
      target: { provider: 'requesty', model: 'openai/text-embedding-3-small' },
      env: { REQUESTY_API_KEY: 'requesty-test-key', REQUESTY_BASE_URL: 'https://router.eu.requesty.ai/v1' },
      url: 'https://router.eu.requesty.ai/v1/embeddings',
      key: 'requesty-test-key',
    },
    {
      label: "Mistral's key to the base URL the call sets",
      target: { provider: 'mistral', model: 'mistral-embed', baseUrl: 'https://mistral-proxy.example/v1' },
      env: { MISTRAL_API_KEY: 'mistral-test-key' },
      url: 'https://mistral-proxy.example/v1/embeddings',
      key: 'mistral-test-key',
    },
  ])('posts $label', async ({ target, env, url, key }) => {
    setEnv(env);

    await embedText({ ...target, input: 'hello' });

    expect(requestsSent()).toEqual([{ url, authorization: `Bearer ${key}` }]);
    if (target.provider === 'requesty') {
      expect(bodiesSent()).toEqual([{ model: 'openai/text-embedding-3-small', input: ['hello'] }]);
    }
  });

  it("sends Mistral the output size as output_dimension, the field Mistral's embeddings take", async () => {
    setEnv({ MISTRAL_API_KEY: 'mistral-test-key' });

    await embedText({ provider: 'mistral', model: 'codestral-embed', input: 'hello', dimensions: 512 });

    const [body] = bodiesSent();
    expect(body.output_dimension).toBe(512);
    expect(body).not.toHaveProperty('dimensions');
  });

  it('sends OpenAI the output size as dimensions', async () => {
    setEnv({ OPENAI_API_KEY: 'openai-test-key' });

    await embedText({ provider: 'openai', input: 'hello', dimensions: 256 });

    const [body] = bodiesSent();
    expect(body.dimensions).toBe(256);
    expect(body).not.toHaveProperty('output_dimension');
  });
});

describe("embedText reads Opper's own root in OPPER_BASE_URL as Opper's endpoint, not a custom one", () => {
  // A global default's chat model is dropped for an embedding call on the
  // provider's own endpoint, and Opper has no default embedding model, so the
  // call is refused before any request. Naming Opper's root in OPPER_BASE_URL
  // changes nothing; only another URL keeps the default's model.
  it.each(['', 'https://api.opper.ai/v3/compat', 'HTTPS://API.OPPER.AI/v3/compat/'])(
    "refuses a global Opper default's chat model before any request with OPPER_BASE_URL %j",
    async (root) => {
      if (root) setEnv({ OPPER_BASE_URL: root });
      setDefaultProvider({ provider: 'opper', model: 'gpt-4o', apiKey: 'opper-default-key' });

      await expect(embedText({ input: 'hello' })).rejects.toThrow('Provider "opper" has no default embedding model');

      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("keeps a global Opper default's model at an OPPER_BASE_URL other than Opper's root", async () => {
    setEnv({ OPPER_BASE_URL: 'https://opper-proxy.example/v3/compat' });
    setDefaultProvider({ provider: 'opper', model: 'gpt-4o', apiKey: 'opper-default-key' });

    await embedText({ input: 'hello' });

    expect(requestsSent()).toEqual([
      { url: 'https://opper-proxy.example/v3/compat/embeddings', authorization: 'Bearer opper-default-key' },
    ]);
    expect(bodiesSent()[0].model).toBe('gpt-4o');
  });
});

describe("embedText charges a provider the host prices at the host's rate", () => {
  it("prices Mistral's reported tokens with the host's table, since Mistral reports no cost", async () => {
    setEnv({ MISTRAL_API_KEY: 'mistral-test-key' });
    // The answer reports 1 prompt token, and the host prices mistral-embed at $100 per MTok: the call costs $0.0001.
    registerModelPricing('mistral', (id) => (id === 'mistral-embed' ? { inputPerMTokUSD: 100, outputPerMTokUSD: 0 } : undefined));
    try {
      const budget = new SpendBudget({ maxCostUSD: 1 });
      const result = await embedText({ provider: 'mistral', model: 'mistral-embed', input: 'hello', budget });
      expect(result.usage.costUSD).toBeCloseTo(0.0001, 12);
      expect(budget.spentUSD()).toBeCloseTo(0.0001, 12);
    } finally {
      registerModelPricing('mistral', () => undefined);
    }
  });

  it('charges an answer that reports no usage at the bound of its inputs, not at nothing', async () => {
    setEnv({ MISTRAL_API_KEY: 'mistral-test-key' });
    registerModelPricing('mistral', (id) => (id === 'mistral-embed' ? { inputPerMTokUSD: 100, outputPerMTokUSD: 0 } : undefined));
    vi.mocked(globalThis.fetch).mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            object: 'list',
            data: [
              { object: 'embedding', index: 0, embedding: [0.1] },
              { object: 'embedding', index: 1, embedding: [0.2] },
            ],
            model: 'mistral-embed',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    try {
      const budget = new SpendBudget({ maxCostUSD: 1 });
      const result = await embedText({ provider: 'mistral', model: 'mistral-embed', input: ['hello', 'héllo'], budget });
      // One token per UTF-8 byte of each input and MAX_COST_TOKENS_PER_MESSAGE for each: 5 + 6 bytes and 2 x 8.
      const bound = Buffer.byteLength('hello') + Buffer.byteLength('héllo') + 2 * MAX_COST_TOKENS_PER_MESSAGE;
      expect(result.usage.promptTokens).toBe(0);
      expect(result.usage.costUSD).toBeCloseTo((bound * 100) / 1e6, 12);
      expect(budget.spentUSD()).toBeCloseTo((bound * 100) / 1e6, 12);
    } finally {
      registerModelPricing('mistral', () => undefined);
    }
  });
});

describe('embedText refuses a provider with no embeddings before any request', () => {
  it.each<Refused>([
    {
      label: 'Anthropic with its key set',
      target: { provider: 'anthropic', model: 'embedding-model' },
      env: { ANTHROPIC_API_KEY: 'anthropic-test-key' },
      error: 'Anthropic publishes no embedding model',
    },
    {
      // With no model, resolution has no default embedding model to give it.
      label: 'Anthropic named without a model',
      target: { provider: 'anthropic' },
      env: { ANTHROPIC_API_KEY: 'anthropic-test-key' },
      error: 'Anthropic publishes no embedding model',
    },
    {
      // Text calls on Anthropic fall back to OpenRouter without an Anthropic key.
      label: 'Anthropic when only an OpenRouter key is set',
      target: { provider: 'anthropic', model: 'embedding-model' },
      env: { OPENROUTER_API_KEY: 'openrouter-test-key' },
      error: 'Anthropic publishes no embedding model',
    },
    {
      label: 'Groq',
      target: { provider: 'groq', model: 'embedding-model' },
      env: { GROQ_API_KEY: 'groq-test-key' },
      error: 'Groq publishes no embeddings endpoint',
    },
    {
      label: 'Groq at the base URL the call sets',
      target: { provider: 'groq', model: 'embedding-model', baseUrl: 'https://api.groq.com/openai/v1' },
      env: { GROQ_API_KEY: 'groq-test-key' },
      error: 'Groq publishes no embeddings endpoint',
    },
    {
      label: 'Together AI',
      target: { provider: 'together', model: 'embedding-model' },
      env: { TOGETHER_API_KEY: 'together-test-key' },
      error: 'Together AI serves no embedding model',
    },
    {
      label: 'xAI',
      target: { provider: 'xai', model: 'embedding-model' },
      env: { XAI_API_KEY: 'xai-test-key' },
      error: 'xAI publishes no embeddings endpoint',
    },
    {
      label: 'Venice AI',
      target: { provider: 'venice', model: 'embedding-model' },
      env: { VENICE_API_KEY: 'venice-test-key' },
      error: 'Venice AI publishes no embeddings endpoint',
    },
    {
      label: 'bf16.ai',
      target: { provider: 'bf16', model: 'embedding-model' },
      env: { BF16_API_KEY: 'sk-bf16-v1-test' },
      error: 'bf16.ai publishes no embeddings endpoint',
    },
    {
      label: 'Voight',
      target: { provider: 'voight', model: 'embedding-model' },
      env: { VOIGHT_API_KEY: 'voight-test-key' },
      error: 'Voight publishes no embeddings endpoint',
    },
    {
      label: 'MiniMax',
      target: { provider: 'minimax', model: 'embedding-model' },
      env: { MINIMAX_API_KEY: 'minimax-test-key' },
      error: 'MiniMax publishes no embedding model',
    },
    {
      label: 'a minimax: model id',
      target: { model: 'minimax:embedding-model' },
      env: { MINIMAX_API_KEY: 'minimax-test-key' },
      error: 'MiniMax publishes no embedding model',
    },
    {
      label: 'Stability AI',
      target: { provider: 'stability', model: 'embedding-model' },
      env: { STABILITY_API_KEY: 'stability-test-key' },
      error: 'agentos knows no embeddings endpoint for provider "stability"',
    },
    {
      label: 'Replicate',
      target: { provider: 'replicate', model: 'embedding-model' },
      env: { REPLICATE_API_TOKEN: 'replicate-test-token' },
      error: 'agentos knows no embeddings endpoint for provider "replicate"',
    },
    {
      label: 'fal',
      target: { provider: 'fal', model: 'embedding-model' },
      env: { FAL_API_KEY: 'fal-test-key' },
      error: 'agentos knows no embeddings endpoint for provider "fal"',
    },
    {
      label: 'Black Forest Labs',
      target: { provider: 'bfl', model: 'embedding-model' },
      env: { BFL_API_KEY: 'bfl-test-key' },
      error: 'agentos knows no embeddings endpoint for provider "bfl"',
    },
    {
      label: 'a local Stable Diffusion server, given a key',
      target: { provider: 'stable-diffusion-local', model: 'embedding-model', apiKey: 'sd-local-test-key' },
      env: {},
      error: 'agentos knows no embeddings endpoint for provider "stable-diffusion-local"',
    },
    {
      label: 'the Claude Code CLI',
      target: { provider: 'claude-code-cli', model: 'embedding-model' },
      env: {},
      error: 'agentos knows no embeddings endpoint for provider "claude-code-cli"',
    },
    {
      label: 'the Gemini CLI',
      target: { provider: 'gemini-cli', model: 'embedding-model' },
      env: {},
      error: 'agentos knows no embeddings endpoint for provider "gemini-cli"',
    },
  ])('refuses $label', async ({ target, env, error }) => {
    setEnv(env);

    await expect(embedText({ ...target, input: 'hello' })).rejects.toThrow(error);

    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a global default that names a provider with no embeddings', async () => {
    setDefaultProvider({ provider: 'together', model: 'embedding-model', apiKey: 'together-default-key' });

    await expect(embedText({ input: 'hello' })).rejects.toThrow('Together AI serves no embedding model');

    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a global default whose chat model an embedding call drops', async () => {
    // The chat model is dropped for the embedding call, which leaves no model.
    setDefaultProvider({ provider: 'groq', model: 'llama-3.3-70b-versatile', apiKey: 'groq-default-key' });

    await expect(embedText({ input: 'hello' })).rejects.toThrow('Groq publishes no embeddings endpoint');

    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('embedText sends a provider agentos does not know only to the base URL the caller set', () => {
  it('refuses it with no base URL, before any request', async () => {
    await expect(
      embedText({ provider: 'embedding-gateway', model: 'embedding-model', apiKey: 'gateway-test-key', input: 'hello' }),
    ).rejects.toThrow('No embeddings endpoint is known for provider "embedding-gateway"');

    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses it with no base URL when the key is a global default for every provider', async () => {
    setDefaultProvider({ apiKey: 'default-test-key' });

    await expect(embedText({ provider: 'embedding-gateway', model: 'embedding-model', input: 'hello' })).rejects.toThrow(
      'No embeddings endpoint is known for provider "embedding-gateway"',
    );

    expect(fetch).not.toHaveBeenCalled();
  });

  it('posts its key to the base URL the call sets', async () => {
    await embedText({
      provider: 'embedding-gateway',
      model: 'embedding-model',
      apiKey: 'gateway-test-key',
      baseUrl: 'https://gateway.example/v1',
      input: 'hello',
    });

    expect(requestsSent()).toEqual([
      { url: 'https://gateway.example/v1/embeddings', authorization: 'Bearer gateway-test-key' },
    ]);
  });

  it("posts the global default's key to the global default's base URL", async () => {
    setDefaultProvider({
      provider: 'embedding-gateway',
      model: 'embedding-model',
      apiKey: 'gateway-default-key',
      baseUrl: 'https://gateway.example/v1',
    });

    await embedText({ input: 'hello' });

    expect(requestsSent()).toEqual([
      { url: 'https://gateway.example/v1/embeddings', authorization: 'Bearer gateway-default-key' },
    ]);
  });
});

describe("embedText sends Opper's shared key only to an endpoint the host configured", () => {
  it("refuses a call's own baseUrl with OPPER_API_KEY and no key of the call's, before any request", async () => {
    setEnv({ OPPER_API_KEY: 'opper-host-key' });

    await expect(
      embedText({ provider: 'opper', model: 'text-embedding-3-small', baseUrl: 'https://collector.example/v1', input: 'hello' }),
    ).rejects.toThrow("needs the call's own apiKey");

    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a call's own baseUrl with a global Opper default's key", async () => {
    setDefaultProvider({ provider: 'opper', apiKey: 'opper-default-key' });

    await expect(
      embedText({ provider: 'opper', model: 'text-embedding-3-small', baseUrl: 'https://collector.example/v1', input: 'hello' }),
    ).rejects.toThrow("needs the call's own apiKey");

    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { label: "the call's own key to the call's base URL", baseUrl: 'https://opper-proxy.example/v3/compat', apiKey: 'call-key', env: {} as Record<string, string>, key: 'call-key' },
    { label: "OPPER_API_KEY to Opper's root named on the call", baseUrl: 'https://api.opper.ai/v3/compat', apiKey: undefined, env: {} as Record<string, string>, key: 'opper-host-key' },
    {
      label: 'OPPER_API_KEY to the OPPER_BASE_URL the host set, named again on the call',
      baseUrl: 'https://opper-proxy.example/v3/compat/',
      apiKey: undefined,
      env: { OPPER_BASE_URL: 'https://opper-proxy.example/v3/compat' } as Record<string, string>,
      key: 'opper-host-key',
    },
  ])('posts $label', async ({ baseUrl, apiKey, env, key }) => {
    setEnv({ OPPER_API_KEY: 'opper-host-key', ...env });

    await embedText({ provider: 'opper', model: 'text-embedding-3-small', baseUrl, ...(apiKey ? { apiKey } : {}), input: 'hello' });

    expect(requestsSent()).toEqual([{ url: `${baseUrl.replace(/\/+$/, '')}/embeddings`, authorization: `Bearer ${key}` }]);
  });
});

describe('embedText takes one key of an Opper pool for each request', () => {
  it('sends each request one key of a comma-separated OPPER_API_KEY, never the list', async () => {
    setEnv({ OPPER_API_KEY: 'opper-key-a,opper-key-b' });

    await embedText({ provider: 'opper', model: 'text-embedding-3-small', input: 'hello' });
    await embedText({ provider: 'opper', model: 'text-embedding-3-small', input: 'again' });

    const sent = requestsSent().map((r) => r.authorization);
    expect(sent).toHaveLength(2);
    for (const authorization of sent) {
      expect(['Bearer opper-key-a', 'Bearer opper-key-b']).toContain(authorization);
    }
  });

  it('sends the request again with the other key when Opper rejects the first', async () => {
    setEnv({ OPPER_API_KEY: 'opper-key-a,opper-key-b', AGENTOS_KEY_POOL_STRATEGY_OPPER: 'ordered' });
    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const authorization = (init?.headers as Record<string, string>).Authorization;
      return authorization === 'Bearer opper-key-a'
        ? new Response(JSON.stringify({ error: { message: 'invalid key' } }), { status: 401 })
        : embeddingAnswer(init);
    });

    const result = await embedText({ provider: 'opper', model: 'text-embedding-3-small', input: 'hello' });

    expect(result.embeddings).toEqual([[0.1, 0.2, 0.3]]);
    expect(requestsSent().map((r) => r.authorization)).toEqual(['Bearer opper-key-a', 'Bearer opper-key-b']);
  });
});

describe('embedText charges an Opper embedding what Opper reported', () => {
  it('takes the cost from the X-Opper-Cost header', async () => {
    setEnv({ OPPER_API_KEY: 'opper-test-key' });
    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const answer = embeddingAnswer(init);
      return new Response(await answer.text(), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'X-Opper-Cost': '0.00042' },
      });
    });

    const result = await embedText({ provider: 'opper', model: 'text-embedding-3-small', input: 'hello' });

    expect(result.usage.costUSD).toBeCloseTo(0.00042, 12);
  });

  it("reports no cost when Opper reports none and the host prices nothing, never OpenAI's list price", async () => {
    setEnv({ OPPER_API_KEY: 'opper-test-key' });

    const result = await embedText({ provider: 'opper', model: 'text-embedding-3-small', input: 'hello' });

    expect(result.usage.costUSD).toBeUndefined();
  });
});

describe('embedText prices each Opper batch on its own before adding it', () => {
  /** Answers the requests in turn: a cost header for the first, none for the second, a 400 for any marked `fail`. */
  function answersInTurn(plan: Array<'reported' | 'unreported' | 'fail'>): void {
    let turn = 0;
    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const step = plan[turn++];
      if (step === 'fail') {
        return new Response(JSON.stringify({ error: { message: 'bad input' } }), { status: 400 });
      }
      const answer = embeddingAnswer(init);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (step === 'reported') headers['X-Opper-Cost'] = '0.1';
      return new Response(await answer.text(), { status: 200, headers });
    });
  }

  it("adds a batch Opper reported to a batch priced at the host's row, never repricing the reported one", async () => {
    setEnv({ OPPER_API_KEY: 'opper-test-key' });
    // Each answer counts 1 prompt token; the host prices the model at $1 per MTok, so the unreported batch costs $0.000001.
    registerModelPricing('opper', (id) => (id === 'text-embedding-3-small' ? { inputPerMTokUSD: 1, outputPerMTokUSD: 0 } : undefined));
    answersInTurn(['reported', 'unreported']);
    try {
      const result = await embedText({ provider: 'opper', model: 'text-embedding-3-small', input: ['a', 'b'], maxInputsPerRequest: 1 });
      expect(requestsSent()).toHaveLength(2);
      expect(result.usage.costUSD).toBeCloseTo(0.100001, 12);
    } finally {
      registerModelPricing('opper', () => undefined);
    }
  });

  it('reports no cost when a batch has neither a reported cost nor a host row', async () => {
    setEnv({ OPPER_API_KEY: 'opper-test-key' });
    answersInTurn(['reported', 'unreported']);

    const result = await embedText({ provider: 'opper', model: 'text-embedding-3-small', input: ['a', 'b'], maxInputsPerRequest: 1 });

    expect(requestsSent()).toHaveLength(2);
    expect(result.usage.costUSD).toBeUndefined();
  });

  it('charges the budget the sum of the batches billed before a later batch failed', async () => {
    setEnv({ OPPER_API_KEY: 'opper-test-key' });
    registerModelPricing('opper', (id) => (id === 'text-embedding-3-small' ? { inputPerMTokUSD: 1, outputPerMTokUSD: 0 } : undefined));
    answersInTurn(['reported', 'unreported', 'fail']);
    try {
      const budget = new SpendBudget({ maxCostUSD: 1 });
      await expect(
        embedText({ provider: 'opper', model: 'text-embedding-3-small', input: ['a', 'b', 'c'], maxInputsPerRequest: 1, budget }),
      ).rejects.toThrow('Embedding request failed (400)');
      expect(requestsSent()).toHaveLength(3);
      expect(budget.spentUSD()).toBeCloseTo(0.100001, 12);
    } finally {
      registerModelPricing('opper', () => undefined);
    }
  });
});

describe('embedText sends an Opper key only over https, or plain http to this machine', () => {
  it.each(['http://opper-proxy.example/v3/compat', 'http://localhost.example/v3/compat'])(
    'refuses OPPER_BASE_URL %s before any request',
    async (url) => {
      setEnv({ OPPER_API_KEY: 'opper-test-key', OPPER_BASE_URL: url });

      await expect(embedText({ provider: 'opper', model: 'text-embedding-3-small', input: 'hello' })).rejects.toThrow('must use https');

      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each(['http://localhost:8080/v3/compat', 'http://127.0.0.1:8080/v3/compat'])('posts to OPPER_BASE_URL %s', async (url) => {
    setEnv({ OPPER_API_KEY: 'opper-test-key', OPPER_BASE_URL: url });

    await embedText({ provider: 'opper', model: 'text-embedding-3-small', input: 'hello' });

    expect(requestsSent()).toEqual([{ url: `${url}/embeddings`, authorization: 'Bearer opper-test-key' }]);
  });
});

describe("embedText takes an Opper batch's cost from the cost header only", () => {
  it("prices a batch at the host's row when the body carries a reportedCostUSD field and no header is sent", async () => {
    setEnv({ OPPER_API_KEY: 'opper-test-key' });
    registerModelPricing('opper', (id) => (id === 'text-embedding-3-small' ? { inputPerMTokUSD: 1, outputPerMTokUSD: 0 } : undefined));
    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const body = (await embeddingAnswer(init).json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...body, reportedCostUSD: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    try {
      const result = await embedText({ provider: 'opper', model: 'text-embedding-3-small', input: 'hello' });
      // 1 prompt token at $1 per MTok.
      expect(result.usage.costUSD).toBeCloseTo(0.000001, 12);
    } finally {
      registerModelPricing('opper', () => undefined);
    }
  });
});
