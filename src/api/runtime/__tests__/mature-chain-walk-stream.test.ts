/**
 * @file mature-chain-walk-stream.test.ts
 * The fallback walk on streamText for mature calls: legs run as named when a
 * policy router picked the first model, the refusal record travels into the
 * nested walks so the policy chain's Claude leg is passed over, a standing
 * leg that cannot hold the request is replaced by the refill, resolved
 * provider/model reflect the actual serving leg, and a catalog first model
 * over its window is never streamed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { streamText } from '../../streamText.js';
import { buildPolicyAwareFallbackChain } from '../../generateText.js';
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
const LLAMA = 'meta-llama/llama-3.3-70b-instruct';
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

function finalChunk(text: string, modelId: string) {
  return {
    id: 'chunk-final',
    object: 'chat.completion.chunk',
    created: 1,
    modelId,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finishReason: 'stop' }],
    responseTextDelta: text,
    isFinal: true,
    usage: { promptTokens: 8, completionTokens: 2, totalTokens: 10 },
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
const failing = (err: Error) =>
  async function* () {
    throw err;
  };
const serving = (text: string, model: string) =>
  async function* () {
    yield finalChunk(text, model);
  };
/** The model of every stream actually opened, in order. */
const streamed = () => hoisted.generateCompletionStream.mock.calls.map((call) => call[0] as string);
/** The model of every attempt, a send or a pre-send skip, in order. */
const attempted = () => hoisted.resolveProvider.mock.calls.map((call) => call[1] as string);

async function drain(stream: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += chunk;
  return out;
}

function keys(...present: Array<(typeof ENV_KEYS)[number]>) {
  for (const k of ENV_KEYS) delete process.env[k];
  for (const k of present) process.env[k] = `test-${k}`;
}

describe('fallback walk on streamText', () => {
  let saved: Array<[string, string | undefined]>;
  beforeEach(() => {
    saved = ENV_KEYS.map((k) => [k, process.env[k]] as [string, string | undefined]);
    hoisted.generateCompletion.mockReset();
    hoisted.generateCompletionStream.mockReset();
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

  it('agent.stream: legs run as named with per-leg requestParams and expose serving model on fallback', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletionStream
      .mockImplementationOnce(failing(status(429)))
      .mockImplementationOnce(serving('from grok', GROK_OR));
    const a = agent({
      provider: 'openrouter',
      model: 'openai/gpt-6.3-astra',
      memory: false,
      policyTier: 'mature',
      router: new PolicyAwareRouter(createUncensoredModelCatalog()),
      tools: LOOKUP,
    });
    const stream = a.stream('hello');
    expect(await drain(stream.textStream)).toBe('from grok');
    expect(await stream.provider).toBe('openrouter');
    expect(await stream.model).toBe(GROK_OR);
    expect(streamed()).toEqual([MISTRAL, GROK_OR]);
    expect(hoisted.generateCompletionStream.mock.calls[0]?.[2]?.customModelParams).toEqual({
      provider: { zdr: true, only: ['Mistral'] },
    });
    expect(hoisted.generateCompletionStream.mock.calls[1]?.[2]?.customModelParams).toEqual({
      provider: { zdr: true },
      reasoning: { enabled: false },
    });
  });

  it('agent.stream: routerParams.contentIntent picks the first model and filters the fallback ladder alike', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletionStream
      .mockImplementationOnce(failing(status(503)))
      .mockImplementationOnce(serving('from grok', GROK_OR));
    const a = agent({
      provider: 'openrouter',
      model: 'openai/gpt-6.3-astra',
      memory: false,
      policyTier: 'mature',
      routerParams: { contentIntent: 'erotic' },
      router: new PolicyAwareRouter(createUncensoredModelCatalog()),
    });
    expect(await drain(a.stream('please continue').textStream)).toBe('from grok');
    expect(streamed()).toEqual([MISTRAL, GROK_OR]);
    expect(attempted()).not.toContain(LLAMA);
  });

  it('the refusal record travels into nested walks: the chain Claude leg is passed over', async () => {
    keys('OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY');
    hoisted.generateCompletionStream
      .mockImplementationOnce(failing(decline('content_filter')))
      .mockImplementationOnce(failing(status(503)))
      .mockImplementationOnce(failing(status(503)))
      .mockImplementationOnce(failing(status(503)))
      .mockImplementationOnce(failing(status(503)))
      .mockImplementationOnce(failing(status(503)))
      .mockImplementationOnce(serving('from the suffix', 'openai/gpt-6.3-astra'));
    const result = streamText({
      provider: 'openrouter',
      model: MISTRAL,
      prompt: 'hi',
      policyTier: 'mature',
      fallbackProviders: buildPolicyAwareFallbackChain('mature'),
    });
    expect(await drain(result.textStream)).toBe('from the suffix');
    expect(streamed()).toEqual([MISTRAL, GROK_OR, DEEPSEEK_V4, CYDONIA, DOLPHIN, 'gpt-6.3-astra', 'openai/gpt-6.3-astra']);
  });

  it('a standing leg that cannot hold a long stream request is replaced by the refill', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletionStream
      .mockImplementationOnce(failing(status(429)))
      .mockImplementationOnce(failing(decline('content_filter')))
      .mockImplementationOnce(serving('from deepseek', DEEPSEEK_V4));
    const result = streamText({ provider: 'anthropic', model: 'claude-sonnet-5-5', prompt: THREE_HUNDRED_K, policyTier: 'mature' });
    expect(await drain(result.textStream)).toBe('from deepseek');
    // mistral (262k) skipped pre-send -> owes 1 refill; grok declined -> owes 0; deepseek-v4 fills the refill.
    expect(streamed()).toEqual(['claude-sonnet-5-5', GROK_OR, DEEPSEEK_V4]);
    expect(attempted()).toContain(MISTRAL);
  });

  it("counts a leg's maxTokensHeadroom toward its window", async () => {
    keys('OPENROUTER_API_KEY');
    const chars = between(
      (n) => fitsDolphin({ messages: userTurn(n), maxTokens: 1_824 }),
      (n) => fitsDolphin({ messages: userTurn(n), maxTokens: 800 }),
    );
    expect(fitsDolphin({ messages: userTurn(chars), maxTokens: 800 })).toBe(true);
    expect(fitsDolphin({ messages: userTurn(chars), maxTokens: 1_824 })).toBe(false);
    hoisted.generateCompletionStream
      .mockImplementationOnce(failing(status(429)))
      .mockImplementationOnce(serving('from mistral', MISTRAL));
    const result = streamText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'x'.repeat(chars),
      maxTokens: 800,
      fallbackProviders: [
        { provider: 'openrouter', model: DOLPHIN, maxTokensHeadroom: 1_024 },
        { provider: 'openrouter', model: MISTRAL },
      ],
    });
    expect(await drain(result.textStream)).toBe('from mistral');
    expect(attempted()).toContain(DOLPHIN);
    expect(streamed()).toEqual(['gpt-5.5', MISTRAL]);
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
    hoisted.generateCompletionStream.mockImplementationOnce(serving('from dolphin', DOLPHIN));
    const result = streamText({
      provider: 'openrouter',
      model: DOLPHIN,
      prompt: 'x'.repeat(chars),
      policyTier: 'mature',
      customModelParams: override,
    });
    expect(await drain(result.textStream)).toBe('from dolphin');
    expect(streamed()).toEqual([DOLPHIN]);
  });

  it('toolMode auto: after the provider rejects native tools on a stream, the shim send is checked on its own', async () => {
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
    hoisted.generateCompletionStream
      .mockImplementationOnce(failing(new Error('No endpoints found that support tool use')))
      .mockImplementationOnce(serving('from grok', GROK_OR));
    const result = streamText({
      provider: 'openrouter',
      model: DOLPHIN,
      prompt: 'x'.repeat(chars),
      policyTier: 'private-adult',
      tools: LOOKUP,
      toolMode: 'auto',
    });
    expect(await drain(result.textStream)).toBe('from grok');
    expect(streamed()).toEqual([DOLPHIN, GROK_OR]);
    // The shim sends through generateCompletion; it never reached dolphin.
    expect(hoisted.generateCompletion).not.toHaveBeenCalled();
  });

  it('a pinned catalog first model over its window starts the walk without streaming', async () => {
    keys('OPENROUTER_API_KEY');
    hoisted.generateCompletionStream.mockImplementationOnce(serving('from mistral', MISTRAL));
    const result = streamText({ provider: 'openrouter', model: DOLPHIN, prompt: ONE_FIFTY_K, policyTier: 'mature' });
    expect(await drain(result.textStream)).toBe('from mistral');
    expect(streamed()).toEqual([MISTRAL]);
  });

  it('settles provider and model promises before yielding a first tool-call part (no deadlock on primary or fallback)', async () => {
    keys('OPENROUTER_API_KEY');
    const toolCallChunk = (modelId: string) =>
      async function* () {
        yield {
          id: 'chunk-tool',
          object: 'chat.completion.chunk',
          created: 1,
          modelId,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'lookup', arguments: '{}' },
                  },
                ],
              },
              finishReason: 'tool_calls',
            },
          ],
          isFinal: true,
          usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
        };
      };

    // Case 1: Primary emits tool-call first (before any text delta).
    hoisted.generateCompletionStream
      .mockImplementationOnce(toolCallChunk('gpt-5.5'))
      .mockImplementationOnce(serving('done after tool', 'gpt-5.5'));
    const primaryStream = streamText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'check status',
      tools: LOOKUP,
      maxSteps: 2,
    });
    let seenOnPrimaryToolCall: [string, string] | undefined;
    for await (const part of primaryStream.fullStream) {
      if (part.type === 'tool-call' && !seenOnPrimaryToolCall) {
        // Awaiting provider/model inside the first tool-call handler must resolve immediately, never deadlock.
        seenOnPrimaryToolCall = [await primaryStream.provider, await primaryStream.model];
      }
    }
    expect(seenOnPrimaryToolCall).toEqual(['openai', 'gpt-5.5']);

    // Case 2: Primary fails pre-output, fallback leg emits tool-call first.
    hoisted.generateCompletionStream
      .mockImplementationOnce(failing(status(429)))
      .mockImplementationOnce(toolCallChunk(MISTRAL))
      .mockImplementationOnce(serving('fallback done', MISTRAL));
    const fallbackStream = streamText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'check status',
      policyTier: 'mature',
      tools: LOOKUP,
      maxSteps: 2,
    });
    let seenOnFallbackToolCall: [string, string] | undefined;
    for await (const part of fallbackStream.fullStream) {
      if (part.type === 'tool-call' && !seenOnFallbackToolCall) {
        seenOnFallbackToolCall = [await fallbackStream.provider, await fallbackStream.model];
      }
    }
    expect(seenOnFallbackToolCall).toEqual(['openrouter', MISTRAL]);
  });
});
