/**
 * @file streamText-fallback-observer.test.ts
 * Usage-observer correctness on streaming fallback + error terminals.
 *
 * A fallback-served stream historically fired TWO usage events: the
 * recursive leg's own (correct — leg provider/model, fallbackDepth
 * stamped) plus the outer finally's aggregate, which still named the
 * FAILED primary, carried the leg's folded token counts, and omitted
 * fallbackDepth (opts.__fallbackDepth is absent at the top level). Hosts
 * keying on the documented contract ("fallbackDepth absent == primary
 * traffic") double-counted the answer and booked the diverted spend under
 * the provider that never served it — the exact 2026-07-20..26
 * misattribution the field was added to eliminate. Conversely, error
 * terminals suppressed the event entirely even when the stream had
 * already accrued real billable usage.
 *
 * These tests pin the corrected contract:
 *  - fallback-served: exactly ONE event, attributed to the winning leg,
 *    stamped with its hop depth;
 *  - error terminal with accrued usage: ONE event, finishReason 'error';
 *  - error terminal with zero usage: silent (nothing to meter).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const generateCompletion = vi.fn();
  const generateCompletionStream = vi.fn();
  const getProvider = vi.fn(() => ({ generateCompletion, generateCompletionStream }));
  const createProviderManager = vi.fn(async () => ({ getProvider }));
  return { generateCompletion, generateCompletionStream, getProvider, createProviderManager };
});

vi.mock('../../model.js', () => ({
  parseModelString: vi.fn(() => ({ providerId: 'openai', modelId: 'gpt-5.5' })),
  // Pass-through: the fallback recursion re-enters with the leg's
  // provider/model on opts, and attribution asserts depend on it.
  resolveModelOption: vi.fn((o: { provider?: string; model?: string }) => ({
    providerId: o?.provider ?? 'openai',
    modelId: o?.model ?? 'gpt-5.5',
  })),
  resolveProvider: vi.fn((providerId?: string, modelId?: string) => ({
    providerId: providerId ?? 'openai',
    modelId: modelId ?? 'gpt-5.5',
    apiKey: 'test-key',
  })),
  createProviderManager: hoisted.createProviderManager,
}));

import { setGlobalLlmObserver, type LlmUsageEvent } from '../../observers.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';
import { streamText } from '../streamText.js';

/** Final chunk carrying the step's usage (providers report usage here). */
function finalChunk(text: string, modelId: string) {
  return {
    id: 'chunk-final',
    object: 'chat.completion.chunk',
    created: 1,
    modelId,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finishReason: 'stop',
      },
    ],
    responseTextDelta: text,
    isFinal: true,
    usage: { promptTokens: 8000, completionTokens: 2000, totalTokens: 10000 },
  };
}

async function drain(stream: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += chunk;
  return out;
}

describe('streamText usage observer — fallback + error terminals', () => {
  let events: LlmUsageEvent[];

  beforeEach(() => {
    globalLLMProviderHealth.reset();
    hoisted.generateCompletion.mockReset();
    hoisted.generateCompletionStream.mockReset();
    events = [];
    setGlobalLlmObserver((e) => {
      events.push(e);
    });
  });

  afterEach(() => {
    setGlobalLlmObserver(null);
  });

  it('fires exactly ONE event for a fallback-served stream, attributed to the leg with its hop depth', async () => {
    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () {
        throw new Error('[429] rate limited');
      })
      .mockImplementationOnce(async function* () {
        yield finalChunk('served by leg', 'claude-sonnet-5');
      });

    const result = streamText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'Hello',
      source: 'narrator_turn',
      fallbackProviders: [{ provider: 'anthropic', model: 'claude-sonnet-5' }],
    });
    const text = await drain(result.textStream);
    expect(text).toBe('served by leg');

    const streamEvents = events.filter((e) => e.surface === 'streamText');
    expect(streamEvents).toHaveLength(1);
    expect(streamEvents[0]!.provider).toBe('anthropic');
    expect(streamEvents[0]!.model).toBe('claude-sonnet-5');
    expect(streamEvents[0]!.fallbackDepth).toBe(1);
    expect(streamEvents[0]!.source).toBe('narrator_turn');
    expect(streamEvents[0]!.usage.completionTokens).toBe(2000);
  });

  it('times the first part and the end of a nested fallback from the start of the primary', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      hoisted.generateCompletionStream
        .mockImplementationOnce(async function* () {
          now += 700;
          throw new Error('[429] rate limited');
        })
        .mockImplementationOnce(async function* () {
          now += 100;
          throw Object.assign(new Error('[503] unavailable'), {
            details: { usage: { promptTokens: 5, completionTokens: 0, totalTokens: 5 } },
          });
        })
        .mockImplementationOnce(async function* () {
          now += 20;
          yield { ...finalChunk('First', 'plain-leg'), isFinal: false, usage: undefined, choices: [] };
          now += 80;
          yield finalChunk(' part', 'plain-leg');
        });

      const result = streamText({
        provider: 'openai', model: 'gpt-5.5', prompt: 'Hello',
        fallbackProviders: [{ provider: 'gemini', model: 'thinking-leg' }, { provider: 'anthropic', model: 'plain-leg' }],
      });
      expect(await drain(result.textStream)).toBe('First part');
      expect(events).toHaveLength(2);
      expect(events.find((event) => event.provider === 'anthropic')).toMatchObject({
        fallbackDepth: 2, finishReason: 'stop', ttfbMs: 820, durationMs: 900, usage: { totalTokens: 10000 },
      });
      const failed = events.find((event) => event.provider === 'gemini');
      expect(failed).toMatchObject({ fallbackDepth: 1, finishReason: 'error', durationMs: 900, usage: { totalTokens: 5 } });
      expect(failed).not.toHaveProperty('ttfbMs');
      expect((await result.usage).totalTokens).toBe(10005);
    } finally {
      clock.mockRestore();
    }
  });

  it('applies an entry effort and maxTokens headroom to its own hop only, over the ORIGINAL call', async () => {
    // Primary fails, the first rescue leg (effort + headroom) fails, the
    // second (no overrides) serves from inside the first leg's recursion.
    hoisted.generateCompletionStream
      .mockImplementationOnce(async function* () {
        throw new Error('[429] rate limited');
      })
      .mockImplementationOnce(async function* () {
        throw new Error('[429] rate limited');
      })
      .mockImplementationOnce(async function* () {
        yield finalChunk('served by the plain leg', 'plain-leg');
      });

    const result = streamText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'Hello',
      maxTokens: 800,
      fallbackProviders: [
        { provider: 'gemini', model: 'thinking-leg', effort: 'low', maxTokensHeadroom: 1024 },
        { provider: 'anthropic', model: 'plain-leg' },
      ],
    });
    expect(await drain(result.textStream)).toBe('served by the plain leg');

    const optionsOf = (call: number) =>
      (hoisted.generateCompletionStream.mock.calls[call]?.[2] ?? {}) as { effort?: string; maxTokens?: number };
    // The primary ran on the caller's budget with no effort...
    expect(optionsOf(0).maxTokens).toBe(800);
    expect(optionsOf(0).effort).toBeUndefined();
    // ...the thinking leg on its own effort, with room for its thinking...
    expect(optionsOf(1).effort).toBe('low');
    expect(optionsOf(1).maxTokens).toBe(1824);
    // ...and neither reached the next leg.
    expect(optionsOf(2).effort).toBeUndefined();
    expect(optionsOf(2).maxTokens).toBe(800);
  });

  it("fires one 'error' event when an error terminal has accrued billable usage", async () => {
    hoisted.generateCompletionStream.mockImplementationOnce(async function* () {
      // Step usage lands (final chunk), then the stream reports a failure —
      // the shape of a mid-loop death after real tokens were consumed.
      yield finalChunk('partial answer', 'gpt-5.5');
      yield {
        id: 'chunk-err',
        object: 'chat.completion.chunk',
        created: 2,
        modelId: 'gpt-5.5',
        choices: [],
        error: { message: 'upstream died mid-stream' },
      };
    });

    const result = streamText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'Hello',
      fallbackProviders: [],
    });
    await drain(result.textStream);

    const streamEvents = events.filter((e) => e.surface === 'streamText');
    expect(streamEvents).toHaveLength(1);
    expect(streamEvents[0]!.finishReason).toBe('error');
    expect(streamEvents[0]!.provider).toBe('openai');
    expect(streamEvents[0]!.usage.promptTokens).toBe(8000);
    expect(streamEvents[0]!.fallbackDepth).toBeUndefined();
  });

  it('stays silent on an error terminal with zero accrued usage', async () => {
    hoisted.generateCompletionStream.mockImplementationOnce(async function* () {
      throw new Error('[500] boom');
    });

    const result = streamText({
      provider: 'openai',
      model: 'gpt-5.5',
      prompt: 'Hello',
      fallbackProviders: [],
    });
    await drain(result.textStream);

    expect(events.filter((e) => e.surface === 'streamText')).toHaveLength(0);
  });
});
