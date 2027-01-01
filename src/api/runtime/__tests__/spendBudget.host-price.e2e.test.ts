/**
 * @file spendBudget.host-price.e2e.test.ts
 * A call is charged at the rate it was estimated at. A provider that sends its calls through the OpenAI provider
 * (LiteLLM, Groq, Mistral, Together, xAI) reports OpenAI's list price for a model id OpenAI's table holds, which is
 * not what the gateway or the vendor bills; where the host registered a price for that provider, the budget checks
 * the call at the host's rate before it is sent and charges it at the same rate after.
 *
 * Drives a real LiteLLMProvider through the metered provider a launched team's seat calls through, with only fetch
 * stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LiteLLMProvider } from '../../../core/llm/providers/implementations/LiteLLMProvider.js';
import { CostCapExceededError } from '../../../safety/runtime/CostGuard.js';
import { generateText, type GenerateTextOptions } from '../../generateText.js';
import { meteredProvider } from '../agencyLaunch/meteredProviderManager.js';
import { registerModelPricing } from '../modelPricing.js';
import { SpendBudget, UnpricedModelError } from '../spendBudget.js';

const BASE_URL = 'http://litellm.test/v1';

/** The proxy's answers: an empty model list at initialization, then one chat completion billed 1,000 and 1,000 tokens. */
function proxyAnswer(url: string): Response {
  if (url.endsWith('/models')) {
    return new Response(JSON.stringify({ object: 'list', data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(
    JSON.stringify({
      id: 'chatcmpl_1',
      object: 'chat.completion',
      created: 1,
      model: 'gpt-4o-mini',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => proxyAnswer(String(input instanceof Request ? input.url : input))),
  );
});

afterEach(() => {
  registerModelPricing('litellm', () => undefined);
  vi.unstubAllGlobals();
});

describe('a call through a gateway the host prices', () => {
  it("charges a LiteLLM call at the host's rate for LiteLLM, not the OpenAI list price its client computes", async () => {
    // The host prices gpt-4o-mini behind its LiteLLM proxy at $1 input and $2 output per MTok; OpenAI's list price is
    // $0.15 and $0.60, which the OpenAI client LiteLLMProvider sends through reports as the call's cost.
    registerModelPricing('litellm', (id) => (id === 'gpt-4o-mini' ? { inputPerMTokUSD: 1, outputPerMTokUSD: 2 } : undefined));
    const litellm = new LiteLLMProvider();
    await litellm.initialize({ apiKey: 'litellm-test-key', baseURL: BASE_URL });
    const budget = new SpendBudget({ maxCostUSD: 1 });

    const response = await meteredProvider(litellm, budget, 'test.gateway').generateCompletion(
      'gpt-4o-mini',
      [{ role: 'user', content: 'hi' }],
      { maxTokens: 1000 },
    );

    expect(vi.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url))).toContain(`${BASE_URL}/chat/completions`);
    expect(response.usage?.costUSD).toBeCloseTo((1000 * 0.15 + 1000 * 0.6) / 1e6, 12);
    expect(budget.spentUSD()).toBeCloseTo((1000 * 1 + 1000 * 2) / 1e6, 12);
  });

  it("keeps charging OpenAI's list price for a LiteLLM call when the host registered no price for LiteLLM", async () => {
    const litellm = new LiteLLMProvider();
    await litellm.initialize({ apiKey: 'litellm-test-key', baseURL: BASE_URL });
    // With no row the budget cannot check the call before it is sent; it lets it run and charges what it reports.
    const budget = new SpendBudget({ maxCostUSD: 1, unpriced: 'allow' });

    await meteredProvider(litellm, budget, 'test.gateway').generateCompletion('gpt-4o-mini', [{ role: 'user', content: 'hi' }], { maxTokens: 1000 });

    expect(budget.spentUSD()).toBeCloseTo((1000 * 0.15 + 1000 * 0.6) / 1e6, 12);
  });
});

describe('a model with a built-in price', () => {
  const call: GenerateTextOptions = {
    provider: 'gemini', model: 'gemini-3.1-pro-preview', apiKey: 'test-gemini-spending',
    prompt: 'Reply briefly.', maxTokens: 1000, fallbackProviders: [],
  };

  it('settles at the reported price of the whole prompt, answer and thinking', async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async () => Response.json({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: 1000, cachedContentTokenCount: 800, candidatesTokenCount: 20,
        thoughtsTokenCount: 80, totalTokenCount: 1100,
      },
    }));
    const budget = new SpendBudget({ maxCostUSD: 1 });
    const result = await generateText({ ...call, budget });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(result.usage).toMatchObject({ promptTokens: 1000, completionTokens: 100, totalTokens: 1100 });
    expect(result.usage.costUSD).toBeCloseTo((1000 * 2 + 100 * 12) / 1e6, 12);
    expect(budget.spentUSD()).toBe(result.usage.costUSD);
    expect(budget.tokensUsed()).toBe(1100);
  });

  it('checks the more expensive route but settles at the cost the adapter reports', async () => {
    const model = 'gemini-2.5-flash-lite';
    vi.mocked(globalThis.fetch).mockImplementation(async () => Response.json({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
    }));
    await expect(generateText({ ...call, model, budget: { maxCostUSD: 0.001 } })).rejects.toBeInstanceOf(CostCapExceededError);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    const budget = new SpendBudget({ maxCostUSD: 0.003 });
    const result = await generateText({ ...call, model, budget });
    expect(result.usage.costUSD).toBeCloseTo((100 * 0.10 + 10 * 0.40) / 1e6, 12);
    expect(budget.spentUSD()).toBe(result.usage.costUSD);
  });

  it('estimates the output at the ceiling the adapter sends', async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async () => Response.json({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
    }));
    await expect(generateText({ ...call, maxTokens: 128_000, budget: { maxCostUSD: 1, maxTotalTokens: 66_000 } }))
      .resolves.toMatchObject({ text: 'Done.' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses an estimate over the cap and still refuses a model without a price', async () => {
    const budget = new SpendBudget({ maxCostUSD: 0.005 });
    await expect(generateText({ ...call, budget })).rejects.toBeInstanceOf(CostCapExceededError);
    await expect(generateText({ ...call, budget, model: 'gemini-unknown' })).rejects.toBeInstanceOf(UnpricedModelError);
    await expect(generateText({ ...call, budget: { maxCostUSD: 0.005, unpriced: 'allow' } }))
      .rejects.toBeInstanceOf(CostCapExceededError);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(budget.spentUSD()).toBe(0);
  });
});
