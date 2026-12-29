/**
 * @file call-loop-contract.test.ts
 * One call made through `generateText()` and through `streamText()`, natively and in prompt tool mode, is the same call:
 * the provider gets the same request options from each. A difference between the paths fails here; one that is meant is
 * written down in the test that covers it.
 *
 * Runs the real loops and model resolution. Only the provider manager is faked: it records the options of each request
 * and answers in one step.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Options = Record<string, unknown>;

const hoisted = vi.hoisted(() => {
  const sent: Array<{ stream: boolean; options: Record<string, unknown> }> = [];
  const usage = { promptTokens: 5, completionTokens: 2, totalTokens: 7 };
  const reply = (modelId: string, object: string) => ({
    id: 'reply', object, created: 1, modelId, usage,
    choices: [{ index: 0, message: { role: 'assistant', content: 'Answered.' }, finishReason: 'stop' }],
  });
  const createProviderManager = vi.fn(async () => ({
    getProvider: () => ({
      generateCompletion: async (modelId: string, _messages: unknown, options: Record<string, unknown>) => {
        sent.push({ stream: false, options });
        return reply(modelId, 'chat.completion');
      },
      async *generateCompletionStream(modelId: string, _messages: unknown, options: Record<string, unknown>) {
        sent.push({ stream: true, options });
        yield { ...reply(modelId, 'chat.completion.chunk'), responseTextDelta: 'Answered.', isFinal: true };
      },
    }),
  }));
  return { sent, createProviderManager };
});

vi.mock('../../model.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../model.js')>()),
  createProviderManager: hoisted.createProviderManager,
}));

import { generateText, type GenerateTextOptions } from '../../generateText.js';
import { streamText } from '../../streamText.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';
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

/** The options of the one request `generateText()` sent for a call, and of the one `streamText()` sent. */
async function bothOf(call: GenerateTextOptions): Promise<{ whole: Options; streamed: Options; streams: boolean[] }> {
  hoisted.sent.length = 0;
  expect((await generateText(call)).text).toBe('Answered.');
  let text = '';
  for await (const piece of streamText(call).textStream) text += piece;
  expect(text).toBe('Answered.');
  expect(hoisted.sent).toHaveLength(2);
  return { whole: hoisted.sent[0].options, streamed: hoisted.sent[1].options, streams: hoisted.sent.map((request) => request.stream) };
}

beforeEach(() => {
  globalLLMProviderHealth.reset();
  vi.stubEnv('OPENAI_API_KEY', 'sk-contract-test');
});

afterEach(() => {
  vi.unstubAllEnvs();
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
