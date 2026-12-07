/**
 * @file agent-session-structured-retry-transcript.e2e.test.ts
 * Each `send()` records the exchange and any signed thinking, including a structured send that a validation retry
 * answered: the session keeps the user's turn and the answering attempt's whole exchange (its assistant message with
 * the signed thinking), and the next request replays it. The failed attempt and the repair prompt are not kept.
 *
 * Runs agent() -> session.send -> generateText -> the real AnthropicProvider, with only fetch stubbed, and asserts
 * the session's history and the request bodies the provider put on the wire.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { agent } from '../../agent.js';
import { globalLLMProviderHealth } from '../../../core/safety/LLMProviderHealthRegistry.js';

type Json = Record<string, any>;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function sseResponse(events: unknown[]): Response {
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

/** Serves GET model listings with an empty list and every POST from `posts`, in order. */
function serve(posts: Array<() => Response>): void {
  const queue = [...posts];
  fetchMock.mockImplementation(async (url: unknown, init?: { method?: string }) => {
    if ((init?.method ?? 'GET') === 'GET') return jsonResponse({ data: [], has_more: false });
    const next = queue.shift();
    if (!next) throw new Error(`unexpected POST ${String(url)}`);
    return next();
  });
}

/** Parsed bodies of every POST, in call order. */
function postedBodies(): Json[] {
  return fetchMock.mock.calls
    .filter(([, init]) => (init as { method?: string } | undefined)?.method === 'POST')
    .map(([, init]) => JSON.parse(String((init as { body?: unknown }).body)) as Json);
}

function messageStart(id: string): Json {
  return {
    type: 'message_start',
    message: {
      id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 },
    },
  };
}

/** A streamed Claude answer: an optional signed thinking block, then `text`. */
function claudeTurn(id: string, text: string, thinking?: { text: string; signature: string }): () => Response {
  const thinkingEvents = thinking
    ? [
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thinking.text } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: thinking.signature } },
        { type: 'content_block_stop', index: 0 },
      ]
    : [];
  const textIndex = thinking ? 1 : 0;
  return () =>
    sseResponse([
      messageStart(id),
      ...thinkingEvents,
      { type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: textIndex },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 9 } },
      { type: 'message_stop' },
    ]);
}

const blocksOf = (message: Json): Json[] =>
  Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }];

const Capital = z.object({ city: z.string() });

beforeEach(() => {
  fetchMock.mockReset();
  globalLLMProviderHealth.reset();
});

describe('a structured send that a validation retry answered', () => {
  it("records the answering attempt's signed thinking and replays it on the next send", async () => {
    serve([
      claudeTurn('msg_1', 'The capital of France is Paris.'),
      claudeTurn('msg_2', '{"city":"Paris"}', { text: 'Answer as the schema asks.', signature: 'sig-retry' }),
      claudeTurn('msg_3', 'Sure.'),
    ]);
    const session = agent({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      apiKey: 'sk-ant-structured-retry',
      instructions: 'You answer geography questions.',
      memory: false,
      fallbackProviders: [],
    }).session('structured-retry');

    const reply = await session.send('What is the capital of France?', { responseSchema: Capital, maxValidationRetries: 1 });
    expect(reply.object).toEqual({ city: 'Paris' });

    // The turn kept is the user's question and the answering attempt's exchange: no failed reply, no repair prompt.
    const history = session.messages() as unknown as Json[];
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(history[0].content).toBe('What is the capital of France?');
    expect(history[1].thinkingBlocks).toEqual([{ type: 'thinking', thinking: 'Answer as the schema asks.', signature: 'sig-retry' }]);
    expect(JSON.stringify(history)).not.toContain('The capital of France is Paris.');

    await session.send('Thanks!');

    const bodies = postedBodies();
    expect(bodies).toHaveLength(3);
    const replayed = (bodies[2].messages as Json[]).find((m) => m.role === 'assistant')!;
    const blocks = blocksOf(replayed);
    expect(blocks[0]).toMatchObject({ type: 'thinking', thinking: 'Answer as the schema asks.', signature: 'sig-retry' });
    expect(blocks[1]).toMatchObject({ type: 'text', text: '{"city":"Paris"}' });
  });
});
