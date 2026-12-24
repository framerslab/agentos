/**
 * @fileoverview Request-shape tests for `options.effort` on OpenRouter.
 *
 * OpenRouter takes reasoning depth in a unified `reasoning` object on Chat
 * Completions (`reasoning: { effort }`, values `max`, `xhigh`, `high`,
 * `medium`, `low`, `minimal`, `none`), and maps a level the model does not
 * support to the nearest one it does:
 * https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
 *
 * The provider sends it for OpenAI reasoning slugs (`openai/o*`,
 * `openai/gpt-5*`, `openai/gpt-6*`), on the non-streaming and the streaming
 * builder alike; a caller's own `customModelParams.reasoning` wins; other
 * slugs keep their request unchanged.
 *
 * Requests are stubbed at the makeApiRequest seam, so nothing reaches the
 * network.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Readable } from 'node:stream';
import { OpenRouterProvider, openRouterSupportsReasoningDisable } from '../OpenRouterProvider';
import type { ChatMessage } from '../../IProvider';

type ApiCall = [
  endpoint: string,
  method: string,
  timeout: number | undefined,
  payload: Record<string, unknown> | undefined,
  isStream: boolean | undefined,
];

function chatBody(model: string) {
  return {
    id: 'gen-1',
    object: 'chat.completion',
    created: 1,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
  };
}

async function makeProvider(model: string, contextLength?: number | null): Promise<{
  provider: OpenRouterProvider;
  calls: () => ApiCall[];
}> {
  const provider = new OpenRouterProvider();
  const seam = provider as unknown as {
    makeApiRequest: (
      endpoint: string,
      method: string,
      timeout?: number,
      payload?: Record<string, unknown>,
      isStream?: boolean,
    ) => Promise<unknown>;
  };
  const spy = vi
    .spyOn(seam, 'makeApiRequest')
    .mockImplementation(async (endpoint, _method, _timeout, _payload, isStream) => {
      if (endpoint === '/models') {
        return { data: contextLength === undefined ? [] : [{ id: model, name: model, context_length: contextLength, pricing: {} }] };
      }
      if (isStream) return Readable.from(['data: [DONE]\n\n']);
      return chatBody(model);
    });
  await provider.initialize({ apiKey: 'sk-or-test' });
  return { provider, calls: () => spy.mock.calls as unknown as ApiCall[] };
}

function lastChatPayload(calls: ApiCall[]): Record<string, unknown> {
  const chat = calls.filter((c) => c[0] === '/chat/completions').at(-1);
  expect(chat).toBeDefined();
  return chat![3] as Record<string, unknown>;
}

const messages: ChatMessage[] = [
  { role: 'system', content: 'You write code.' },
  { role: 'user', content: 'Plan the change.' },
];

const tools = [
  {
    type: 'function' as const,
    function: {
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
];

async function sendCompletion(model: string, options: Record<string, unknown>) {
  const { provider, calls } = await makeProvider(model);
  await provider.generateCompletion(model, messages, options);
  return lastChatPayload(calls());
}

async function sendStream(model: string, options: Record<string, unknown>) {
  const { provider, calls } = await makeProvider(model);
  for await (const _chunk of provider.generateCompletionStream(model, messages, options)) {
    // drain
  }
  return lastChatPayload(calls());
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('OpenRouter options.effort', () => {
  it.each([
    ['openai/gpt-6.3-astra', null, 1_050_000],
    ['openai/gpt-6.3-astra-healthcare', 128_000, 128_000],
  ] as const)('lists %s with tools, JSON mode and the gateway context limit when supplied', async (model, limit, expected) => {
    const { provider } = await makeProvider(model, limit);
    expect(await provider.listAvailableModels({ capability: 'tool_use' })).toMatchObject([{
      modelId: model,
      capabilities: expect.arrayContaining(['chat', 'tool_use', 'json_mode']),
      contextWindowSize: expected,
    }]);
  });

  it('sends reasoning.effort on a tool-bearing call to an OpenAI reasoning slug', async () => {
    const payload = await sendCompletion('openai/gpt-6.3-astra', { effort: 'xhigh', tools });
    expect(payload.reasoning).toEqual({ effort: 'xhigh' });
    expect(payload.tools).toEqual(tools);
  });

  it('sends reasoning.effort on the streaming builder too', async () => {
    const payload = await sendStream('openai/gpt-6.3-astra', { effort: 'low', tools });
    expect(payload.reasoning).toEqual({ effort: 'low' });
  });

  it.each(['openai/gpt-6.3-astra', 'openai/gpt-6.3-astra-healthcare', 'openai/gpt-6.2-sol', 'openai/gpt-6-luna'])('omits unsupported controls and keeps tools for %s', async (model) => {
    for (const send of [sendCompletion, sendStream]) {
      const payload = await send(model, {
        effort: 'low',
        maxTokens: 64,
        temperature: 0.3,
        topP: 0.8,
        stopSequences: ['END'],
        frequencyPenalty: 0.4,
        presencePenalty: 0.2,
        customModelParams: { n: 2 },
        tools,
      });

      expect(payload).toMatchObject({ model, max_tokens: 64, reasoning: { effort: 'low' }, tools });
      for (const field of ['temperature', 'top_p', 'stop', 'n', 'frequency_penalty', 'presence_penalty']) {
        expect(payload).not.toHaveProperty(field);
      }
    }
  });

  // OpenRouter routes a strict schema only to hosts that take every parameter sent, and answers 404 when none does.
  it('sends openai/gpt-6-luna a strict schema with no sampling setting beside it', async () => {
    const responseFormat = {
      type: 'json_schema',
      json_schema: { name: 'person', strict: true, schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
    };
    for (const send of [sendCompletion, sendStream]) {
      const payload = await send('openai/gpt-6-luna', { temperature: 0, topP: 0.9, stopSequences: ['END'], responseFormat });
      expect(payload).toMatchObject({ response_format: responseFormat, provider: { require_parameters: true } });
      for (const field of ['temperature', 'top_p', 'stop']) expect(payload).not.toHaveProperty(field);
    }
  });

  it('filters sampling controls using the final OpenRouter model, including aliases', async () => {
    const payload = await sendStream('openai/gpt-4o', {
      temperature: 0.3,
      customModelParams: { model: '~openai/gpt-6.3-astra-healthcare', top_p: 0.8 },
    });
    expect(payload).not.toHaveProperty('temperature');
    expect(payload).not.toHaveProperty('top_p');
    const legacy = await sendCompletion('openai/gpt-6.3-astra', {
      temperature: 0.3,
      customModelParams: { model: 'openai/gpt-4o' },
    });
    expect(legacy.temperature).toBe(0.3);
  });

  it('passes every agentos level through unchanged (OpenRouter maps to the nearest supported level)', async () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      const payload = await sendCompletion('openai/gpt-6.3-astra', { effort });
      expect(payload.reasoning).toEqual({ effort });
    }
  });

  it('covers the o-series and GPT-5 slugs', async () => {
    expect((await sendCompletion('openai/o3', { effort: 'high' })).reasoning).toEqual({ effort: 'high' });
    expect((await sendCompletion('openai/gpt-5.6-sol', { effort: 'medium' })).reasoning).toEqual({
      effort: 'medium',
    });
  });

  it("leaves a caller's customModelParams.reasoning in charge", async () => {
    const payload = await sendCompletion('openai/gpt-6.3-astra', {
      effort: 'low',
      customModelParams: { reasoning: { effort: 'high', exclude: true } },
    });
    expect(payload.reasoning).toEqual({ effort: 'high', exclude: true });
  });

  // OpenRouter's chat reference: `reasoning_effort` is "Shorthand for setting
  // reasoning effort. Equivalent to setting reasoning.effort. Cannot be used
  // simultaneously with reasoning.effort if they differ."
  // https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion
  it("sends no reasoning object beside a caller's customModelParams.reasoning_effort", async () => {
    for (const send of [sendCompletion, sendStream]) {
      const payload = await send('openai/gpt-6.3-astra', {
        effort: 'low',
        customModelParams: { reasoning_effort: 'high' },
      });
      expect(payload.reasoning_effort).toBe('high');
      expect('reasoning' in payload).toBe(false);
    }
  });

  it('decides on the model customModelParams.model puts on the wire', async () => {
    const toClaude = await sendCompletion('openai/o3', {
      effort: 'high',
      customModelParams: { model: 'anthropic/claude-sonnet-4-6' },
    });
    expect(toClaude.model).toBe('anthropic/claude-sonnet-4-6');
    expect('reasoning' in toClaude).toBe(false);

    const toO3 = await sendStream('anthropic/claude-sonnet-4-6', {
      effort: 'high',
      customModelParams: { model: 'openai/o3' },
    });
    expect(toO3.model).toBe('openai/o3');
    expect(toO3.reasoning).toEqual({ effort: 'high' });
  });

  it('omits reasoning when effort is unset or not an agentos level', async () => {
    expect('reasoning' in (await sendCompletion('openai/gpt-6.3-astra', {}))).toBe(false);
    expect('reasoning' in (await sendCompletion('openai/gpt-6.3-astra', { effort: 'ultra' }))).toBe(false);
  });

  it('keeps the request unchanged for slugs outside the OpenAI reasoning families', async () => {
    for (const model of ['anthropic/claude-sonnet-4-6', 'openai/gpt-4o', 'meta-llama/llama-3.3-70b-instruct']) {
      expect('reasoning' in (await sendCompletion(model, { effort: 'high' }))).toBe(false);
    }
  });
});

describe('OpenRouter options.thinking: false on hybrid reasoning slugs', () => {
  it('identifies supported hybrid reasoning slugs and excludes always-reasoning slugs', () => {
    expect(openRouterSupportsReasoningDisable('deepseek/deepseek-v4-pro-0813')).toBe(true);
    expect(openRouterSupportsReasoningDisable('deepseek/deepseek-v3.2')).toBe(true);
    expect(openRouterSupportsReasoningDisable('x-ai/grok-4.20')).toBe(true);
    expect(openRouterSupportsReasoningDisable('x-ai/grok-4.20:free')).toBe(true);

    expect(openRouterSupportsReasoningDisable('x-ai/grok-4.7')).toBe(false);
    expect(openRouterSupportsReasoningDisable('z-ai/glm-5.4')).toBe(false);
    expect(openRouterSupportsReasoningDisable('mistralai/mistral-large-2512')).toBe(false);
  });

  it.each([
    'deepseek/deepseek-v4-pro-0813',
    'deepseek/deepseek-v3.2',
    'x-ai/grok-4.20',
  ])('sends reasoning: { enabled: false } on %s when thinking is false (completion and stream)', async (model) => {
    for (const send of [sendCompletion, sendStream]) {
      const payload = await send(model, { thinking: false });
      expect(payload.reasoning).toEqual({ enabled: false });
    }
  });

  it.each(['x-ai/grok-4.7', 'z-ai/glm-5.4'])(
    'never sends reasoning: { enabled: false } to %s even when thinking is false',
    async (model) => {
      for (const send of [sendCompletion, sendStream]) {
        const payload = await send(model, { thinking: false });
        expect('reasoning' in payload).toBe(false);
      }
    },
  );

  it('respects caller customModelParams.reasoning and reasoning_effort overrides', async () => {
    for (const send of [sendCompletion, sendStream]) {
      const withReasoning = await send('deepseek/deepseek-v4-pro-0813', {
        thinking: false,
        customModelParams: { reasoning: { effort: 'low' } },
      });
      expect(withReasoning.reasoning).toEqual({ effort: 'low' });

      const withEffort = await send('x-ai/grok-4.20', {
        thinking: false,
        customModelParams: { reasoning_effort: 'minimal' },
      });
      expect(withEffort.reasoning_effort).toBe('minimal');
      expect('reasoning' in withEffort).toBe(false);
    }
  });

  it('preserves customModelParams.provider alongside reasoning: { enabled: false }', async () => {
    for (const send of [sendCompletion, sendStream]) {
      const payload = await send('deepseek/deepseek-v4-pro-0813', {
        thinking: false,
        customModelParams: { provider: { zdr: true, only: ['DeepSeek'] } },
      });
      expect(payload.provider).toEqual({ zdr: true, only: ['DeepSeek'] });
      expect(payload.reasoning).toEqual({ enabled: false });
    }
  });
});
