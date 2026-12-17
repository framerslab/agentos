/**
 * @file fallback-walk-usage.test.ts
 * The usage a generateText call returns after it walked its fallback chain is
 * what the walk was billed: the failed first attempt, every leg that failed
 * after its provider billed it, and the leg that answered, each counted once.
 *
 * A leg that fails with an error no walk retries, such as an OpenAI answer
 * with no usable output (INVALID_RESPONSE, which carries the request's billed
 * usage), walks no entries of its own: the walk that ran it moves on to the
 * next leg. That leg reports its own usage event and charges the spend budget,
 * but the call's usage added only the first attempt and the leg that answered,
 * so a caller that budgets from the returned usage undercounted. A leg that
 * walks the entries after it returns their sum in its own result, so the walk
 * that ran it must not count them again.
 *
 * Runs the real walker and model resolution; only the provider manager is
 * faked, so each provider answers or fails exactly as scripted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const requests: string[] = [];
  /** What each provider does with a request: returns a completion or throws. */
  const answers: Record<string, (modelId: string) => unknown> = {};
  const createProviderManager = vi.fn(async (resolved: { providerId: string }) => ({
    getProvider: () => ({
      generateCompletion: async (modelId: string) => {
        requests.push(resolved.providerId);
        const answer = answers[resolved.providerId];
        if (!answer) throw new Error(`no answer scripted for ${resolved.providerId}`);
        return answer(modelId);
      },
    }),
  }));
  return { requests, answers, createProviderManager };
});

vi.mock('../../model.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../model.js')>()),
  createProviderManager: hoisted.createProviderManager,
}));

import { generateText } from '../../generateText.js';
import { setGlobalLlmObserver, type LlmUsageEvent } from '../../observers.js';
import { SpendBudget } from '../spendBudget.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';
import { OpenAIProviderError } from '../../../core/llm/providers/errors/OpenAIProviderError.js';
import { OpenRouterProviderError } from '../../../core/llm/providers/errors/OpenRouterProviderError.js';

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number; costUSD: number };

/** What one request was billed, as a provider reports it. */
const billed = (promptTokens: number, completionTokens: number, costUSD: number): Usage => ({
  promptTokens,
  completionTokens,
  totalTokens: promptTokens + completionTokens,
  costUSD,
});

/** A completed answer that reports what it was billed. */
const answer = (text: string, usage: Usage) => (modelId: string) => ({
  id: 'reply',
  object: 'chat.completion',
  created: 1,
  modelId,
  usage,
  choices: [{ index: 0, message: { role: 'assistant', content: text }, finishReason: 'stop' }],
});

/** A 503 before anything was billed. */
const unavailable = (): never => {
  throw Object.assign(new Error('HTTP 503: Service Unavailable'), { httpStatus: 503 });
};

/**
 * OpenAI's error for a completed /responses answer with no output items, as
 * OpenAIProvider throws it: the request's billed usage rides in
 * `details.usage`, and no walk retries the code.
 */
const noUsableOutput = (usage: Usage) => (): never => {
  throw new OpenAIProviderError(
    'OpenAI /responses returned no usable output (status: completed)',
    'INVALID_RESPONSE',
    undefined,
    undefined,
    undefined,
    { status: 'completed', output: [], usage },
  );
};

/**
 * OpenAI's error for a /responses result marked failed with `server_error`:
 * HTTP 500, which a walk retries, with the billed usage in `details.usage`.
 */
const responsesServerError = (usage: Usage) => (): never => {
  throw new OpenAIProviderError(
    'The server had an error while processing your request.',
    'RESPONSES_FAILED',
    'server_error',
    'response_failed',
    500,
    { error: { code: 'server_error' }, usage },
  );
};

/** OpenRouter's in-body 400 after the upstream model was billed: no walk retries it. */
const upstreamRejected = (usage: Usage) => (): never => {
  throw new OpenRouterProviderError('[400] Provider returned error', 'API_REQUEST_FAILED', 400, 'invalid_request_error', {
    usage,
  });
};

const OPENAI_LEG = { provider: 'openai', model: 'gpt-6.3-astra' };
const OPENROUTER_LEG = { provider: 'openrouter', model: 'openai/gpt-6.3-astra' };
const GEMINI_LEG = { provider: 'gemini', model: 'gemini-3.1-pro-preview' };

let events: LlmUsageEvent[];

beforeEach(() => {
  hoisted.requests.length = 0;
  for (const key of Object.keys(hoisted.answers)) delete hoisted.answers[key];
  globalLLMProviderHealth.reset();
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
  vi.stubEnv('OPENAI_API_KEY', 'sk-openai-test');
  vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test');
  vi.stubEnv('GEMINI_API_KEY', 'gemini-test');
  events = [];
  setGlobalLlmObserver((event) => {
    events.push(event);
  });
});

afterEach(() => {
  setGlobalLlmObserver(null);
  vi.unstubAllEnvs();
});

describe('the usage a generateText fallback walk returns', () => {
  it('adds a leg that failed after it was billed to the usage and cost the call returns', async () => {
    // Fails before the fix: the call returned 100,000 input and 10,000 output
    // tokens at $0.30, the OpenRouter leg alone, leaving out the 100,000 input
    // tokens and $0.20 the failed OpenAI leg was billed.
    hoisted.answers.anthropic = unavailable;
    hoisted.answers.openai = noUsableOutput(billed(100_000, 0, 0.2));
    hoisted.answers.openrouter = answer('Answered.', billed(100_000, 10_000, 0.3));
    const budget = new SpendBudget({ maxCostUSD: 10, unpriced: 'allow' });

    const result = await generateText({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      prompt: 'Hello?',
      budget,
      fallbackProviders: [OPENAI_LEG, OPENROUTER_LEG],
    });

    expect(result.text).toBe('Answered.');
    expect(hoisted.requests).toEqual(['anthropic', 'openai', 'openrouter']);
    expect(result.usage).toMatchObject({ promptTokens: 200_000, completionTokens: 10_000, totalTokens: 210_000 });
    expect(result.usage.costUSD).toBeCloseTo(0.5, 10);
    // Each leg reports itself once, the failed one included; the primary was
    // billed nothing and reports nothing.
    expect(events.map((e) => [e.provider, e.finishReason, e.fallbackDepth, e.usage.promptTokens, e.usage.costUSD])).toEqual([
      ['openai', 'error', 1, 100_000, 0.2],
      ['openrouter', 'stop', 1, 100_000, 0.3],
    ]);
    // The budget is charged each billed request once: what the call returns.
    expect(budget.spentUSD()).toBeCloseTo(0.5, 10);
    expect(budget.tokensUsed()).toBe(210_000);
  });

  it('counts the legs a fallback leg walked itself once each', async () => {
    // The OpenAI leg fails with a retryable error, so it walks the entries
    // after it itself: OpenRouter fails after it was billed, Gemini answers.
    // Fails before the fix: the call returned 4,000 input tokens and $0.04,
    // leaving out the 2,000 tokens and $0.02 the OpenRouter leg was billed. A
    // walk that also counted that leg beside the OpenAI leg's own result would
    // return 8,000 and $0.08.
    hoisted.answers.anthropic = unavailable;
    hoisted.answers.openai = responsesServerError(billed(1_000, 0, 0.01));
    hoisted.answers.openrouter = upstreamRejected(billed(2_000, 0, 0.02));
    hoisted.answers.gemini = answer('Answered.', billed(3_000, 300, 0.03));

    const result = await generateText({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      prompt: 'Hello?',
      fallbackProviders: [OPENAI_LEG, OPENROUTER_LEG, GEMINI_LEG],
    });

    expect(result.text).toBe('Answered.');
    expect(hoisted.requests).toEqual(['anthropic', 'openai', 'openrouter', 'gemini']);
    // The OpenRouter and Gemini legs ran inside the OpenAI leg's own walk.
    expect(events.map((e) => [e.provider, e.finishReason, e.fallbackDepth])).toEqual([
      ['openai', 'error', 1],
      ['openrouter', 'error', 2],
      ['gemini', 'stop', 2],
    ]);
    expect(result.usage).toMatchObject({ promptTokens: 6_000, completionTokens: 300, totalTokens: 6_300 });
    expect(result.usage.costUSD).toBeCloseTo(0.06, 10);
  });
});
