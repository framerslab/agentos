import { beforeEach, describe, expect, it, vi } from 'vitest';

// Provider initialize() may probe the vendor's models endpoint; these tests
// only exercise pure payload builders, so any network is stubbed benign.
vi.stubGlobal(
  'fetch',
  vi.fn(async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers(),
    json: async () => ({ data: [], models: [] }),
    text: async () => '{"data":[],"models":[]}',
  }) as unknown as Response),
);

import {
  OPENROUTER_ONLY_PARAM_KEYS,
  VENICE_ONLY_PARAM_KEYS,
  customModelParamsAsSent,
  stripForeignVendorParams,
  stripGeminiOnlyParams,
  stripOpenRouterOnlyParams,
  stripParamsForOpenAI,
} from '../openrouter-only-params';
import { AnthropicProvider } from '../implementations/AnthropicProvider';
import { GeminiProvider } from '../implementations/GeminiProvider';
import { OpenAIProvider } from '../implementations/OpenAIProvider';
import { OpperProvider } from '../implementations/OpperProvider';
import { VoightProvider } from '../implementations/VoightProvider';
import { VeniceProvider } from '../implementations/VeniceProvider';
import { XAIProvider } from '../implementations/XAIProvider';
import type { ChatMessage } from '../IProvider';

/**
 * `customModelParams` is a single escape hatch shared by every provider, so a
 * fallback chain hands the SAME params object built for one host to the next
 * host's provider. OpenRouter's routing controls (`provider`, `models`,
 * `route`, `transforms`) are request-body fields only OpenRouter accepts —
 * blind-spread into a native vendor's REST body they 400 the call (the
 * 2026-07-09 production outage: `GeminiProviderError: Unknown name "provider"`
 * after an OpenRouter -> Gemini fallback dragged `{provider:{order:['Groq']}}`
 * along). Native providers must strip them; OpenRouterProvider keeps them.
 */

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'hi' }];

const LEAKY_PARAMS = {
  provider: { order: ['Groq'], allow_fallbacks: true },
  models: ['meta-llama/llama-3.3-70b-instruct'],
  route: 'fallback',
  transforms: ['middle-out'],
  metadata: { user_id: 'u1' },
};

describe('stripOpenRouterOnlyParams', () => {
  it('drops exactly the OpenRouter routing controls and keeps everything else', () => {
    expect(stripOpenRouterOnlyParams(LEAKY_PARAMS)).toEqual({
      metadata: { user_id: 'u1' },
    });
  });

  it('returns undefined when nothing survives the strip', () => {
    expect(
      stripOpenRouterOnlyParams({ provider: { sort: 'throughput' }, route: 'fallback' }),
    ).toBeUndefined();
  });

  it('passes undefined through', () => {
    expect(stripOpenRouterOnlyParams(undefined)).toBeUndefined();
  });

  it('does not mutate the caller\'s object (fallback legs reuse it)', () => {
    const params = { ...LEAKY_PARAMS };
    void stripOpenRouterOnlyParams(params);
    expect(params).toEqual(LEAKY_PARAMS);
  });

  it('names the four documented OpenRouter-only keys', () => {
    expect([...OPENROUTER_ONLY_PARAM_KEYS].sort()).toEqual([
      'models',
      'provider',
      'route',
      'transforms',
    ]);
  });
});

describe('Gemini request fields', () => {
  const GEMINI_AND_ROUTING = {
    ...LEAKY_PARAMS,
    thinkingConfig: { thinkingBudget: 256 },
    topK: 32,
    safetySettings: [],
    generationConfig: { candidateCount: 1 },
  };

  it('stripForeignVendorParams drops both vendors\' fields and keeps the rest', () => {
    expect(stripForeignVendorParams(GEMINI_AND_ROUTING)).toEqual({ metadata: { user_id: 'u1' } });
  });

  it('stripGeminiOnlyParams keeps OpenRouter\'s routing controls for OpenRouter', () => {
    expect(stripGeminiOnlyParams(GEMINI_AND_ROUTING)).toEqual(LEAKY_PARAMS);
  });

  it('never mutates the caller\'s object and yields undefined when nothing survives', () => {
    const params = { ...GEMINI_AND_ROUTING };
    void stripForeignVendorParams(params);
    expect(params).toEqual(GEMINI_AND_ROUTING);
    expect(stripForeignVendorParams({ topK: 1, route: 'fallback' })).toBeUndefined();
  });
});

describe('native providers strip OpenRouter-only params from their payloads', () => {
  let anthropic: AnthropicProvider;
  let gemini: GeminiProvider;
  let openai: OpenAIProvider;

  beforeEach(async () => {
    anthropic = new AnthropicProvider();
    await anthropic.initialize({ apiKey: 'test-key' });
    gemini = new GeminiProvider();
    await gemini.initialize({ apiKey: 'test-key' });
    openai = new OpenAIProvider();
    await openai.initialize({ apiKey: 'test-key' });
  });

  it('AnthropicProvider keeps custom params but never the routing controls', () => {
    const payload = (anthropic as any).buildRequestPayload(
      'claude-opus-4-8',
      MESSAGES,
      { customModelParams: { ...LEAKY_PARAMS } },
      false,
    ) as Record<string, unknown>;
    expect(payload.provider).toBeUndefined();
    expect(payload.models).toBeUndefined();
    expect(payload.route).toBeUndefined();
    expect(payload.transforms).toBeUndefined();
    expect(payload.metadata).toEqual({ user_id: 'u1' });
  });

  it('GeminiProvider keeps custom params but never the routing controls', () => {
    const payload = (gemini as any).buildRequestPayload('gemini-2.5-flash', MESSAGES, {
      customModelParams: { ...LEAKY_PARAMS },
    }) as Record<string, unknown>;
    expect(payload.provider).toBeUndefined();
    expect(payload.models).toBeUndefined();
    expect(payload.route).toBeUndefined();
    expect(payload.transforms).toBeUndefined();
    expect(payload.metadata).toEqual({ user_id: 'u1' });
  });

  it('OpenAIProvider /responses builder strips the routing controls too', () => {
    const payload = (openai as any).buildResponsesPayload('gpt-5.5', MESSAGES, {
      customModelParams: { ...LEAKY_PARAMS },
    }) as Record<string, unknown>;
    expect(payload.provider).toBeUndefined();
    expect(payload.models).toBeUndefined();
    expect(payload.route).toBeUndefined();
    expect(payload.transforms).toBeUndefined();
    expect(payload.metadata).toEqual({ user_id: 'u1' });
  });

  it('OpenAIProvider keeps custom params but never the routing controls', () => {
    const payload = (openai as any).buildChatCompletionPayload(
      'gpt-4o-mini',
      MESSAGES,
      { customModelParams: { ...LEAKY_PARAMS } },
      false,
    ) as Record<string, unknown>;
    expect(payload.provider).toBeUndefined();
    expect(payload.models).toBeUndefined();
    expect(payload.route).toBeUndefined();
    expect(payload.transforms).toBeUndefined();
    expect(payload.metadata).toEqual({ user_id: 'u1' });
  });

  it("GeminiProvider sends neither OpenAI's response_format nor Anthropic's output_config", () => {
    const payload = (gemini as any).buildRequestPayload('gemini-2.5-flash', MESSAGES, {
      customModelParams: { response_format: { type: 'json_object' }, output_config: { effort: 'low' }, metadata: { user_id: 'u1' } },
    }) as Record<string, unknown>;
    expect(payload).not.toHaveProperty('response_format');
    expect(payload).not.toHaveProperty('output_config');
    expect(payload.metadata).toEqual({ user_id: 'u1' });
  });

  it("OpenAIProvider's /responses builder sends no output_config", () => {
    const payload = (openai as any).buildResponsesPayload('gpt-5.5', MESSAGES, {
      customModelParams: { output_config: { effort: 'low' }, metadata: { user_id: 'u1' } },
    }) as Record<string, unknown>;
    expect(payload).not.toHaveProperty('output_config');
    expect(payload.metadata).toEqual({ user_id: 'u1' });
  });
});

describe('Venice and xAI vendor-specific parameter stripping', () => {
  const MIXED_PARAMS = {
    ...LEAKY_PARAMS,
    venice_parameters: { include_venice_system_prompt: false },
    topK: 32,
  };

  it('names venice_parameters as the Venice-only key', () => {
    expect([...VENICE_ONLY_PARAM_KEYS]).toEqual(['venice_parameters']);
  });

  it('strips venice_parameters from OpenRouter, OpenAI, Anthropic, Gemini, and xAI', () => {
    expect(stripForeignVendorParams(MIXED_PARAMS)).toEqual({ metadata: { user_id: 'u1' } });
    expect(stripGeminiOnlyParams(MIXED_PARAMS)).toEqual(LEAKY_PARAMS);
    expect(stripParamsForOpenAI(MIXED_PARAMS)).toEqual({ metadata: { user_id: 'u1' } });
    expect(customModelParamsAsSent('xai', MIXED_PARAMS)).toEqual({
      params: { metadata: { user_id: 'u1' } },
      atRoot: true,
    });
    expect(customModelParamsAsSent('openrouter', MIXED_PARAMS)).toEqual({
      params: LEAKY_PARAMS,
      atRoot: true,
    });
  });

  it('keeps venice_parameters on Venice while stripping OpenRouter provider and Gemini fields', () => {
    expect(stripParamsForOpenAI(MIXED_PARAMS, VENICE_ONLY_PARAM_KEYS)).toEqual({
      venice_parameters: { include_venice_system_prompt: false },
      metadata: { user_id: 'u1' },
    });
    expect(customModelParamsAsSent('venice', MIXED_PARAMS)).toEqual({
      params: {
        venice_parameters: { include_venice_system_prompt: false },
        metadata: { user_id: 'u1' },
      },
      atRoot: true,
    });
  });

  it('counts of an Opper request what OpperProvider writes into it', async () => {
    const opper = new OpperProvider();
    await opper.initialize({ apiKey: 'test-opper-key' });
    const payload = (opper as any).delegate.buildChatCompletionPayload(
      'claude-sonnet-4-6',
      MESSAGES,
      { customModelParams: { ...MIXED_PARAMS } },
      false,
    ) as Record<string, unknown>;

    const asSent = customModelParamsAsSent('opper', MIXED_PARAMS);
    expect(asSent).toEqual({ params: { metadata: { user_id: 'u1' } }, atRoot: true });
    for (const key of Object.keys(MIXED_PARAMS)) expect(key in payload, key).toBe(key in asSent.params!);
  });

  it('counts of a Voight request what VoightProvider writes into it', async () => {
    const voight = new VoightProvider();
    await voight.initialize({ apiKey: 'test-voight-key' });
    const payload = (voight as any).delegate.buildChatCompletionPayload(
      'z-ai/glm-5.4',
      MESSAGES,
      { customModelParams: { ...MIXED_PARAMS } },
      false,
    ) as Record<string, unknown>;

    const asSent = customModelParamsAsSent('voight', MIXED_PARAMS);
    expect(asSent).toEqual({ params: { metadata: { user_id: 'u1' } }, atRoot: true });
    for (const key of Object.keys(MIXED_PARAMS)) expect(key in payload, key).toBe(key in asSent.params!);
  });

  it('VeniceProvider delegate payload preserves venice_parameters and drops OpenRouter provider; XAIProvider drops both', async () => {
    const venice = new VeniceProvider();
    await venice.initialize({ apiKey: 'test-venice-key' });
    const veniceDelegate = (venice as any).delegate as any;
    const venicePayload = veniceDelegate.buildChatCompletionPayload(
      'venice-uncensored-1-2',
      MESSAGES,
      { customModelParams: { ...MIXED_PARAMS } },
      false,
    ) as Record<string, unknown>;
    expect(venicePayload.venice_parameters).toEqual({ include_venice_system_prompt: false });
    expect(venicePayload.provider).toBeUndefined();
    expect(venicePayload.models).toBeUndefined();
    expect(venicePayload.metadata).toEqual({ user_id: 'u1' });

    const xai = new XAIProvider();
    await xai.initialize({ apiKey: 'test-xai-key' });
    const xaiDelegate = (xai as any).delegate as any;
    const xaiPayload = xaiDelegate.buildChatCompletionPayload(
      'grok-4.20-0309-non-reasoning',
      MESSAGES,
      { customModelParams: { ...MIXED_PARAMS } },
      false,
    ) as Record<string, unknown>;
    expect(xaiPayload.venice_parameters).toBeUndefined();
    expect(xaiPayload.provider).toBeUndefined();
    expect(xaiPayload.metadata).toEqual({ user_id: 'u1' });
  });
});
