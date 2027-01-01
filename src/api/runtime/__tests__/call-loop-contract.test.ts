/**
 * @file call-loop-contract.test.ts
 * One call made through `generateText()` and through `streamText()` is the same call: the provider gets the same request
 * options from each, natively and in prompt tool mode, a router is asked the same and obeyed the same way, the model
 * reads the same back about each tool call, and the generation hooks are told the same about each step. A difference
 * between the paths fails here; one that is meant is written down in the test that covers it.
 *
 * Runs the real loops and model resolution. Only the provider manager is faked: it records each request, asks for the
 * scripted tool calls first when there are any (as native calls, or as `<tool_call>` text when the request carries no
 * tools, which is prompt tool mode), and then answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Options = Record<string, unknown>;

const hoisted = vi.hoisted(() => {
  type Turn = { role: string; content: unknown };
  const sent: Array<{ stream: boolean; modelId: string; options: Record<string, unknown>; messages: Turn[] }> = [];
  /** The calls the first round asks for and the reply that ends the loop. */
  const script: { toolCalls: Array<[name: string, args: string]>; text: string; finishReason: string } = {
    toolCalls: [], text: 'Answered.', finishReason: 'stop',
  };
  const usage = { promptTokens: 5, completionTokens: 2, totalTokens: 7 };
  const reply = (modelId: string, object: string, messages: Turn[], options: Record<string, unknown>) => {
    // The tool block of prompt mode names `<tool_response>` in its instructions, a system message: only a user turn holds one.
    const told = (message: Turn) => message.role === 'tool' || (message.role === 'user' && typeof message.content === 'string' && message.content.includes('<tool_response>'));
    const asks = script.toolCalls.length > 0 && !messages.some(told);
    const written = script.toolCalls.map(([name, args]) => `<tool_call>{"name":"${name}","arguments":${args}}</tool_call>`).join('\n');
    const message = asks && options.tools === undefined
      ? { role: 'assistant', content: written }
      : asks
      ? {
          role: 'assistant',
          content: null,
          tool_calls: script.toolCalls.map(([name, args], n) => ({ id: `call-${n}`, type: 'function', function: { name, arguments: args } })),
        }
      : { role: 'assistant', content: script.text };
    const finishReason = asks && options.tools !== undefined ? 'tool_calls' : script.finishReason;
    return { id: 'reply', object, created: 1, modelId, usage, choices: [{ index: 0, message, finishReason }] };
  };
  const createProviderManager = vi.fn(async () => ({
    getProvider: () => ({
      generateCompletion: async (modelId: string, messages: Turn[], options: Record<string, unknown>) => {
        sent.push({ stream: false, modelId, options, messages: [...messages] });
        return reply(modelId, 'chat.completion', messages, options);
      },
      async *generateCompletionStream(modelId: string, messages: Turn[], options: Record<string, unknown>) {
        sent.push({ stream: true, modelId, options, messages: [...messages] });
        const answer = reply(modelId, 'chat.completion.chunk', messages, options);
        const text = answer.choices[0].message.content;
        yield { ...answer, ...(text ? { responseTextDelta: text } : {}), isFinal: true };
      },
    }),
  }));
  return { sent, script, createProviderManager };
});

vi.mock('../../model.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../model.js')>()),
  createProviderManager: hoisted.createProviderManager,
}));

import { generateText, type GenerateTextOptions, type ToolCallHookInfo } from '../../generateText.js';
import { setGlobalLlmObserver, type LlmUsageEvent } from '../../observers.js';
import { streamText } from '../../streamText.js';
import type { ITool, ToolExecutionContext } from '../../../core/tools/ITool.js';
import { runBudgetOf, SpendBudget } from '../spendBudget.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';
import { routeCall } from '../callRoute.js';
import { toolCallOutcome, toolTextMask } from '../runToolCall.js';
import { stepProviderOptions } from '../stepRequest.js';

const signal = new AbortController().signal;
const FORCED = { type: 'function', function: { name: 'lookup' } };

/** A call that sets every option a provider request carries. */
const CALL = {
  provider: 'openai',
  model: 'gpt-4.1',
  prompt: 'Hello?',
  fallbackProviders: [],
  tools: {
    lookup: {
      description: 'Looks a word up.',
      parameters: { type: 'object', properties: { word: { type: 'string' } } },
      execute: async () => ({ success: true, output: 'found' }),
    },
  },
  toolChoice: FORCED,
  temperature: 0.2,
  maxTokens: 300,
  topP: 0.9,
  frequencyPenalty: 0.1,
  presencePenalty: 0.2,
  thinking: false,
  effort: 'low',
  cache: false,
  sessionId: 'session-1',
  promptCacheKey: 'auto',
  promptCacheRetention: '24h',
  serviceTier: 'flex',
  store: false,
  requestTimeout: 1234,
  maxAttempts: 2,
  cacheDiagnostics: { previousMessageId: 'msg-before' },
  customModelParams: { user: 'person-1' },
  abortSignal: signal,
} as unknown as GenerateTextOptions;

/** What the provider gets for each of those, on every path. */
const SENT: Options = {
  temperature: 0.2,
  maxTokens: 300,
  topP: 0.9,
  frequencyPenalty: 0.1,
  presencePenalty: 0.2,
  thinking: false,
  effort: 'low',
  cache: false,
  sessionId: 'session-1',
  promptCacheKey: 'auto',
  promptCacheSessionId: 'session-1',
  promptCacheRetention: '24h',
  serviceTier: 'flex',
  store: false,
  requestTimeout: 1234,
  maxAttempts: 2,
  customModelParams: { user: 'person-1' },
  abortSignal: signal,
};

/**
 * The options of the one request `generateText()` sent for a call, and of the one `streamText()` sent. A stream sends a
 * signal of its own, which its reader fires by leaving; the comparison holds the caller's in its place.
 */
async function bothOf(call: GenerateTextOptions): Promise<{ whole: Options; streamed: Options; streams: boolean[] }> {
  hoisted.sent.length = 0;
  expect((await generateText(call)).text).toBe('Answered.');
  let text = '';
  for await (const piece of streamText(call).textStream) text += piece;
  expect(text).toBe('Answered.');
  expect(hoisted.sent).toHaveLength(2);
  const { abortSignal, ...streamed } = hoisted.sent[1].options;
  expect(abortSignal).toBeInstanceOf(AbortSignal);
  return {
    whole: hoisted.sent[0].options,
    streamed: call.abortSignal ? { ...streamed, abortSignal: call.abortSignal } : streamed,
    streams: hoisted.sent.map((request) => request.stream),
  };
}

beforeEach(() => {
  hoisted.sent.length = 0;
  hoisted.script.toolCalls = [];
  hoisted.script.text = 'Answered.';
  hoisted.script.finishReason = 'stop';
  globalLLMProviderHealth.reset();
  vi.stubEnv('OPENAI_API_KEY', 'sk-contract-test');
});

afterEach(() => {
  setGlobalLlmObserver(null);
  vi.unstubAllEnvs();
});

it.each(['native', 'prompt'] as const)("sends a stream's request in %s tool mode with a signal that follows the caller's", async (toolMode) => {
  const caller = new AbortController();
  for await (const part of streamText({ ...CALL, toolMode, abortSignal: caller.signal }).fullStream) void part;
  const sent = hoisted.sent.at(-1)!.options.abortSignal as AbortSignal;
  expect(sent.aborted).toBe(false);
  caller.abort(new Error('stopped'));
  expect(sent.reason).toBe(caller.signal.reason);
});

it('releases a run estimate when the provider throws while opening the stream', async () => {
  const host = new SpendBudget({ maxCostUSD: 0.04 });
  const check = () => host.assertCanSpend(0.02, 0, 'other seat');
  const provider = (await hoisted.createProviderManager()).getProvider();
  const error = new Error('stream unavailable');
  let held = false;
  provider.generateCompletionStream = () => {
    try { check(); } catch { held = true; }
    throw error;
  };
  hoisted.createProviderManager.mockResolvedValueOnce({ getProvider: () => provider });
  const stream = streamText({ ...CALL, maxTokens: 4096, budget: runBudgetOf(host) });
  const parts = [];
  for await (const part of stream.fullStream) parts.push(part);
  expect(parts).toContainEqual({ type: 'error', error });
  expect(held).toBe(true);
  expect(check).not.toThrow();
});

it.each(['native', 'prompt'] as const)('passes the budget and provider user to %s tools on both paths', async toolMode => {
  hoisted.script.toolCalls = [['lookup', '{}']];
  const budget = new SpendBudget({ maxCostUSD: 1 });
  const turns: ToolExecutionContext['callerTurn'][] = [];
  const call: GenerateTextOptions = {
    ...CALL, toolMode, budget, maxSteps: 1,
    _callerUser: { userId: 'u', sessionId: 's', providerUserId: 'p', subject: { kind: 'user', id: 'u' } },
    tools: { lookup: async (_args: unknown, ctx: ToolExecutionContext) => {
      turns.push(ctx.callerTurn);
      return { success: true, output: 'found' };
    } },
  };
  await generateText(call);
  for await (const part of streamText(call).fullStream) void part;
  expect(turns).toHaveLength(2);
  for (const turn of turns) {
    expect(turn?.providerUserId).toBe('p');
    expect(turn?.budget).toBe(budget);
  }
});

describe.each(['native', 'prompt'] as const)('finish reasons in %s tool mode', (toolMode) => {
  it.each([
    // No call came with it: the answer is what the model wrote.
    ['tool_calls', 'stop', 'Looked it up.'],
    ['max_tokens', 'length', ''],
    ['content_filter', 'content_filter', 'Partial'],
    ['malformed_function_call', 'other', 'Partial'],
    ['continuation', 'length', 'Partial'],
    ['unrecognized', 'stop', 'Answered.'],
  ])('reports %s as %s on both results and usage events', async (raw, expected, text) => {
    hoisted.script.finishReason = raw;
    hoisted.script.text = text;
    const events: LlmUsageEvent[] = [];
    setGlobalLlmObserver((event) => { events.push(event); });
    const call = { ...CALL, toolMode };

    const whole = await generateText(call);
    const streamed = streamText(call);
    for await (const part of streamed.fullStream) void part;

    expect(hoisted.sent.map((request) => request.stream)).toEqual([false, toolMode === 'native']);
    expect(whole.text).toBe(text);
    expect(await streamed.text).toBe(text);
    expect(whole.finishReason).toBe(expected);
    expect(await streamed.finishReason).toBe(expected);
    expect(events.map((event) => [event.surface, event.finishReason])).toEqual([
      ['generateText', expected],
      ['streamText', expected],
    ]);
  });

  it('reports tool-calls when the last allowed step runs a tool', async () => {
    hoisted.script.toolCalls = [['lookup', '{"word":"hello"}']];
    const call = { ...CALL, toolMode, maxSteps: 1 };
    const whole = await generateText(call);
    const streamed = streamText(call);
    for await (const part of streamed.fullStream) void part;

    expect(whole.toolCalls).toHaveLength(1);
    expect(await streamed.toolCalls).toHaveLength(1);
    expect(whole.finishReason).toBe('tool-calls');
    expect(await streamed.finishReason).toBe('tool-calls');
  });
});

describe('the request options of one call, from generateText() and from streamText()', () => {
  it('are the same natively, a forced tool choice among them', async () => {
    const { whole, streamed, streams } = await bothOf(CALL);

    expect(streams).toEqual([false, true]);
    expect(streamed).toEqual(whole);
    expect(streamed).toEqual({
      ...SENT,
      tools: [expect.objectContaining({ function: expect.objectContaining({ name: 'lookup' }) })],
      toolChoice: FORCED,
      cacheDiagnostics: { previousMessageId: 'msg-before' },
    });
  });

  it('are the same in prompt tool mode, which has no tool to force and no tool prefix to diagnose', async () => {
    const { whole, streamed, streams } = await bothOf({ ...CALL, toolMode: 'prompt' });

    // Prompt tool mode reads each answer whole on both.
    expect(streams).toEqual([false, false]);
    expect(streamed).toEqual(whole);
    expect(streamed).toEqual(SENT);
  });

  it('hold nothing the caller left out', async () => {
    const { whole, streamed } = await bothOf({ provider: 'openai', model: 'gpt-4.1', prompt: 'Hello?', fallbackProviders: [] });

    for (const options of [whole, streamed]) {
      expect(Object.entries(options).filter(([, value]) => value !== undefined)).toEqual([]);
    }
  });
});

const tool = (execute: () => Promise<unknown>) => ({ description: 'A tool.', parameters: { type: 'object', properties: {} }, execute });
const TOOLS = {
  works: tool(async () => ({ success: true, output: { found: 3 } })),
  says_nothing: tool(async () => ({ success: true })),
  fails: tool(async () => ({ success: false, error: 'No such word.' })),
  fails_silently: tool(async () => ({ success: false })),
  fails_blankly: tool(async () => ({ success: false, error: '' })),
  fails_with_details: tool(async () => ({ success: false, error: 'Refused.', output: { reason: 'too long' } })),
  throws: tool(async () => { throw new Error('Connection lost.'); }),
  not_wanted: tool(async () => ({ success: true, output: 'never' })),
};

describe('the router of one call, asked by generateText() and by streamText()', () => {
  it('is told the same about it, and its pick is taken the same way', async () => {
    const asked: unknown[] = [];
    const router = {
      selectModel: async (hints: unknown) => {
        asked.push(hints);
        return { provider: { providerId: 'openai' }, modelId: 'gpt-4o', metadata: { omitTools: true, requestParams: { seed: 7, user: 'nobody' } } };
      },
    };
    const call = {
      provider: 'openai', model: 'gpt-4.1', system: 'Be brief.', prompt: 'Hello?', fallbackProviders: [], tools: TOOLS,
      router, routerParams: { contentIntent: 'general' }, hostPolicy: { optimizationPreference: 'speed' }, policyTier: 'mature', customModelParams: { user: 'person-1' },
    } as unknown as GenerateTextOptions;

    await generateText(call);
    for await (const part of streamText(call).fullStream) void part;

    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
    expect(asked[0]).toMatchObject({ taskHint: 'Be brief.', contentIntent: 'general', optimizationPreference: 'speed', requiredCapabilities: ['function_calling'], policyTier: 'mature' });
    expect(hoisted.sent.map(({ stream, modelId }) => [stream, modelId])).toEqual([[false, 'gpt-4o'], [true, 'gpt-4o']]);
    for (const { options } of hoisted.sent) {
      // The router's fields go under the caller's own, and the tools it took off the call are not sent.
      expect(options.customModelParams).toEqual({ seed: 7, user: 'person-1' });
      expect(options.tools).toBeUndefined();
    }
  });

  it('sends a call with no router on the environment it was made in', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-when-made');
    const route = routeCall({ provider: 'openai', model: 'gpt-4.1', prompt: 'Hello?' });
    vi.stubEnv('OPENAI_API_KEY', 'sk-later');

    expect((await route).resolved.apiKey).toBe('sk-when-made');
  });

  it('sends a call on the key it was made with, when the host changes its options object right after', async () => {
    const options: GenerateTextOptions = { provider: 'openai', model: 'gpt-4.1', prompt: 'Hello?', apiKey: 'sk-first' };
    const route = routeCall(options);
    Object.assign(options, { provider: 'anthropic', model: 'claude-opus-5-5', apiKey: 'sk-ant-second' });

    expect((await route).resolved).toMatchObject({ providerId: 'openai', apiKey: 'sk-first' });
  });
});

describe('what the model reads back about each tool call, from generateText() and from streamText()', () => {
  /** Each call the model makes, and the tool message its next step reads. */
  const CALLS: Array<[name: string, args: string, read: string]> = [
    ['works', '{}', '{"found":3}'],
    ['says_nothing', '{}', '""'],
    ['fails', '{}', '{"error":"No such word."}'],
    ['fails_silently', '{}', '{"error":"Tool execution failed."}'],
    ['fails_blankly', '{}', '{"error":"Tool execution failed."}'],
    ['fails_with_details', '{}', '{"reason":"too long"}'],
    ['throws', '{}', '{"error":"Connection lost."}'],
    ['not_wanted', '{}', '{"skipped":true}'],
    ['missing', '{}', JSON.stringify({ error: 'Tool "missing" not found.' })],
    ['works', '{"found":', JSON.stringify({ error: 'Tool "works" arguments were not valid JSON.' })],
  ];

  /** One call that makes all of them in its first step: what its second request read, what its hook was asked, and its records. */
  async function toolRound(run: (call: GenerateTextOptions) => Promise<unknown>) {
    hoisted.sent.length = 0;
    hoisted.script.toolCalls = CALLS.map(([name, args]) => [name, args]);
    const asked: string[] = [];
    const records = await run({
      provider: 'openai',
      model: 'gpt-4.1',
      prompt: 'Hello?',
      fallbackProviders: [],
      maxSteps: 3,
      tools: TOOLS,
      onBeforeToolExecution: async (info: ToolCallHookInfo) => {
        asked.push(info.name);
        return info.name === 'not_wanted' ? null : info;
      },
    } as unknown as GenerateTextOptions);
    expect(hoisted.sent).toHaveLength(2);
    return { records, asked, read: hoisted.sent[1].messages.filter((message) => message.role === 'tool').map((message) => message.content) };
  }

  it('is the same, says when a call failed, and is asked of the hook only for a tool that exists', async () => {
    const whole = await toolRound(async (call) => (await generateText(call)).toolCalls);
    const streamed = await toolRound(async (call) => {
      const result = streamText(call);
      for await (const part of result.fullStream) void part;
      return result.toolCalls;
    });

    expect(whole.read).toEqual(CALLS.map(([, , read]) => read));
    expect(streamed).toEqual(whole);
    expect(whole.asked).toEqual(['works', 'says_nothing', 'fails', 'fails_silently', 'fails_blankly', 'fails_with_details', 'throws', 'not_wanted']);
    expect(whole.records).toEqual([
      { name: 'works', args: {}, result: { found: 3 } },
      { name: 'says_nothing', args: {} },
      { name: 'fails', args: {}, error: 'No such word.' },
      { name: 'fails_silently', args: {}, error: 'Tool execution failed.' },
      { name: 'fails_blankly', args: {}, error: 'Tool execution failed.' },
      { name: 'fails_with_details', args: {}, result: { reason: 'too long' }, error: 'Refused.' },
      { name: 'throws', args: {}, error: 'Connection lost.' },
      { name: 'not_wanted', args: {}, error: 'Skipped by onBeforeToolExecution hook' },
      { name: 'missing', args: {}, error: 'Tool "missing" not found.' },
      { name: 'works', args: '{"found":', error: 'Tool "works" arguments were not valid JSON.' },
    ]);
  });

  it('is shown on a stream as a call, once the guards let it through, and then as its result', async () => {
    hoisted.script.toolCalls = [['works', '{}'], ['missing', '{}'], ['works', '{']];
    const shown: unknown[] = [];
    const call = { provider: 'openai', model: 'gpt-4.1', prompt: 'Hello?', fallbackProviders: [], maxSteps: 3, tools: TOOLS } as unknown as GenerateTextOptions;
    for await (const part of streamText(call).fullStream) if (part.type !== 'text') shown.push(part);

    expect(shown).toEqual([
      { type: 'tool-call', toolName: 'works', args: {} },
      { type: 'tool-result', toolName: 'works', result: { found: 3 } },
      { type: 'tool-call', toolName: 'missing', args: {} },
      { type: 'tool-result', toolName: 'missing', result: { error: 'Tool "missing" not found.' } },
      { type: 'tool-result', toolName: 'works', result: { error: 'Tool "works" arguments were not valid JSON.' } },
    ]);
  });
});

describe('the generation hooks of one call, from generateText() and from streamText()', () => {
  type Hooks = Pick<GenerateTextOptions, 'onBeforeGeneration' | 'onAfterGeneration'>;

  /** One call whose model asks for a tool first: its text and usage, and how each function ran it. */
  async function eachWay(hooks: Hooks) {
    const call = { provider: 'openai', model: 'gpt-4.1', system: 'Be brief.', prompt: 'Hello?', fallbackProviders: [], maxSteps: 3, tools: TOOLS, ...hooks } as unknown as GenerateTextOptions;
    hoisted.script.toolCalls = [['works', '{}']];
    const { text, usage } = await generateText(call);
    const requests = hoisted.sent.splice(0);
    const result = streamText(call);
    for await (const part of result.fullStream) void part;
    return { whole: { text, usage, requests }, streamed: { text: await result.text, usage: await result.usage, requests: hoisted.sent.splice(0) } };
  }

  it('are told the same about each step, its own usage among it', async () => {
    const before: unknown[] = [];
    const after: unknown[] = [];

    const { whole, streamed } = await eachWay({
      onBeforeGeneration: async ({ tools, ...context }) => { before.push({ ...context, tools: tools.map((each) => each.name) }); },
      onAfterGeneration: async (step) => { after.push(step); },
    });

    const usage = { promptTokens: 5, completionTokens: 2, totalTokens: 7 };
    const steps = [
      { text: '', toolCalls: [{ name: 'works', args: '{}' }], usage, step: 0 },
      { text: 'Answered.', toolCalls: [], usage, step: 1 },
    ];
    expect(after).toEqual([...steps, ...steps]);
    expect(before).toHaveLength(4);
    expect(before.slice(2)).toEqual(before.slice(0, 2));
    expect(before[1]).toMatchObject({ system: 'Be brief.', prompt: 'Hello?', provider: 'openai', model: 'gpt-4.1', step: 1, tools: Object.keys(TOOLS) });
    expect(whole).toMatchObject({ text: 'Answered.', usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 } });
    expect(streamed).toMatchObject({ text: whole.text, usage: whole.usage });
  });

  it('are obeyed the same way: the messages, the text, and tool calls that are dropped', async () => {
    const { whole, streamed } = await eachWay({
      onBeforeGeneration: async (context) => ({ ...context, messages: [...context.messages, { role: 'user', content: 'Added.' }] }),
      onAfterGeneration: async (step) => ({ ...step, text: 'Rewritten.', toolCalls: [] }),
    });

    for (const { text, requests } of [whole, streamed]) {
      expect(text).toBe('Rewritten.');
      expect(requests).toHaveLength(1);
      expect(requests[0].messages.at(-1)).toEqual({ role: 'user', content: 'Added.' });
    }
  });
});

describe('a tool call in prompt tool mode, from generateText() and from streamText()', () => {
  /** What a tool is handed beside its arguments. */
  const reads_context = async (_args: unknown, context: { correlationId?: string; userContext?: { source?: string }; sessionData?: { stepIndex?: number } }) => ({
    success: true,
    output: { id: context?.correlationId, source: context?.userContext?.source, step: context?.sessionData?.stepIndex },
  });
  /** The calls of the native rows that a model can write as text, and the answer each gets back in its `<tool_response>`. */
  const CALLS: Array<[name: string, read: Record<string, unknown>]> = [
    ['works', { output: { found: 3 } }],
    ['says_nothing', { output: null }],
    ['fails', { error: 'No such word.' }],
    ['fails_silently', { error: 'Tool execution failed.' }],
    ['fails_with_details', { error: 'Refused.' }],
    ['not_wanted', { error: 'Skipped by onBeforeToolExecution hook' }],
    ['missing', { error: 'Tool "missing" not found.' }],
  ];

  async function promptRound(source: 'generateText' | 'streamText') {
    hoisted.sent.length = 0;
    hoisted.script.toolCalls = [...CALLS.map(([name]): [string, string] => [name, '{}']), ['reads_context', '{}']];
    const asked: Array<[name: string, id: string]> = [];
    const call = {
      provider: 'openai', model: 'gpt-4.1', prompt: 'Hello?', fallbackProviders: [], maxSteps: 3, toolMode: 'prompt',
      tools: { ...TOOLS, reads_context },
      onBeforeToolExecution: async (info: ToolCallHookInfo) => {
        asked.push([info.name, info.id]);
        return info.name === 'not_wanted' ? null : info;
      },
    } as unknown as GenerateTextOptions;
    let records: unknown;
    if (source === 'generateText') records = (await generateText(call)).toolCalls;
    else {
      const result = streamText(call);
      for await (const part of result.fullStream) void part;
      records = await result.toolCalls;
    }
    expect(hoisted.sent).toHaveLength(2);
    const responses = String(hoisted.sent[1].messages.at(-1)?.content).split('\n').map((block) => JSON.parse(block.replace(/<\/?tool_response>/g, '')));
    return { records, asked, responses };
  }

  it.each(['generateText', 'streamText'] as const)('%s runs it as a native one: an id, the context, the hook, a record with its result', async (source) => {
    const { records, asked, responses } = await promptRound(source);

    expect(responses.slice(0, CALLS.length)).toEqual(CALLS.map(([name, read]) => ({ name, ...read })));
    // Each call of the round has an id of its own, which the hook is told and the tool reads in its context.
    expect(asked.map(([name]) => name)).toEqual(['works', 'says_nothing', 'fails', 'fails_silently', 'fails_with_details', 'not_wanted', 'reads_context']);
    expect(new Set(asked.map(([, id]) => id)).size).toBe(asked.length);
    const id = asked.at(-1)?.[1];
    expect(id).toMatch(/^call_./);
    const again = await promptRound(source);
    expect(asked.map(([, first]) => first).filter((first) => again.asked.some(([, second]) => second === first))).toEqual([]);
    expect(responses.at(-1)).toEqual({ name: 'reads_context', output: { id, source, step: 0 } });
    expect(records).toEqual([
      { name: 'works', args: {}, result: { found: 3 } },
      { name: 'says_nothing', args: {} },
      { name: 'fails', args: {}, error: 'No such word.' },
      { name: 'fails_silently', args: {}, error: 'Tool execution failed.' },
      { name: 'fails_with_details', args: {}, result: { reason: 'too long' }, error: 'Refused.' },
      { name: 'not_wanted', args: {}, error: 'Skipped by onBeforeToolExecution hook' },
      { name: 'missing', args: {}, error: 'Tool "missing" not found.' },
      { name: 'reads_context', args: {}, result: { id, source, step: 0 } },
    ]);
  });
});

describe('toolCallOutcome()', () => {
  it.each([
    ['throws an error with no message', async () => { throw new Error(); }, 'Tool execution failed.'],
    ['fails with an output JSON cannot hold', async () => ({ success: false, error: 'Not found', output: { count: 10n } }), 'Not found'],
  ])('tells why when a tool %s', async (_name, execute, error) => {
    const { record, message } = await toolCallOutcome({
      toolCall: { id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{}' } }, index: 0, step: 0,
      tools: new Map([['lookup', { name: 'lookup', execute } as unknown as ITool]]),
      source: 'generateText', runId: 'run-1', opts: { prompt: 'Hello?' }, mask: toolTextMask(undefined),
    });
    expect(record.error).toBe(error);
    expect(JSON.parse(message.content)).toEqual({ error });
  });
});

describe('stepProviderOptions()', () => {
  const native = { tools: undefined, toolsTakenOff: false, previousMessageId: null };

  it('forces no tool on a call the router took the tools off', () => {
    const options = stepProviderOptions(CALL, { held: {}, autoCacheFloorSystemBlockIndices: [], native: { ...native, toolsTakenOff: true } });

    expect(options).not.toHaveProperty('toolChoice');
  });

  it('derives the automatic cache key from the ledger when the call names no session', () => {
    const options = stepProviderOptions(
      { ...CALL, sessionId: undefined, usageLedger: { sessionId: 'ledger-1' } } as unknown as GenerateTextOptions,
      { held: {}, autoCacheFloorSystemBlockIndices: [], native },
    );

    expect(options).toMatchObject({ promptCacheKey: 'auto', promptCacheSessionId: 'ledger-1' });
    expect(options).not.toHaveProperty('sessionId');
  });

  it("adds the hold's attempt report and id, and the marked system blocks", () => {
    const onAttempt = () => undefined;
    const options = stepProviderOptions(CALL, { held: { onAttempt, operationId: 'op-1' }, autoCacheFloorSystemBlockIndices: [2], native });

    expect(options).toMatchObject({ onAttempt, operationId: 'op-1', autoCacheFloorSystemBlockIndices: [2] });
  });
});
