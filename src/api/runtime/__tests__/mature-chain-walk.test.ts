/**
 * @file mature-chain-walk.test.ts
 * The fallback walk on generateText for mature and private-adult calls: the
 * chain is resolved once (the failed first model's policy leg dropped, two
 * standing uncensored legs, a refill only after an availability failure or a
 * request that does not fit), legs run as named without the router
 * re-picking them, the policy chain's Claude legs are passed over after a
 * refusal, per-leg requestParams apply only to that leg, and a catalog model
 * is never sent a request over its context window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const hoisted = vi.hoisted(() => {
  const generateCompletion = vi.fn();
  const generateCompletionStream = vi.fn();
  const getProvider = vi.fn(() => ({ generateCompletion, generateCompletionStream }));
  const createProviderManager = vi.fn(async () => ({ getProvider }));
  const resolveModelOption = vi.fn((o: { provider?: string; model?: string }) => ({
    providerId: o?.provider ?? 'openai',
    modelId: o?.model ?? 'gpt-5.5',
  }));
  // Pass-through, so every attempt's provider and model show on the calls.
  const resolveProvider = vi.fn((providerId?: string, modelId?: string) => ({
    providerId: providerId ?? 'openai',
    modelId: modelId ?? 'gpt-5.5',
    apiKey: 'test-key',
  }));
  return { generateCompletion, generateCompletionStream, getProvider, createProviderManager, resolveModelOption, resolveProvider };
});

vi.mock('../../model.js', () => ({
  resolveModelOption: hoisted.resolveModelOption,
  resolveProvider: hoisted.resolveProvider,
  createProviderManager: hoisted.createProviderManager,
}));

import {
  applyRoutedSelection,
  generateText,
  buildPolicyAwareFallbackChain,
  type GenerateTextOptions,
} from '../../generateText.js';
import { generateObject } from '../../generateObject.js';
import { agent } from '../../agent.js';
import { PolicyAwareRouter } from '../../../core/llm/routing/PolicyAwareRouter.js';
import { createUncensoredModelCatalog } from '../../../core/llm/routing/UncensoredModelCatalog.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';
import { adaptTools } from '../toolAdapter.js';
import { renderToolSystemBlock } from '../tool-emulation/renderer.js';
import { between, fitsDolphin, userTurn } from './windowBoundary.js';

const MISTRAL = 'mistralai/mistral-large-2512';
const GROK_OR = 'x-ai/grok-4.20';
const DEEPSEEK_V4 = 'deepseek/deepseek-v4-pro-0813';
const CYDONIA = 'thedrummer/cydonia-24b-v4.1';
const DOLPHIN = 'cognitivecomputations/dolphin-mistral-24b-venice-edition';
const DEEPSEEK_V32 = 'deepseek/deepseek-v3.2';
const LLAMA = 'meta-llama/llama-3.3-70b-instruct';
const EIGHT_B = 'meta-llama/llama-3.1-8b-instruct';
const ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'XAI_API_KEY',
  'VENICE_API_KEY',
] as const;
/** 545_452 characters estimate to 150_000 tokens: over Dolphin's 128_000 window, fits Mistral (262_144). */
const ONE_FIFTY_K = 'x'.repeat(545_452);
/** 1_090_908 characters estimate to 300_000 tokens: over Mistral's 262_144 window, fits Grok 4.20 (2M) & DeepSeek V4 (1M). */
const THREE_HUNDRED_K = 'x'.repeat(1_090_908);

const LOOKUP = {
  lookup: {
    description: 'Looks something up',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ found: true }),
  },
};

function ok(text = 'ok') {
  return {
    modelId: 'm',
    usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
    choices: [{ message: { role: 'assistant', content: text }, finishReason: 'stop' }],
  };
}
function status(httpStatus: number) {
  const err = new Error(`[${httpStatus}] failed`) as Error & { httpStatus?: number };
  err.httpStatus = httpStatus;
  return err;
}
function decline(code: 'content_filter' | 'content_policy_violation') {
  const err = new Error('declined') as Error & { code?: string };
  err.code = code;
  return err;
}
/** The model of every completion actually sent, in order. */
const sent = () => hoisted.generateCompletion.mock.calls.map((call) => call[0] as string);
/** The model of every attempt, a send or a pre-send skip, in order. */
const attempted = () => hoisted.resolveProvider.mock.calls.map((call) => call[1] as string);

function keys(...present: Array<(typeof ENV_KEYS)[number]>) {
  for (const k of ENV_KEYS) delete process.env[k];
  for (const k of present) process.env[k] = `test-${k}`;
}

describe('fallback walk on generateText', () => {
  let saved: Array<[string, string | undefined]>;
  beforeEach(() => {
    saved = ENV_KEYS.map((k) => [k, process.env[k]] as [string, string | undefined]);
    hoisted.generateCompletion.mockReset();
    hoisted.resolveProvider.mockClear();
    hoisted.resolveModelOption.mockClear();
    globalLLMProviderHealth.reset();
  });
  afterEach(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    globalLLMProviderHealth.reset();
  });

  it('runs each leg as named with isolated per-leg requestParams when a policy router picked the first model', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockRejectedValueOnce(status(429)).mockResolvedValueOnce(ok('from grok'));
    const a = agent({
      provider: 'openrouter',
      model: 'openai/gpt-6.2-sol',
      memory: false,
      policyTier: 'mature',
      router: new PolicyAwareRouter(createUncensoredModelCatalog()),
      tools: LOOKUP,
    });
    const result = await a.generate('hello');
    expect(result.text).toBe('from grok');
    expect(result.provider).toBe('openrouter');
    expect(result.model).toBe(GROK_OR);
    expect(sent()).toEqual([MISTRAL, GROK_OR]);
    // Leg 0 received Mistral's ZDR/only params; leg 1 received Grok's params without Mistral's `only` leaking.
    expect(hoisted.generateCompletion.mock.calls[0]?.[2]?.customModelParams).toEqual({
      provider: { zdr: true, only: ['Mistral'] },
    });
    expect(hoisted.generateCompletion.mock.calls[1]?.[2]?.customModelParams).toEqual({
      provider: { zdr: true },
      reasoning: { enabled: false },
    });
  });

  it('never returns "router-default" when a concrete model served', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockResolvedValueOnce(ok('concrete'));
    const result = await generateText({
      provider: 'openrouter',
      model: 'router-default',
      prompt: 'hi',
      policyTier: 'mature',
      router: new PolicyAwareRouter(createUncensoredModelCatalog()),
    });
    expect(result.provider).toBe('openrouter');
    expect(result.model).toBe(MISTRAL);
    expect(result.model).not.toBe('router-default');
  });

  it('a policy router picks the tool-capable catalog model when the tools come as an array', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockResolvedValueOnce(ok('from mistral'));
    const lookup = {
      name: 'lookup',
      description: 'Looks something up',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ success: true, output: { found: true } }),
    };
    const result = await generateText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'hi',
      policyTier: 'mature',
      router: new PolicyAwareRouter(createUncensoredModelCatalog()),
      tools: [lookup] as never,
    });
    expect(result.text).toBe('from mistral');
    expect(sent()).toEqual([MISTRAL]);
  });

  it('builds the chain for a tier that only the router carries', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockRejectedValueOnce(status(429)).mockResolvedValueOnce(ok());
    await generateText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'hi',
      router: new PolicyAwareRouter(createUncensoredModelCatalog(), null, {}, 'mature'),
    });
    expect(sent()).toEqual([MISTRAL, GROK_OR]);
  });

  it('routerParams.contentIntent picks the first model and filters the fallback ladder alike', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockRejectedValueOnce(status(503)).mockResolvedValueOnce(ok('from grok'));
    const result = await generateText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'please continue',
      policyTier: 'mature',
      routerParams: { contentIntent: 'erotic' },
      router: new PolicyAwareRouter(createUncensoredModelCatalog()),
    });
    expect(result.text).toBe('from grok');
    expect(sent()).toEqual([MISTRAL, GROK_OR]);
    expect(
      buildPolicyAwareFallbackChain('mature', undefined, { contentIntent: 'erotic' }).map((e) => e.model),
    ).not.toContain(LLAMA);
  });

  it('routerParams.contentIntent filters the ladder when a fixed first model fails', async () => {
    keys('OPENAI_API_KEY', 'OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockRejectedValueOnce(status(429)).mockResolvedValueOnce(ok('from mistral'));
    const result = await generateText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'please continue',
      policyTier: 'mature',
      routerParams: { contentIntent: 'erotic' },
    });
    expect(result.text).toBe('from mistral');
    expect(sent()).toEqual(['gpt-5.5', MISTRAL]);
  });

  it('a non-erotic intent on private-adult keeps the erotic ladder', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockRejectedValueOnce(status(503)).mockResolvedValueOnce(ok('from mistral'));
    const result = await generateText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'please continue',
      policyTier: 'private-adult',
      routerParams: { contentIntent: 'romantic' },
      router: new PolicyAwareRouter(createUncensoredModelCatalog()),
    });
    expect(result.text).toBe('from mistral');
    expect(sent()).toEqual([GROK_OR, MISTRAL]);
    expect(attempted()).not.toContain(LLAMA);
  });

  type Tier = NonNullable<GenerateTextOptions['policyTier']>;
  type TierCase = [
    name: string,
    extra: Partial<GenerateTextOptions>,
    routerTier: Tier | undefined,
    routeTier: Tier | undefined,
    firstLeg: string,
  ];
  const TIER_CASES: TierCase[] = [
    ['explicit route tier', { routerParams: { policyTier: 'standard' }, policyTier: 'mature' }, 'private-adult', 'standard', 'openai/gpt-6.2-sol'],
    ['call tier', { policyTier: 'mature' }, 'private-adult', 'mature', MISTRAL],
    ['host policy without a tier', { hostPolicy: {} }, 'mature', 'standard', 'openai/gpt-6.2-sol'],
    ['host policy tier', { hostPolicy: { policyTier: 'private-adult' } }, undefined, 'private-adult', GROK_OR],
    ['router default only', {}, 'mature', undefined, MISTRAL],
    ['no tier anywhere', {}, undefined, undefined, 'openai/gpt-6.2-sol'],
  ];
  it.each(TIER_CASES)('%s: the primary route tier is unchanged and the chain follows the resolved tier', async (_name, extra, routerTier, routeTier, firstLeg) => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockRejectedValueOnce(status(429)).mockResolvedValueOnce(ok());
    const selectModel = vi.fn().mockResolvedValue(null);
    await generateText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'hi',
      router: { routerId: 'spy', initialize: async () => {}, selectModel, policyTier: routerTier } as any,
      ...extra,
    });
    expect(selectModel.mock.calls[0]![0].policyTier).toBe(routeTier);
    expect(sent()[1]).toBe(firstLeg);
  });

  it('a delegating router: the base default picks the first model and builds the chain', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockRejectedValueOnce(status(429)).mockResolvedValueOnce(ok());
    const catalog = createUncensoredModelCatalog();
    const router = new PolicyAwareRouter(catalog, new PolicyAwareRouter(catalog, null, {}, 'private-adult'));
    await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi', router });
    expect(sent()).toEqual([GROK_OR, MISTRAL]);
  });

  it('a standard default over a mature base: the base picks the first model and the chain follows the base', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockRejectedValueOnce(status(429)).mockResolvedValueOnce(ok());
    const catalog = createUncensoredModelCatalog();
    const router = new PolicyAwareRouter(catalog, new PolicyAwareRouter(catalog, null, {}, 'mature'), {}, 'standard');
    await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi', router });
    expect(sent()).toEqual([MISTRAL, GROK_OR]);
  });

  it('runs the refill after both standing legs failed on availability', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion
      .mockRejectedValueOnce(decline('content_filter'))
      .mockRejectedValueOnce(status(503))
      .mockRejectedValueOnce(status(503))
      .mockResolvedValueOnce(ok('from deepseek'));
    const result = await generateText({ provider: 'anthropic', model: 'claude-sonnet-5-5', prompt: 'hi', policyTier: 'mature' });
    expect(result.text).toBe('from deepseek');
    expect(sent()).toEqual(['claude-sonnet-5-5', MISTRAL, GROK_OR, DEEPSEEK_V4]);
  });

  it('runs the refill in place of a standing leg that could not hold the request', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion
      .mockRejectedValueOnce(status(429))
      .mockRejectedValueOnce(decline('content_filter'))
      .mockResolvedValueOnce(ok('from deepseek'));
    const result = await generateText({ provider: 'anthropic', model: 'claude-sonnet-5-5', prompt: THREE_HUNDRED_K, policyTier: 'mature' });
    expect(result.text).toBe('from deepseek');
    // mistral (262k) was skipped before sending, owing one refill; grok declined (no refill owed);
    // deepseek-v4 (1M) fills the refill owed by mistral.
    expect(sent()).toEqual(['claude-sonnet-5-5', GROK_OR, DEEPSEEK_V4]);
    expect(attempted()).toContain(MISTRAL);
  });

  it('runs no refill after the standing legs declined, and never the 8B', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion
      .mockRejectedValueOnce(status(429))
      .mockRejectedValueOnce(decline('content_filter'))
      .mockRejectedValueOnce(decline('content_policy_violation'))
      .mockResolvedValueOnce(ok('from the suffix'));
    await generateText({ provider: 'anthropic', model: 'claude-sonnet-5-5', prompt: 'hi', policyTier: 'mature' });
    expect(sent()).toEqual(['claude-sonnet-5-5', MISTRAL, GROK_OR, 'openai/gpt-6.2-sol']);
    expect(attempted()).not.toContain(EIGHT_B);
  });

  it('passes over the policy chain Claude leg after a refusal, not after a filter hit', async () => {
    keys('OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY');
    hoisted.generateCompletion
      .mockRejectedValueOnce(decline('content_filter'))
      .mockRejectedValueOnce(status(503))
      .mockRejectedValueOnce(status(503))
      .mockRejectedValueOnce(status(503))
      .mockRejectedValueOnce(status(503))
      .mockResolvedValueOnce(ok());
    await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi', policyTier: 'mature' });
    expect(sent()).toEqual(['gpt-5.5', MISTRAL, GROK_OR, DEEPSEEK_V4, CYDONIA, 'openai/gpt-6.2-sol']);

    hoisted.generateCompletion.mockReset();
    globalLLMProviderHealth.reset();
    hoisted.generateCompletion
      .mockRejectedValueOnce(decline('content_policy_violation'))
      .mockRejectedValueOnce(status(503))
      .mockRejectedValueOnce(status(503))
      .mockRejectedValueOnce(status(503))
      .mockRejectedValueOnce(status(503))
      .mockResolvedValueOnce(ok());
    await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi', policyTier: 'mature' });
    expect(sent()).toEqual(['gpt-5.5', MISTRAL, GROK_OR, DEEPSEEK_V4, CYDONIA, 'claude-sonnet-5-5']);
  });

  it('keeps a caller-written Claude leg after a refusal', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockRejectedValueOnce(decline('content_filter')).mockResolvedValueOnce(ok('from opus'));
    const result = await generateText({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      prompt: 'hi',
      policyTier: 'mature',
      fallbackProviders: [{ provider: 'anthropic', model: 'claude-opus-5-5' }, ...buildPolicyAwareFallbackChain('mature', 'anthropic')],
    });
    expect(result.text).toBe('from opus');
    expect(sent()).toEqual(['claude-sonnet-5-5', 'claude-opus-5-5']);
  });

  it('skips catalog legs lacking an explicitly required capability, under either spelling', async () => {
    for (const capability of ['function_calling', 'tool_use']) {
      hoisted.generateCompletion.mockReset();
      hoisted.resolveProvider.mockClear();
      globalLLMProviderHealth.reset();
      keys('OPENROUTER_API_KEY');
      hoisted.generateCompletion
        .mockRejectedValueOnce(status(429))
        .mockRejectedValueOnce(status(503))
        .mockRejectedValueOnce(status(503))
        .mockRejectedValueOnce(status(503))
        .mockResolvedValueOnce(ok());
      await generateText({
        provider: 'openai',
        model: 'gpt-5.5',
        prompt: 'hi',
        policyTier: 'mature',
        routerParams: { requiredCapabilities: [capability] },
      });
      // Cydonia and Dolphin (no tool_use) are skipped; DeepSeek V3.2 takes the second refill slot.
      expect(sent()).toEqual(['gpt-5.5', MISTRAL, GROK_OR, DEEPSEEK_V4, DEEPSEEK_V32]);
      expect(attempted()).not.toContain(CYDONIA);
      expect(attempted()).not.toContain(DOLPHIN);
    }
  });

  it('keeps prose-only models as legs on a tool-carrying call without explicit capabilities', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion
      .mockRejectedValueOnce(status(429))
      .mockRejectedValueOnce(status(503))
      .mockRejectedValueOnce(status(503))
      .mockRejectedValueOnce(status(503))
      .mockResolvedValueOnce(ok('from cydonia'));
    const result = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi', policyTier: 'mature', tools: LOOKUP });
    expect(result.text).toBe('from cydonia');
    expect(sent()).toEqual(['gpt-5.5', MISTRAL, GROK_OR, DEEPSEEK_V4, CYDONIA]);
  });

  it('a 402 opens the OpenRouter breaker at once and the walk skips the remaining OpenRouter legs', async () => {
    keys('OPENROUTER_API_KEY', 'GEMINI_API_KEY');
    hoisted.generateCompletion
      .mockRejectedValueOnce(status(429))
      .mockRejectedValueOnce(status(402))
      .mockResolvedValueOnce(ok('from gemini'));
    const result = await generateText({ provider: 'openai', model: 'gpt-5.5', prompt: 'hi', policyTier: 'mature' });
    expect(result.text).toBe('from gemini');
    expect(sent()).toEqual(['gpt-5.5', MISTRAL, 'gemini-3.1-pro-preview']);
  });

  it('a pinned catalog first model over its window is not sent and the walk starts', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockResolvedValueOnce(ok('from mistral'));
    const result = await generateText({ provider: 'openrouter', model: DOLPHIN, prompt: ONE_FIFTY_K, policyTier: 'mature' });
    expect(result.text).toBe('from mistral');
    expect(sent()).toEqual([MISTRAL]);
    expect(result.fallback?.hops[0]).toEqual({ provider: 'openrouter', model: DOLPHIN, ok: false });
    expect(globalLLMProviderHealth.getStats('openrouter')).toBeNull();
  });

  it('a customModelParams.model override is checked against the window of the model the payload names', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockResolvedValueOnce(ok('held'));
    const widened = await generateText({
      provider: 'openrouter',
      model: DOLPHIN,
      customModelParams: { model: MISTRAL },
      prompt: ONE_FIFTY_K,
      policyTier: 'mature',
    });
    expect(widened.text).toBe('held');
    expect(sent()).toEqual([DOLPHIN]);

    hoisted.generateCompletion.mockReset();
    await expect(
      generateText({
        provider: 'openrouter',
        model: MISTRAL,
        customModelParams: { model: DOLPHIN },
        prompt: ONE_FIFTY_K,
        policyTier: 'mature',
      }),
    ).rejects.toThrow();
    expect(sent()).toEqual([]);
  });

  it('the router pick over its window is not sent and the walk starts', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockResolvedValueOnce(ok('from grok'));
    await generateText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: THREE_HUNDRED_K,
      router: new PolicyAwareRouter(createUncensoredModelCatalog(), null, {}, 'mature'),
    });
    expect(attempted()[0]).toBe(MISTRAL);
    expect(sent()).toEqual([GROK_OR]);
  });

  it('the shim send of a catalog first model over its window starts the walk', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockResolvedValueOnce(ok('from mistral'));
    await generateText({
      provider: 'openrouter',
      model: DOLPHIN,
      prompt: ONE_FIFTY_K,
      policyTier: 'mature',
      tools: LOOKUP,
      toolMode: 'prompt',
    });
    expect(sent()).toEqual([MISTRAL]);
  });

  it('a continuation leg is checked against the continuation messages', async () => {
    keys('OPENROUTER_API_KEY');
    const bigLookup = {
      lookup: { ...LOOKUP.lookup, execute: async () => ({ text: THREE_HUNDRED_K }) },
    };
    hoisted.generateCompletion
      .mockResolvedValueOnce({
        modelId: 'gpt-5.5',
        usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 't1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
            },
            finishReason: 'tool_calls',
          },
        ],
      })
      .mockRejectedValueOnce(status(429))
      .mockResolvedValueOnce(ok('from grok'));
    const result = await generateText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'hi',
      maxSteps: 3,
      policyTier: 'mature',
      tools: bigLookup,
    });
    expect(result.text).toBe('from grok');
    expect(attempted()).toContain(MISTRAL);
    expect(sent()).toEqual(['gpt-5.5', 'gpt-5.5', GROK_OR]);
  });

  it('a system-heavy generateObject skips dolphin and is served by grok', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockResolvedValueOnce(ok('{"answer":"ok"}'));
    const result = await generateObject({
      provider: 'openrouter',
      model: DOLPHIN,
      policyTier: 'private-adult',
      system: ONE_FIFTY_K,
      prompt: 'Answer.',
      schema: z.object({ answer: z.string() }),
    });
    expect(result.object).toEqual({ answer: 'ok' });
    expect(sent()).toEqual([GROK_OR]);
  });

  it("counts a leg's maxTokensHeadroom toward its window", async () => {
    keys('OPENROUTER_API_KEY');
    const chars = between(
      (n) => fitsDolphin({ messages: userTurn(n), maxTokens: 1_824 }),
      (n) => fitsDolphin({ messages: userTurn(n), maxTokens: 800 }),
    );
    expect(fitsDolphin({ messages: userTurn(chars), maxTokens: 800 })).toBe(true);
    expect(fitsDolphin({ messages: userTurn(chars), maxTokens: 1_824 })).toBe(false);
    const prompt = 'x'.repeat(chars);

    hoisted.generateCompletion.mockRejectedValueOnce(status(429)).mockResolvedValueOnce(ok('from mistral'));
    await generateText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt,
      maxTokens: 800,
      fallbackProviders: [
        { provider: 'openrouter', model: DOLPHIN, maxTokensHeadroom: 1_024 },
        { provider: 'openrouter', model: MISTRAL },
      ],
    });
    expect(attempted()).toContain(DOLPHIN);
    expect(sent()).toEqual(['gpt-5.5', MISTRAL]);

    hoisted.generateCompletion.mockReset();
    hoisted.resolveProvider.mockClear();
    globalLLMProviderHealth.reset();
    hoisted.generateCompletion.mockRejectedValueOnce(status(429)).mockResolvedValueOnce(ok('from dolphin'));
    await generateText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt,
      maxTokens: 800,
      fallbackProviders: [{ provider: 'openrouter', model: DOLPHIN }],
    });
    expect(sent()).toEqual(['gpt-5.5', DOLPHIN]);
  });

  it('counts a customModelParams.max_tokens override as the output allowance', async () => {
    keys('OPENROUTER_API_KEY');
    const override = { max_tokens: 1_000 };
    const chars = between(
      (n) => fitsDolphin({ messages: userTurn(n) }),
      (n) => fitsDolphin({ messages: userTurn(n), customModelParams: override }),
    );
    expect(fitsDolphin({ messages: userTurn(chars), customModelParams: override })).toBe(true);
    expect(fitsDolphin({ messages: userTurn(chars) })).toBe(false);
    const prompt = 'x'.repeat(chars);

    hoisted.generateCompletion.mockResolvedValueOnce(ok('from dolphin'));
    await generateText({ provider: 'openrouter', model: DOLPHIN, prompt, policyTier: 'mature', customModelParams: override });
    expect(sent()).toEqual([DOLPHIN]);

    hoisted.generateCompletion.mockReset();
    hoisted.generateCompletion.mockResolvedValueOnce(ok('from mistral'));
    await generateText({ provider: 'openrouter', model: DOLPHIN, prompt, policyTier: 'mature' });
    expect(sent()).toEqual([MISTRAL]);
  });

  it('counts the tool text the prompt shim renders', async () => {
    keys('OPENROUTER_API_KEY');
    const shimSystem = { role: 'system', content: renderToolSystemBlock(adaptTools(LOOKUP)) };
    const chars = between(
      (n) => fitsDolphin({ messages: [shimSystem, ...userTurn(n)] }),
      (n) => fitsDolphin({ messages: userTurn(n) }),
    );
    expect(fitsDolphin({ messages: userTurn(chars) })).toBe(true);
    expect(fitsDolphin({ messages: [shimSystem, ...userTurn(chars)] })).toBe(false);

    hoisted.generateCompletion.mockResolvedValueOnce(ok('from grok'));
    await generateText({
      provider: 'openrouter',
      model: DOLPHIN,
      prompt: 'x'.repeat(chars),
      policyTier: 'private-adult',
      tools: LOOKUP,
      toolMode: 'prompt',
    });
    expect(sent()).toEqual([GROK_OR]);
  });

  it('toolMode auto: after the provider rejects native tools, the shim send is checked on its own', async () => {
    keys('OPENROUTER_API_KEY');
    const tools = adaptTools(LOOKUP);
    const nativeSchemas = tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    const shimSystem = { role: 'system', content: renderToolSystemBlock(tools) };
    const chars = between(
      (n) => fitsDolphin({ messages: [shimSystem, ...userTurn(n)] }),
      (n) => fitsDolphin({ messages: userTurn(n), tools: nativeSchemas }),
    );
    expect(fitsDolphin({ messages: userTurn(chars), tools: nativeSchemas })).toBe(true);
    expect(fitsDolphin({ messages: [shimSystem, ...userTurn(chars)] })).toBe(false);

    hoisted.generateCompletion
      .mockRejectedValueOnce(new Error('No endpoints found that support tool use'))
      .mockResolvedValueOnce(ok('from grok'));
    const result = await generateText({
      provider: 'openrouter',
      model: DOLPHIN,
      prompt: 'x'.repeat(chars),
      policyTier: 'private-adult',
      tools: LOOKUP,
      toolMode: 'auto',
    });
    expect(result.text).toBe('from grok');
    expect(sent()).toEqual([DOLPHIN, GROK_OR]);
  });

  it('the router pick over its window is not sent through the prompt shim either', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockResolvedValueOnce(ok('from grok'));
    await generateText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: THREE_HUNDRED_K,
      tools: LOOKUP,
      toolMode: 'prompt',
      router: new PolicyAwareRouter(createUncensoredModelCatalog(), null, {}, 'mature'),
    });
    expect(attempted()[0]).toBe(MISTRAL);
    expect(sent()).toEqual([GROK_OR]);
  });

  it("sends a request over the window when the call enables OpenRouter's context compression", async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletion.mockResolvedValueOnce(ok('from dolphin'));
    await generateText({
      provider: 'openrouter',
      model: DOLPHIN,
      prompt: ONE_FIFTY_K,
      policyTier: 'mature',
      customModelParams: { plugins: [{ id: 'context-compression' }] },
    });
    expect(sent()).toEqual([DOLPHIN]);
  });

  it('applyRoutedSelection resolves the new provider default when a router switches providers with router-default or empty modelId', async () => {
    const veniceSwitch = applyRoutedSelection(
      { providerId: 'openai', modelId: 'gpt-4o' },
      {
        provider: { providerId: 'venice' } as any,
        modelId: 'router-default',
        modelInfo: { providerId: 'venice', modelId: 'router-default', capabilities: ['chat'] },
        reasoning: 'switch to venice',
        confidence: 1,
      },
    );
    expect(veniceSwitch).toEqual({
      providerId: 'venice',
      modelId: 'venice-uncensored-1-2',
      omitTools: false,
    });

    const xaiSwitch = applyRoutedSelection(
      { providerId: 'openai', modelId: 'gpt-4o' },
      {
        provider: { providerId: 'xai' } as any,
        modelId: '',
        modelInfo: { providerId: 'xai', modelId: '', capabilities: ['chat'] },
        reasoning: 'switch to xai',
        confidence: 1,
      },
    );
    expect(xaiSwitch).toEqual({
      providerId: 'xai',
      modelId: 'grok-4.20-0309-non-reasoning',
      omitTools: false,
    });

    // Same provider with router-default preserves caller's concrete model.
    const sameProvider = applyRoutedSelection(
      { providerId: 'openai', modelId: 'gpt-4o' },
      {
        provider: { providerId: 'openai' } as any,
        modelId: 'router-default',
        modelInfo: { providerId: 'openai', modelId: 'router-default', capabilities: ['chat'] },
        reasoning: 'keep openai',
        confidence: 1,
      },
    );
    expect(sameProvider).toEqual({
      providerId: 'openai',
      modelId: 'gpt-4o',
      omitTools: false,
    });

    // End-to-end on generateText: switching from openai/gpt-4o to venice + router-default sends venice-uncensored-1-2.
    hoisted.generateCompletion.mockResolvedValueOnce(ok('from venice'));
    const res = await generateText({
      provider: 'openai',
      model: 'gpt-4o',
      prompt: 'hi',
      router: {
        routerId: 'switch-sentinel',
        initialize: async () => undefined,
        selectModel: async () => ({
          provider: { providerId: 'venice' } as any,
          modelId: 'router-default',
          modelInfo: { providerId: 'venice', modelId: 'router-default', capabilities: ['chat'] },
          reasoning: 'sentinel switch',
          confidence: 1,
        }),
      } as any,
    });
    expect(res.provider).toBe('venice');
    expect(res.model).toBe('venice-uncensored-1-2');
    expect(sent()).toEqual(['venice-uncensored-1-2']);
  });
});
