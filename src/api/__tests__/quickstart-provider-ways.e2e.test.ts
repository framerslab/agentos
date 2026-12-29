/**
 * @file quickstart-provider-ways.e2e.test.ts
 * The README quick start's three ways to give agent() its provider and key, each written as the quick start writes
 * it and run through a session's send() over the real agent(), generateText, provider manager and credential
 * resolution:
 *
 * 1. the key from the environment, with `provider` named and with it left out;
 * 2. provider, model and key in code, and a `'provider:model'` string;
 * 3. one default set with setDefaultProvider(), with nothing in the environment.
 *
 * Only the provider classes are stubbed (helpers/stubProviders.ts), and a stub starts only with a key it was scripted
 * for, so a key read from the wrong place fails the call. Every provider variable is cleared before each case, so a
 * case has only the keys it sets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async () => ({ AnthropicProvider: (await import('./helpers/stubProviders')).stubProviderClass('anthropic') }));
import { agent, type AgentOptions } from '../agent';
import { clearDefaultProvider, setDefaultProvider } from '../runtime/global-default';
import { reply, script } from './helpers/stubProviders';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';

/** The variables provider detection and credential resolution read, cleared so a case has only what it sets. */
const PROVIDER_VARIABLES = [
  'OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'TOGETHER_API_KEY',
  'MISTRAL_API_KEY', 'XAI_API_KEY', 'VENICE_API_KEY', 'BF16_API_KEY', 'REQUESTY_API_KEY', 'MINIMAX_API_KEY', 'OLLAMA_BASE_URL',
  'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'OPENROUTER_BASE_URL',
];

let n = 0;
const key = () => `k-quickstart-${++n}`;
const PROMPT = 'Explain recursion with an analogy.';

/** The quick start's tutor with the given provider options; no fallback chain, so only the resolved provider answers. */
const tutor = (options: Record<string, unknown>) =>
  agent({ ...options, instructions: 'You are a patient CS tutor.', fallbackProviders: [] } as unknown as AgentOptions);

beforeEach(() => {
  globalLLMProviderHealth.reset();
  clearDefaultProvider();
  for (const name of PROVIDER_VARIABLES) vi.stubEnv(name, '');
});

afterEach(() => {
  clearDefaultProvider();
  vi.unstubAllEnvs();
});

describe('quick start way 1: the key from the environment', () => {
  it('uses Astra when the caller names OpenAI without a model', async () => {
    const envKey = key();
    vi.stubEnv('OPENAI_API_KEY', envKey);
    const openai = script('openai', envKey, { whole: true, replies: [reply.text('Hello.')] });

    await tutor({ provider: 'openai' }).session('student-1').send(PROMPT);

    expect(openai.seen.map((s) => s.modelId)).toEqual(['gpt-6.3-astra']);
  });

  it("agent({ provider: 'anthropic' }) reads ANTHROPIC_API_KEY and runs on Anthropic's default text model", async () => {
    const envKey = key();
    vi.stubEnv('ANTHROPIC_API_KEY', envKey);
    const anthropic = script('anthropic', envKey, { whole: true, replies: [reply.text('From the environment key.')] });

    const first = await tutor({ provider: 'anthropic' }).session('student-1').send(PROMPT);

    expect(first.text).toBe('From the environment key.');
    expect(anthropic.seen.map((s) => s.modelId)).toEqual(['claude-sonnet-5-5']);
  });

  it('agent() with no provider runs on the provider whose key is set', async () => {
    const envKey = key();
    vi.stubEnv('ANTHROPIC_API_KEY', envKey);
    const anthropic = script('anthropic', envKey, { whole: true, replies: [reply.text('Detected from the key.')] });

    const first = await tutor({}).session('student-1').send(PROMPT);

    expect(first.text).toBe('Detected from the key.');
    expect(anthropic.seen.map((s) => s.modelId)).toEqual(['claude-sonnet-5-5']);
  });
});

describe('quick start way 2: provider, model and key in code', () => {
  it('agent({ provider, model, apiKey }) sends the inline key, with no key in the environment', async () => {
    const inlineKey = key();
    const openai = script('openai', inlineKey, { whole: true, replies: [reply.text('From the inline key.')] });

    const first = await tutor({ provider: 'openai', model: 'gpt-6.3-astra', apiKey: inlineKey }).session('student-1').send(PROMPT);

    expect(first.text).toBe('From the inline key.');
    expect(openai.seen.map((s) => s.modelId)).toEqual(['gpt-6.3-astra']);
  });

  it("an inline key wins over the provider's key in the environment", async () => {
    const inlineKey = key();
    vi.stubEnv('OPENAI_API_KEY', key()); // no script: a call on this key fails
    const openai = script('openai', inlineKey, { whole: true, replies: [reply.text('The inline key won.')] });

    const first = await tutor({ provider: 'openai', model: 'gpt-6.3-astra', apiKey: inlineKey }).session('student-1').send(PROMPT);

    expect(first.text).toBe('The inline key won.');
    expect(openai.seen).toHaveLength(1);
  });

  it("a 'provider:model' string names the provider and the model in one option", async () => {
    const inlineKey = key();
    const openai = script('openai', inlineKey, { whole: true, replies: [reply.text('From the model string.')] });

    const first = await tutor({ model: 'openai:gpt-6.3-astra', apiKey: inlineKey }).session('student-1').send(PROMPT);

    expect(first.text).toBe('From the model string.');
    expect(openai.seen.map((s) => s.modelId)).toEqual(['gpt-6.3-astra']);
  });
});

describe('quick start way 3: one default set with setDefaultProvider()', () => {
  it("agent() with no provider runs on the default's provider, model and key, with nothing in the environment", async () => {
    const defaultKey = key();
    setDefaultProvider({ provider: 'anthropic', model: 'claude-opus-5-5', apiKey: defaultKey });
    const anthropic = script('anthropic', defaultKey, { whole: true, replies: [reply.text('From the default.')] });

    const first = await tutor({}).session('student-1').send(PROMPT);

    expect(first.text).toBe('From the default.');
    expect(anthropic.seen.map((s) => s.modelId)).toEqual(['claude-opus-5-5']);
  });

  it("the default's key wins over the environment's for the same provider", async () => {
    const defaultKey = key();
    vi.stubEnv('ANTHROPIC_API_KEY', key()); // no script: a call on this key fails
    setDefaultProvider({ provider: 'anthropic', model: 'claude-opus-5-5', apiKey: defaultKey });
    const anthropic = script('anthropic', defaultKey, { whole: true, replies: [reply.text('The default key won.')] });

    const first = await tutor({}).session('student-1').send(PROMPT);

    expect(first.text).toBe('The default key won.');
    expect(anthropic.seen).toHaveLength(1);
  });

  it("an inline key wins over the default's", async () => {
    const inlineKey = key();
    setDefaultProvider({ provider: 'anthropic', model: 'claude-opus-5-5', apiKey: key() }); // no script for this key
    const anthropic = script('anthropic', inlineKey, { whole: true, replies: [reply.text('The inline key won.')] });

    const first = await tutor({ provider: 'anthropic', apiKey: inlineKey }).session('student-1').send(PROMPT);

    expect(first.text).toBe('The inline key won.');
    // A call that names its provider takes that provider's default model, not the default's.
    expect(anthropic.seen.map((s) => s.modelId)).toEqual(['claude-sonnet-5-5']);
  });
});
