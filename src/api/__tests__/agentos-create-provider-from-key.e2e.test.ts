/**
 * @file agentos-create-provider-from-key.e2e.test.ts
 * `AgentOS.create()` takes its default provider from whichever supported provider key the environment holds. The
 * README's GMI example is followed as written, `AgentOS.create({ personas: BUILT_IN_PERSONAS })` and a turn for
 * `v_researcher`, with only `ANTHROPIC_API_KEY` set: the turn runs on Anthropic and its default model. The order the
 * factory ranks the providers in is pinned on the configuration it builds. The provider classes are stubbed at their
 * module boundary; the factory, the provider manager, the GMI manager and the GMI turn are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ streamed: [] as Array<{ providerId: string; modelId: string }> }));

/** A provider stub that records each streamed call and takes its default model from its entry's config. */
const stubProvider = vi.hoisted(() => (providerId: string) =>
  class StubProvider {
    readonly providerId = providerId;
    isInitialized = false;
    defaultModelId?: string;
    async initialize(config: { defaultModelId?: string }) {
      this.defaultModelId = config.defaultModelId;
      this.isInitialized = true;
    }
    async generateCompletion() {
      return { choices: [{ message: { role: 'assistant', content: 'ok' }, finishReason: 'stop' }], responseText: 'ok' };
    }
    async *generateCompletionStream(modelId: string) {
      calls.streamed.push({ providerId, modelId });
      yield { responseTextDelta: `Served by ${providerId}.` };
      yield { isFinal: true, choices: [{ message: { role: 'assistant', content: `Served by ${providerId}.` }, finishReason: 'stop' }] };
    }
    async generateEmbeddings() { return { embeddings: [] }; }
    async listAvailableModels() { return []; }
    async getModelInfo() { return undefined; }
    async checkHealth() { return { isHealthy: true }; }
    async shutdown() {}
  },
);

// The root barrel this file imports reads the modules' other exports too, so they are kept.
vi.mock('../../core/llm/providers/implementations/AnthropicProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/llm/providers/implementations/AnthropicProvider')>()),
  AnthropicProvider: stubProvider('anthropic'),
}));
vi.mock('../../core/llm/providers/implementations/GeminiProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/llm/providers/implementations/GeminiProvider')>()),
  GeminiProvider: stubProvider('gemini'),
}));
// The factory always configures Ollama (OLLAMA_BASE_URL falls back to http://localhost:11434); the stub keeps the
// test off the network and records a turn that lands there.
vi.mock('../../core/llm/providers/implementations/OllamaProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/llm/providers/implementations/OllamaProvider')>()),
  OllamaProvider: stubProvider('ollama'),
}));

import { AgentOS, AgentOSResponseChunkType, BUILT_IN_PERSONAS } from '../../index';
import { createAgentOSConfig, FACTORY_PROVIDER_ORDER } from '../../core/config/AgentOSConfig';

/** Every provider variable the factory reads, cleared so only what a test sets is configured. */
const PROVIDER_VARIABLES = [
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'REQUESTY_API_KEY', 'MINIMAX_API_KEY',
  'GEMINI_API_KEY', 'GROQ_API_KEY', 'TOGETHER_API_KEY', 'MISTRAL_API_KEY', 'XAI_API_KEY', 'VENICE_API_KEY', 'BF16_API_KEY', 'OPPER_API_KEY', 'VOIGHT_API_KEY', 'OLLAMA_BASE_URL',
];

function onlyEnv(values: Record<string, string>): void {
  for (const name of PROVIDER_VARIABLES) vi.stubEnv(name, values[name] ?? '');
}

let booted: AgentOS | undefined;

beforeEach(() => {
  calls.streamed.length = 0;
  booted = undefined;
  vi.stubEnv('ENABLE_UTILITY_AI', 'false');
});

afterEach(async () => {
  if (booted) await booted.shutdown();
  vi.unstubAllEnvs();
});

describe('AgentOS.create() with only ANTHROPIC_API_KEY set', () => {
  it("runs the README's GMI example on Anthropic and its default model", async () => {
    onlyEnv({ ANTHROPIC_API_KEY: 'sk-ant-readme-test' });

    booted = await AgentOS.create({ personas: BUILT_IN_PERSONAS });
    let text = '';
    const errors: any[] = [];
    for await (const chunk of booted.processRequest({
      userId: 'user-42', sessionId: 'research-q1', selectedPersonaId: 'v_researcher',
      textInput: 'Summarize the open incidents from this week.',
    })) {
      if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA) text += (chunk as any).textDelta;
      if (chunk.type === AgentOSResponseChunkType.ERROR) errors.push(chunk);
    }

    expect(errors, errors.map((e) => `${e.code}: ${e.message}`).join('\n')).toEqual([]);
    expect(calls.streamed[0]).toEqual({ providerId: 'anthropic', modelId: 'claude-sonnet-5-5' });
    expect(calls.streamed.map((call) => call.providerId).filter((id) => id !== 'anthropic')).toEqual([]);
    expect(text).toContain('Served by anthropic.');
  });
});

describe('the order the factory ranks providers in', () => {
  async function defaultsFor(values: Record<string, string>) {
    onlyEnv(values);
    const config = await createAgentOSConfig();
    return {
      order: config.modelProviderManagerConfig.providers.map((entry) => entry.providerId),
      defaultEntry: config.modelProviderManagerConfig.providers.filter((entry) => entry.isDefault).map((entry) => entry.providerId),
      gmi: config.gmiManagerConfig.defaultGMIBaseConfigDefaults,
    };
  }

  it('lists every configured provider in the documented order, the first one the only default', async () => {
    const all = await defaultsFor({
      OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k', OPENROUTER_API_KEY: 'k', REQUESTY_API_KEY: 'k', MINIMAX_API_KEY: 'k',
      GEMINI_API_KEY: 'k', GROQ_API_KEY: 'k', TOGETHER_API_KEY: 'k', MISTRAL_API_KEY: 'k', XAI_API_KEY: 'k', VENICE_API_KEY: 'k', BF16_API_KEY: 'k', OPPER_API_KEY: 'k', VOIGHT_API_KEY: 'k',
      OLLAMA_BASE_URL: 'http://ollama.internal:11434',
    });
    expect(all.order).toEqual([...FACTORY_PROVIDER_ORDER]);
    expect(all.defaultEntry).toEqual(['openai']);
  });

  it.each([
    ['GEMINI_API_KEY', 'gemini', 'gemini-3.8-flash'],
    ['GROQ_API_KEY', 'groq', 'llama-3.3-70b-versatile'],
    ['TOGETHER_API_KEY', 'together', 'meta-llama/Llama-3.3-70B-Instruct-Turbo'],
    ['MISTRAL_API_KEY', 'mistral', 'mistral-large-latest'],
    ['XAI_API_KEY', 'xai', 'grok-4.20-0309-non-reasoning'],
    ['VENICE_API_KEY', 'venice', 'z-ai-glm-5-3-flash'],
    ['BF16_API_KEY', 'bf16', 'deepseek/deepseek-v4.1-flash-uncensored'],
    ['OPPER_API_KEY', 'opper', 'gpt-6.2-sol'],
    ['VOIGHT_API_KEY', 'voight', 'z-ai/glm-5.4'],
  ] as const)('makes the provider of a lone %s the default, on its default model', async (variable, providerId, modelId) => {
    const { defaultEntry, gmi } = await defaultsFor({ [variable]: 'k' });
    expect(defaultEntry).toEqual([providerId]);
    expect(gmi).toEqual({ defaultLlmProviderId: providerId, defaultLlmModelId: modelId });
  });

  it('ranks Anthropic ahead of Gemini when both keys are set', async () => {
    const { defaultEntry } = await defaultsFor({ ANTHROPIC_API_KEY: 'k', GEMINI_API_KEY: 'k' });
    expect(defaultEntry).toEqual(['anthropic']);
  });

  it("keeps the default an environment had before Opper's key was read", async () => {
    const { defaultEntry, order } = await defaultsFor({ BF16_API_KEY: 'k', OPPER_API_KEY: 'k' });
    expect(defaultEntry).toEqual(['bf16']);
    expect(order).toEqual(['bf16', 'opper', 'ollama']);
  });

  it("keeps the default an environment had before Voight's key was read", async () => {
    const { defaultEntry, order } = await defaultsFor({ OPPER_API_KEY: 'k', VOIGHT_API_KEY: 'k' });
    expect(defaultEntry).toEqual(['opper']);
    expect(order).toEqual(['opper', 'voight', 'ollama']);
  });

  it('keeps OpenAI the default when its key is set beside Anthropic', async () => {
    const { defaultEntry } = await defaultsFor({ OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k' });
    expect(defaultEntry).toEqual(['openai']);
  });

  it('keeps an Ollama URL the host set the default ahead of an Anthropic key', async () => {
    const { defaultEntry, order } = await defaultsFor({ ANTHROPIC_API_KEY: 'k', OLLAMA_BASE_URL: 'http://ollama.internal:11434' });
    expect(defaultEntry).toEqual(['ollama']);
    expect(order).toEqual(['ollama', 'anthropic']);
  });

  it('ranks Ollama by the environment the factory read, not one changed while it builds', async () => {
    onlyEnv({ ANTHROPIC_API_KEY: 'k', OLLAMA_BASE_URL: 'http://ollama.internal:11434' });
    const pending = createAgentOSConfig();
    // The factory read the environment when it was called; the host restores its own before awaiting it.
    vi.stubEnv('OLLAMA_BASE_URL', '');
    const config = await pending;

    expect(config.modelProviderManagerConfig.providers.map((entry) => entry.providerId)).toEqual(['ollama', 'anthropic']);
  });

  it('ranks the filled-in localhost Ollama URL after an Anthropic key', async () => {
    const { order } = await defaultsFor({ ANTHROPIC_API_KEY: 'k' });
    expect(order).toEqual(['anthropic', 'ollama']);
  });
});
