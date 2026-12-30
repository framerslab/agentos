/**
 * @file stream-finish-reason.e2e.test.ts
 * A Chat Completions stream names its finish reason on one chunk and its usage on the next. `streamText()` reports both,
 * so a reply the token cap cut off is told apart from a finished one.
 *
 * Drives streamText through the real provider manager and the real OpenAIProvider and GroqProvider; only fetch is
 * stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { streamText } from '../streamText.js';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';

const event = (fields: Record<string, unknown>) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', ...fields });
const piece = (delta: Record<string, unknown>, finishReason: string | null) => event({ choices: [{ index: 0, delta, finish_reason: finishReason }] });
const USAGE = event({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 8, total_tokens: 13 } });

/** A 200 that streams these events and then says it is done. */
const sse = (events: unknown[]): Response =>
  new Response([...events.map((each) => JSON.stringify(each)), '[DONE]'].map((data) => `data: ${data}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });

beforeEach(() => {
  fetchMock.mockReset();
  globalLLMProviderHealth.reset();
  vi.stubEnv('OPENAI_API_KEY', 'sk-finish-reason');
  vi.stubEnv('GROQ_API_KEY', 'gsk-finish-reason');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('the finish reason of a chat stream', () => {
  it.each([
    ['openai', 'gpt-4.1'],
    ['groq', 'llama-3.3-70b-versatile'],
  ])('is the one %s gave, though its usage comes after it', async (provider, model) => {
    fetchMock.mockImplementation(async (input: unknown) =>
      String(input).endsWith('/models')
        ? Response.json({ data: [] })
        : sse([piece({ role: 'assistant', content: 'Once upon a' }, null), piece({}, 'length'), USAGE]),
    );

    const result = streamText({ provider, model, prompt: 'Tell a story.', maxTokens: 8, fallbackProviders: [] });
    let text = '';
    for await (const delta of result.textStream) text += delta;

    expect(text).toBe('Once upon a');
    expect(await result.finishReason).toBe('length');
    expect(await result.usage).toMatchObject({ promptTokens: 5, completionTokens: 8, totalTokens: 13 });
  });
});
