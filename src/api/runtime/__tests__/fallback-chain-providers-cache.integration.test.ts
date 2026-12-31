/**
 * @file fallback-chain-providers-cache.integration.test.ts
 * The automatic fallback chain of `generateText()`, with the real providers and only fetch stubbed: the OpenAI primary
 * answers 503, and the stub records what each leg puts on the wire.
 *
 * - A failed call is retried on the other providers whose keys are in the environment: every keyed text provider the
 *   chain knows, in its documented order, not only OpenAI, Anthropic, OpenRouter and Gemini.
 * - Prompt caching stays on for a hop whose provider and model support it: the Anthropic leg carries cache markers
 *   unless the call turns caching off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { buildFallbackChain, generateText, keyedFallbackLegCapabilities } from '../../generateText.js';
import { PROVIDER_DEFAULTS } from '../provider-defaults.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';
import { resetLoggerFactory, setLoggerFactory } from '../../../core/logging/loggerFactory.js';
import { GroqProvider } from '../../../core/llm/providers/implementations/GroqProvider.js';
import { TogetherProvider } from '../../../core/llm/providers/implementations/TogetherProvider.js';
import { MistralProvider } from '../../../core/llm/providers/implementations/MistralProvider.js';
import { XAIProvider } from '../../../core/llm/providers/implementations/XAIProvider.js';
import { VeniceProvider } from '../../../core/llm/providers/implementations/VeniceProvider.js';
import { BF16Provider } from '../../../core/llm/providers/implementations/BF16Provider.js';
import { MiniMaxProvider } from '../../../core/llm/providers/implementations/MiniMaxProvider.js';
import { OpperProvider } from '../../../core/llm/providers/implementations/OpperProvider.js';
import { VoightProvider } from '../../../core/llm/providers/implementations/VoightProvider.js';

type Json = Record<string, any>;

/** Every variable that configures a leg of the automatic chain, cleared so only what a test sets is configured. */
const CHAIN_VARIABLES = [
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'TOGETHER_API_KEY',
  'MISTRAL_API_KEY', 'XAI_API_KEY', 'VENICE_API_KEY', 'BF16_API_KEY', 'REQUESTY_API_KEY', 'MINIMAX_API_KEY', 'OPPER_API_KEY', 'VOIGHT_API_KEY',
  'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'OPENROUTER_BASE_URL', 'REQUESTY_BASE_URL', 'MINIMAX_BASE_URL', 'OPPER_BASE_URL',
  'AGENTOS_ANTHROPIC_AUTO_CACHE',
];

/** The keyed providers after the chain's first four legs: provider, key variable, default model, default host. */
const TAIL = [
  ['groq', 'GROQ_API_KEY', 'llama-3.3-70b-versatile', 'api.groq.com'],
  ['together', 'TOGETHER_API_KEY', 'meta-llama/Llama-3.3-70B-Instruct-Turbo', 'api.together.xyz'],
  ['mistral', 'MISTRAL_API_KEY', 'mistral-large-latest', 'api.mistral.ai'],
  ['xai', 'XAI_API_KEY', 'grok-4.20-0309-non-reasoning', 'api.x.ai'],
  ['venice', 'VENICE_API_KEY', 'z-ai-glm-5-3-flash', 'api.venice.ai'],
  ['bf16', 'BF16_API_KEY', 'deepseek/deepseek-v4.1-flash-uncensored', 'api.bf16.ai'],
  ['requesty', 'REQUESTY_API_KEY', 'openai/gpt-6.2-sol', 'router.requesty.ai'],
  ['minimax', 'MINIMAX_API_KEY', 'MiniMax-M3.1-Flash', 'api.minimax.io'],
  ['opper', 'OPPER_API_KEY', 'gpt-6.2-sol', 'api.opper.ai'],
  ['voight', 'VOIGHT_API_KEY', 'z-ai/glm-5.4', 'gateway.voight.xyz'],
] as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A Chat Completions answer of `text` from `model`, streamed when the request asked for a stream. */
function chatAnswer(model: string, text: string, stream: boolean): Response {
  if (!stream) {
    return jsonResponse({
      id: 'chatcmpl-1', object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    });
  }
  const chunks = [
    { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
  ];
  return new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

/** A streamed Claude text turn from `model`. */
function claudeTextTurn(model: string, text: string): Response {
  const events = [
    {
      type: 'message_start',
      message: {
        id: `msg_${model}`, type: 'message', role: 'assistant', content: [], model,
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

/**
 * OpenAI lists its models, then answers every POST with 503; Anthropic answers with a text turn; every other host
 * lists the chain's models and answers a chat completion naming the host it was sent to.
 */
function route(): void {
  fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    if (u.startsWith('https://api.openai.com/')) {
      if (method === 'GET') {
        return jsonResponse({ object: 'list', data: [{ id: 'gpt-4.1', object: 'model', created: 1, owned_by: 'openai' }] });
      }
      return jsonResponse({ error: { message: 'The server is overloaded.', type: 'server_error', code: null } }, 503);
    }
    if (u.startsWith('https://api.anthropic.com/')) {
      if (method === 'GET') return jsonResponse({ data: [], has_more: false });
      const body = JSON.parse(String(init?.body)) as Json;
      return claudeTextTurn(String(body.model), 'Rescued by anthropic.');
    }
    if (method === 'GET') {
      return jsonResponse({
        object: 'list',
        data: TAIL.map(([, , model]) => ({ id: model, object: 'model', created: 1, owned_by: 'test' })),
      });
    }
    const body = JSON.parse(String(init?.body)) as Json;
    return chatAnswer(String(body.model), `Rescued by ${new URL(u).host}.`, body.stream === true);
  });
}

/** Requests sent with POST, in call order, with the host each went to. */
function posts(): Array<{ host: string; body: Json }> {
  return fetchMock.mock.calls
    .filter(([, init]) => (init as { method?: string } | undefined)?.method === 'POST')
    .map(([url, init]) => ({ host: new URL(String(url)).host, body: JSON.parse(String((init as { body?: unknown }).body)) as Json }));
}

beforeEach(() => {
  fetchMock.mockReset();
  globalLLMProviderHealth.reset();
  for (const name of CHAIN_VARIABLES) vi.stubEnv(name, '');
  vi.stubEnv('OPENAI_API_KEY', 'sk-openai-chain-test');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('a failed call is retried on the other providers whose keys are in the environment', () => {
  // Requesty sends its completions through axios, not fetch, so its leg is pinned by the chain order below; the
  // other five send through an OpenAI-compatible client whose requests the fetch stub answers.
  it.each(TAIL.filter(([provider]) => provider !== 'requesty'))('retries an OpenAI call that answers 503 on %s when only its key is set beside OpenAI\'s', async (_provider, variable, model, host) => {
    vi.stubEnv(variable, `test-${variable.toLowerCase()}`);
    route();

    const result = await generateText({ provider: 'openai', model: 'gpt-4.1', prompt: 'Say hello.', maxAttempts: 1 });

    expect(posts()[0]?.host).toBe('api.openai.com');
    const rescue = posts().find((post) => post.host === host);
    expect(rescue, `no request reached ${host}`).toBeDefined();
    expect(rescue!.body.model).toBe(model);
    expect(result.text).toBe(`Rescued by ${host}.`);
  });

  it('builds the chain from every keyed text provider, in the documented order, without the failed one', () => {
    for (const name of CHAIN_VARIABLES.filter((variable) => variable.endsWith('_API_KEY'))) vi.stubEnv(name, 'k');

    expect(buildFallbackChain().map((entry) => `${entry.provider}:${entry.model}`)).toEqual([
      'openai:gpt-6.3-astra',
      'anthropic:claude-sonnet-5-5',
      'openrouter:openai/gpt-6.3-astra',
      'gemini:gemini-3.1-pro-preview',
      ...TAIL.map(([provider, , model]) => `${provider}:${model}`),
    ]);
    expect(buildFallbackChain('groq').map((entry) => entry.provider)).not.toContain('groq');
    // The two tail legs on a GPT-6 model reason inside the caller's budget, so they are bounded and get room.
    expect(buildFallbackChain().filter((entry) => entry.maxTokensHeadroom !== undefined).map((entry) => entry.provider)).toEqual(['anthropic', 'gemini', 'requesty', 'opper']);
    expect(buildFallbackChain().find((entry) => entry.provider === 'requesty')).toEqual({ provider: 'requesty', model: 'openai/gpt-6.2-sol', effort: 'low', maxTokensHeadroom: 1024 });
    expect(buildFallbackChain().find((entry) => entry.provider === 'opper')).toEqual({ provider: 'opper', model: 'gpt-6.2-sol', effort: 'low', maxTokensHeadroom: 1024 });
  });
});

describe('a keyed leg that cannot serve the call', () => {
  it('passes over a tail leg whose model lacks a capability the call requires, and serves the call on one that has it', async () => {
    vi.stubEnv('GROQ_API_KEY', 'test-groq');
    vi.stubEnv('MINIMAX_API_KEY', 'test-minimax');
    route();

    const result = await generateText({
      provider: 'openai', model: 'gpt-4.1', prompt: 'Describe the picture.', maxAttempts: 1,
      routerParams: { requiredCapabilities: ['vision_input'] },
    });

    // Groq's llama-3.3-70b-versatile lists chat and tool_use; MiniMax-M3.1-Flash lists vision_input.
    expect(posts().some((post) => post.host === 'api.groq.com')).toBe(false);
    expect(result.text).toBe('Rescued by api.minimax.io.');
  });

  it('skips the Requesty leg for a required capability: its gateway publishes no capabilities for its model', () => {
    expect(keyedFallbackLegCapabilities('requesty', PROVIDER_DEFAULTS.requesty?.text)).toEqual([]);
    expect(keyedFallbackLegCapabilities('groq', 'some-other-groq-model')).toBeUndefined();
  });

  it.each([
    ['groq', GroqProvider],
    ['together', TogetherProvider],
    ['mistral', MistralProvider],
    ['xai', XAIProvider],
    ['venice', VeniceProvider],
    ['bf16', BF16Provider],
    ['minimax', MiniMaxProvider],
    ['opper', OpperProvider],
    ['voight', VoightProvider],
  ] as const)("holds each tail leg's capabilities to what %s publishes for its default text model", async (providerId, Provider) => {
    route();
    const provider = new Provider();
    await provider.initialize({ apiKey: 'k' } as never);
    const model = PROVIDER_DEFAULTS[providerId]?.text;
    const published = (await provider.listAvailableModels()).find((info) => info.modelId === model);

    expect(published, `${providerId} lists no ${String(model)}`).toBeDefined();
    expect([...(keyedFallbackLegCapabilities(providerId, model) ?? [])].sort()).toEqual([...published!.capabilities].sort());
    await provider.shutdown();
  });
});

describe('prompt caching on a fallback hop', () => {
  /** The fields of every `llm.fallback_fired` line. */
  const fired: Array<Record<string, unknown>> = [];
  /** A logger that keeps each fallback_fired line's fields; an event handle writes `(event, fields)`. */
  const capturing = (): unknown => {
    const write = (message: unknown, meta?: unknown) => {
      if (message === 'llm.fallback_fired') fired.push(meta as Record<string, unknown>);
    };
    return { info: write, warn: write, error: write, debug: write, child: () => capturing() };
  };

  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-chain-test');
    fired.length = 0;
    setLoggerFactory(() => capturing() as never);
  });

  afterEach(() => {
    resetLoggerFactory();
  });

  // Above Claude Sonnet 5.5's 512-token cacheable floor (~2,400 chars / ~600 tokens).
  const cacheableSystem = `You answer in one short sentence. ${'Follow the house style guide carefully. '.repeat(60)}`;

  it('stays on for the Anthropic hop of a call that leaves caching at its default', async () => {
    route();

    const result = await generateText({
      provider: 'openai', model: 'gpt-4.1', system: cacheableSystem, prompt: 'Say hello.', maxAttempts: 1,
    });

    expect(result.text).toBe('Rescued by anthropic.');
    const rescue = posts().find((post) => post.host === 'api.anthropic.com');
    expect(rescue?.body.model).toBe('claude-sonnet-5-5');
    expect(JSON.stringify(rescue?.body)).toContain('"cache_control"');
    expect(fired).toEqual([expect.objectContaining({ fallbackProvider: 'anthropic', cacheSetting: 'on' })]);
  });

  it('stays off for the Anthropic hop of a call with cache: false', async () => {
    route();

    await generateText({
      provider: 'openai', model: 'gpt-4.1', system: cacheableSystem, prompt: 'Say hello.', maxAttempts: 1,
      cache: false,
    });

    const rescue = posts().find((post) => post.host === 'api.anthropic.com');
    expect(rescue).toBeDefined();
    expect(JSON.stringify(rescue?.body)).not.toContain('"cache_control"');
    expect(fired).toEqual([expect.objectContaining({ fallbackProvider: 'anthropic', cacheSetting: 'off' })]);
  });
});
