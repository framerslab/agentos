/**
 * @file policy-router-omit-tools.test.ts
 * Provider-boundary integration tests verifying that when PolicyAwareRouter
 * selects a non-tool_use explicit uncensored model with `metadata.omitTools`,
 * generateText(), streamText(), and CompletionGateway strip tool schemas (and
 * toolChoice on the gateway) before reaching the provider, while unmarked
 * tool-capable routes still forward their tools.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const generateCompletion = vi.fn();
  const generateCompletionStream = vi.fn();
  const getProvider = vi.fn(() => ({ generateCompletion, generateCompletionStream }));
  const getModelInfo = vi.fn(async (modelId: string, providerId: string) => ({
    modelId,
    providerId,
    contextWindowSize: 64_000,
    capabilities: ['chat', 'tool_use'],
  }));
  const createProviderManager = vi.fn(async () => ({ getProvider, getModelInfo }));
  const resolveModelOption = vi.fn((o: { provider?: string; model?: string }) => ({
    providerId: o?.provider ?? 'openai',
    modelId: o?.model ?? 'gpt-5.5',
  }));
  const resolveProvider = vi.fn((providerId?: string, modelId?: string) => ({
    providerId: providerId ?? 'openai',
    modelId: modelId ?? 'gpt-5.5',
    apiKey: 'test-key',
  }));
  return {
    generateCompletion,
    generateCompletionStream,
    getProvider,
    getModelInfo,
    createProviderManager,
    resolveModelOption,
    resolveProvider,
  };
});

vi.mock('../../model.js', () => ({
  resolveModelOption: hoisted.resolveModelOption,
  resolveProvider: hoisted.resolveProvider,
  createProviderManager: hoisted.createProviderManager,
}));

import { generateText } from '../../generateText.js';
import { streamText } from '../../streamText.js';
import { createCompletionGateway } from '../completionGateway.js';
import { PolicyAwareRouter } from '../../../core/llm/routing/PolicyAwareRouter.js';
import { createUncensoredModelCatalog } from '../../../core/llm/routing/UncensoredModelCatalog.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';

const MAGNUM = 'anthracite-org/magnum-v4-72b';
const LLAMA = 'meta-llama/llama-3.3-70b-instruct';

const LOOKUP_TOOLS = {
  lookup: {
    description: 'Looks up a scene detail',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ found: true }),
  },
};

function okResponse(modelId: string, text = 'in-character reply') {
  return {
    modelId,
    usage: { promptTokens: 5, completionTokens: 4, totalTokens: 9 },
    choices: [{ message: { role: 'assistant', content: text }, finishReason: 'stop' }],
  };
}

function streamResponse(modelId: string, text = 'in-character stream') {
  return async function* () {
    yield {
      id: 'chunk-final',
      object: 'chat.completion.chunk',
      created: 1,
      modelId,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finishReason: 'stop' }],
      responseTextDelta: text,
      isFinal: true,
      usage: { promptTokens: 5, completionTokens: 4, totalTokens: 9 },
    };
  };
}

describe('PolicyAwareRouter omitTools provider boundary', () => {
  const savedOpenRouterKey = process.env.OPENROUTER_API_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    globalLLMProviderHealth.reset();
    process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
  });

  afterEach(() => {
    if (savedOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = savedOpenRouterKey;
  });

  it('strips tool schemas at the provider boundary in generateText when omitTools is set, and keeps tools on unmarked routes', async () => {
    const catalog = createUncensoredModelCatalog();
    const router = new PolicyAwareRouter(catalog);

    hoisted.generateCompletion.mockResolvedValueOnce(okResponse(MAGNUM));
    await generateText({
      model: 'openai:gpt-5.5',
      prompt: 'continue the scene',
      policyTier: 'private-adult',
      router,
      tools: LOOKUP_TOOLS,
      toolChoice: 'auto',
    });

    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(1);
    const [privateModel, , privateOpts] = hoisted.generateCompletion.mock.calls[0];
    expect(privateModel).toBe(MAGNUM);
    expect(privateOpts?.tools).toBeUndefined();
    expect(privateOpts?.toolChoice).toBeUndefined();

    hoisted.generateCompletion.mockResolvedValueOnce(okResponse(LLAMA));
    await generateText({
      model: 'openai:gpt-5.5',
      prompt: 'check the room',
      policyTier: 'mature',
      router,
      tools: LOOKUP_TOOLS,
    });

    expect(hoisted.generateCompletion).toHaveBeenCalledTimes(2);
    const [matureModel, , matureOpts] = hoisted.generateCompletion.mock.calls[1];
    expect(matureModel).toBe(LLAMA);
    expect(matureOpts?.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ function: expect.objectContaining({ name: 'lookup' }) })]),
    );
  });

  it('strips tool schemas at the provider boundary in streamText when omitTools is set', async () => {
    const catalog = createUncensoredModelCatalog();
    const router = new PolicyAwareRouter(catalog);

    hoisted.generateCompletionStream.mockImplementationOnce(streamResponse(MAGNUM));
    const result = streamText({
      model: 'openai:gpt-5.5',
      prompt: 'continue the scene',
      policyTier: 'private-adult',
      router,
      tools: LOOKUP_TOOLS,
    });
    for await (const _chunk of result.textStream) {
      // drain stream so request executes
    }
    const text = await result.text;

    expect(text).toBe('in-character stream');
    expect(hoisted.generateCompletionStream).toHaveBeenCalledTimes(1);
    const [streamModel, , streamOpts] = hoisted.generateCompletionStream.mock.calls[0];
    expect(streamModel).toBe(MAGNUM);
    expect(streamOpts?.tools).toBeUndefined();
  });

  it('carries omitTools through CompletionGateway and clears both tools and toolChoice on marked hops only', async () => {
    const catalog = createUncensoredModelCatalog();
    const router = new PolicyAwareRouter(catalog);
    const gateway = createCompletionGateway();

    const gatewayTools = [{ type: 'function', function: { name: 'lookup', description: 'Lookup', parameters: { type: 'object' } } }];

    const privateHop = await gateway.resolve({
      providerId: 'openai',
      modelId: 'gpt-5.5',
      messages: [{ role: 'user', content: 'continue' }],
      policyTier: 'private-adult',
      router,
      tools: gatewayTools,
    });
    expect(privateHop?.modelId).toBe(MAGNUM);
    expect(privateHop?.omitTools).toBe(true);

    hoisted.generateCompletionStream.mockImplementationOnce(streamResponse(MAGNUM));
    const privateAttempt = gateway.stream(
      privateHop!,
      [{ role: 'user', content: 'continue' }],
      { tools: gatewayTools, toolChoice: 'auto' },
    );
    for await (const _chunk of privateAttempt) {
      // drain
    }
    const [, , privateCallOpts] = hoisted.generateCompletionStream.mock.calls[0];
    expect(privateCallOpts?.tools).toBeUndefined();
    expect(privateCallOpts?.toolChoice).toBeUndefined();

    const matureHop = await gateway.resolve({
      providerId: 'openai',
      modelId: 'gpt-5.5',
      messages: [{ role: 'user', content: 'check' }],
      policyTier: 'mature',
      router,
      tools: gatewayTools,
    });
    expect(matureHop?.modelId).toBe(LLAMA);
    expect(matureHop?.omitTools).toBeUndefined();

    hoisted.generateCompletionStream.mockImplementationOnce(streamResponse(LLAMA));
    const matureAttempt = gateway.stream(
      matureHop!,
      [{ role: 'user', content: 'check' }],
      { tools: gatewayTools, toolChoice: 'auto' },
    );
    for await (const _chunk of matureAttempt) {
      // drain
    }
    const [, , matureCallOpts] = hoisted.generateCompletionStream.mock.calls[1];
    expect(matureCallOpts?.tools).toEqual(gatewayTools);
    expect(matureCallOpts?.toolChoice).toBe('auto');
  });
});
