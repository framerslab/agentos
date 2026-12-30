/**
 * @file cut-streams.http.test.ts
 * A stream whose body stops before the answer does is a failed answer on every provider, whether the body just ends (a
 * proxy's time limit) or the connection drops. Its one final chunk says so, and while nothing has gone out the failure
 * carries the code of a failed connection, so the call goes on to another provider. An answer that had ended keeps its
 * ending, whatever the connection does after it.
 *
 * The real providers run against a local HTTP server, over their real HTTP clients (axios for OpenRouter, Requesty and
 * Ollama, fetch for the others). Nothing leaves the machine.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AnthropicProvider } from '../implementations/AnthropicProvider';
import { GeminiProvider } from '../implementations/GeminiProvider';
import { GroqProvider } from '../implementations/GroqProvider';
import { OllamaProvider } from '../implementations/OllamaProvider';
import { OpenAIProvider } from '../implementations/OpenAIProvider';
import { OpenRouterProvider } from '../implementations/OpenRouterProvider';
import { RequestyProvider } from '../implementations/RequestyProvider';
import type { ChatMessage, IProvider, ModelCompletionResponse } from '../IProvider';

const messages: ChatMessage[] = [{ role: 'user', content: 'Hi' }];

const sse = (...events: unknown[]): string =>
  events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');

/** The pieces of one vendor's stream: what comes before any text, half an answer, what ends an answer, and an error of its own. */
interface Wire {
  opening: string;
  half: string;
  ending: string;
  failure: string;
}

const chatChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
  id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [{ index: 0, delta, finish_reason: finishReason }],
});
const CHAT: Wire = {
  opening: sse(chatChunk({ role: 'assistant', content: '' })),
  half: sse(chatChunk({ content: 'Half an answer' })),
  ending: sse(chatChunk({}, 'stop')),
  failure: sse({ error: { message: 'Overloaded', type: 'server_error', code: 503 } }),
};

const ANTHROPIC: Wire = {
  opening: sse(
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  ),
  half: sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half an answer' } }),
  ending: sse(
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
  ),
  failure: sse({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
};

const geminiEvent = (candidate: Record<string, unknown> | undefined, promptTokenCount = 3) => ({
  ...(candidate ? { candidates: [{ index: 0, ...candidate }] } : {}),
  usageMetadata: { promptTokenCount, totalTokenCount: promptTokenCount },
});
const GEMINI: Wire = {
  opening: sse(geminiEvent(undefined)),
  half: sse(geminiEvent({ content: { role: 'model', parts: [{ text: 'Half an answer' }] } })),
  ending: sse(geminiEvent({ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' })),
  failure: sse({ error: { code: 503, message: 'Overloaded', status: 'UNAVAILABLE' } }),
};

const ollamaLine = (content: string, done = false): string =>
  `${JSON.stringify({ model: 'llama3', created_at: '2026-12-29T00:00:00Z', message: { role: 'assistant', content }, done, ...(done ? { prompt_eval_count: 3, eval_count: 4 } : {}) })}\n`;
const OLLAMA: Wire = { opening: ollamaLine(''), half: ollamaLine('Half an answer'), ending: ollamaLine('', true), failure: `${JSON.stringify({ error: 'model runner has stopped' })}\n` };

const PROVIDERS: Array<[name: string, create: () => IProvider, wire: Wire]> = [
  ['OpenAI', () => new OpenAIProvider(), CHAT],
  ['Groq', () => new GroqProvider(), CHAT],
  ['OpenRouter', () => new OpenRouterProvider(), CHAT],
  ['Requesty', () => new RequestyProvider(), CHAT],
  ['Anthropic', () => new AnthropicProvider(), ANTHROPIC],
  ['Gemini', () => new GeminiProvider(), GEMINI],
  ['Ollama', () => new OllamaProvider(), OLLAMA],
];

/** The usage a Chat Completions stream reports on an event of its own. */
const CHAT_USAGE = sse({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } });
/** Azure's verdict on the prompt, on an event that holds nothing of the answer. */
const PROMPT_VERDICT = sse({ id: '', object: '', created: 0, model: '', choices: [], prompt_filter_results: [{ prompt_index: 0 }] });
const CHAT_PROVIDERS = PROVIDERS.filter(([, , wire]) => wire === CHAT);

/** The two ways a body stops. */
const STOPS = ['the body ends', 'the connection drops'] as const;

let server: Server;
let url: string;
/** What the server streams to a POST, and how it stops after it. */
let answer: { body: string; stop: (typeof STOPS)[number] };
/** Destroys the socket of the answer being streamed, and when the server wrote that answer. */
let drop: (() => void) | undefined;
let wroteAt = 0;
/** How long after the server wrote, and after the client's last chunk, the socket goes. */
const QUIET_MS = 400;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [], models: [] }));
      return;
    }
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(answer.body);
    // A body that fails drops whatever is still unread in it, so the socket goes only once the client has read what
    // came: the test says when (`drop`).
    wroteAt = Date.now();
    if (answer.stop === 'the connection drops') drop = () => res.destroy();
    else res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Streams one call from the provider and returns what it yielded, and what it threw, if it did. */
async function stream(create: () => IProvider, body: string, stop: (typeof STOPS)[number]): Promise<{ chunks: ModelCompletionResponse[]; thrown?: any }> {
  answer = { body, stop };
  const provider = create();
  await provider.initialize({ apiKey: 'test-key', baseURL: url });
  const chunks: ModelCompletionResponse[] = [];
  // The socket goes once the request has arrived and the client has been quiet for a while: after the last chunk it
  // could make of what was sent.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const quiet = () => {
    clearTimeout(timer);
    timer = setTimeout(() => (drop && Date.now() - wroteAt >= QUIET_MS ? drop() : quiet()), QUIET_MS);
  };
  drop = undefined;
  try {
    quiet();
    for await (const chunk of provider.generateCompletionStream('m-1', messages, {})) {
      chunks.push(chunk);
      quiet();
    }
    return { chunks };
  } catch (thrown) {
    return { chunks, thrown };
  } finally {
    clearTimeout(timer);
    await provider.shutdown();
  }
}

const textOf = (chunks: ModelCompletionResponse[]): string => chunks.map((chunk) => chunk.responseTextDelta ?? '').join('');
const everyStop = PROVIDERS.flatMap(([name, create, wire]) => STOPS.map((stop) => [name, stop, create, wire] as const));

describe('a stream whose body stops before the answer does', () => {
  it.each(everyStop)('%s: %s after half an answer', async (_name, stop, create, wire) => {
    const { chunks, thrown } = await stream(create, wire.opening + wire.half, stop);

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Half an answer');
    expect(chunks.filter((chunk) => chunk.isFinal)).toHaveLength(1);
    // A dropped connection is told apart from a body that just ended: its message carries what the read failed with.
    const ending = stop === 'the connection drops' ? /stream ended before the answer finished: ./ : /stream ended before the answer finished$/;
    expect(chunks.at(-1)).toMatchObject({ isFinal: true, choices: [], error: { type: 'stream_truncated', code: 'NETWORK_ERROR', message: expect.stringMatching(ending) } });
  });

  it.each(everyStop)('%s: %s before any text', async (_name, stop, create, wire) => {
    const { chunks, thrown } = await stream(create, wire.opening, stop);

    expect(textOf(chunks)).toBe('');
    // OpenAI's transport throws a failure that comes before any output, as a failed request does; the others yield it.
    const failure = thrown ?? chunks.at(-1)?.error;
    expect(failure).toMatchObject({ code: 'NETWORK_ERROR', message: expect.stringMatching(/stream ended before the answer finished/) });
  });

  it.each(PROVIDERS)('%s: an answer that had ended keeps its ending when the connection drops after it', async (_name, create, wire) => {
    const { chunks, thrown } = await stream(create, wire.opening + wire.half + wire.ending, 'the connection drops');

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Half an answer');
    expect(chunks.some((chunk) => chunk.error)).toBe(false);
    expect(chunks.at(-1)).toMatchObject({ isFinal: true, choices: [{ finishReason: 'stop' }] });
  });

  it.each(PROVIDERS)('%s: an answer that had ended keeps its ending when an error comes after it', async (_name, create, wire) => {
    // A Chat Completions stream reports its usage between the two.
    const usage = wire === CHAT ? CHAT_USAGE : '';
    const { chunks, thrown } = await stream(create, wire.opening + wire.half + wire.ending + usage + wire.failure, 'the body ends');

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Half an answer');
    expect(chunks.some((chunk) => chunk.error)).toBe(false);
    expect(chunks.some((chunk) => chunk.choices[0]?.finishReason === 'stop')).toBe(true);
    if (wire === CHAT) expect(chunks.filter((chunk) => chunk.usage)).toHaveLength(1);
  });

  it.each(CHAT_PROVIDERS)('%s: a usage report does not end an answer', async (_name, create, wire) => {
    const { chunks, thrown } = await stream(create, wire.opening + wire.half + CHAT_USAGE, 'the connection drops');

    expect(thrown).toBeUndefined();
    expect(chunks.at(-1)).toMatchObject({ isFinal: true, error: { type: 'stream_truncated' } });
    expect(chunks.filter((chunk) => chunk.usage)).toEqual([expect.objectContaining({ usage: expect.objectContaining({ totalTokens: 7 }) })]);
  });

  it.each(CHAT_PROVIDERS)('%s: a body cut inside a line after the finish reason keeps the answer', async (_name, create, wire) => {
    const { chunks, thrown } = await stream(create, wire.opening + wire.half + wire.ending + 'data: {"id":"c1","choices":[],"usa', 'the body ends');

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Half an answer');
    expect(chunks.some((chunk) => chunk.error)).toBe(false);
    expect(chunks.at(-1)).toMatchObject({ isFinal: true, choices: [{ finishReason: 'stop' }] });
  });

  it.each(CHAT_PROVIDERS)('%s: pieces of a tool call before the cut are nothing a caller can use', async (_name, create) => {
    const piece = sse(chatChunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q"' } }] }));
    const { chunks, thrown } = await stream(create, piece, 'the body ends');

    expect(thrown ?? chunks.at(-1)?.error).toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('Anthropic: a count of tokens so far, with no stop reason, does not end the answer', async () => {
    const count = sse({ type: 'message_delta', delta: { stop_reason: null, stop_sequence: null }, usage: { output_tokens: 3 } });
    const { chunks } = await stream(() => new AnthropicProvider(), ANTHROPIC.opening + ANTHROPIC.half + count, 'the body ends');

    expect(chunks.filter((chunk) => chunk.isFinal)).toEqual([expect.objectContaining({ choices: [], error: expect.objectContaining({ type: 'stream_truncated' }) })]);
  });

  it('Ollama: an answer the output cap cut says so', async () => {
    const capped = `${JSON.stringify({ model: 'llama3', created_at: '2026-12-29T00:00:00Z', message: { role: 'assistant', content: '' }, done: true, done_reason: 'length', prompt_eval_count: 3, eval_count: 4 })}\n`;
    const { chunks } = await stream(() => new OllamaProvider(), OLLAMA.opening + OLLAMA.half + capped, 'the body ends');

    expect(chunks.at(-1)).toMatchObject({ isFinal: true, choices: [{ finishReason: 'length' }] });
  });

  it.each(CHAT_PROVIDERS)('%s: text on the chunk that carries the finish reason is a piece of the answer', async (_name, create, wire) => {
    const { chunks, thrown } = await stream(create, wire.opening + wire.half + sse(chatChunk({ content: ', whole.' }, 'stop'), '[DONE]'), 'the body ends');

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Half an answer, whole.');
  });

  it('reports what the call used so far, where the provider has said it', async () => {
    const fromAnthropic = await stream(() => new AnthropicProvider(), ANTHROPIC.opening + ANTHROPIC.half, 'the body ends');
    const fromGemini = await stream(() => new GeminiProvider(), GEMINI.opening + GEMINI.half, 'the body ends');

    // Anthropic counts the output only at the end, so what was streamed is an estimate, and marked as one.
    expect(fromAnthropic.chunks.at(-1)?.usage).toMatchObject({ promptTokens: 12, completionTokensEstimated: true });
    expect(fromGemini.chunks.at(-1)?.usage).toMatchObject({ promptTokens: 3 });
  });
});

describe('a Chat Completions stream that says it is done and gives no finish reason', () => {
  const CALL = { index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":1}' } };

  it.each(CHAT_PROVIDERS)('%s: the answer is whole', async (_name, create, wire) => {
    const { chunks, thrown } = await stream(create, wire.opening + wire.half + sse('[DONE]'), 'the body ends');

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Half an answer');
    expect(chunks.filter((chunk) => chunk.isFinal)).toEqual([expect.objectContaining({ choices: [expect.objectContaining({ finishReason: 'stop' })] })]);
    expect(chunks.at(-1)?.error).toBeUndefined();
  });

  it.each(CHAT_PROVIDERS)('%s: it called the tools that came, a usage report between them or not', async (_name, create) => {
    const { chunks } = await stream(create, sse(chatChunk({ role: 'assistant', tool_calls: [CALL] })) + CHAT_USAGE + sse('[DONE]'), 'the body ends');

    expect(chunks.at(-1)).toMatchObject({
      isFinal: true,
      choices: [{ finishReason: 'tool_calls', message: { tool_calls: [{ id: CALL.id, type: 'function', function: CALL.function }] } }],
    });
  });

  it.each(CHAT_PROVIDERS)('%s: with nothing before it there is no answer', async (_name, create) => {
    const { chunks, thrown } = await stream(create, sse('[DONE]'), 'the body ends');

    expect(thrown).toBeUndefined();
    expect(chunks).toEqual([expect.objectContaining({ isFinal: true, choices: [] })]);
  });

  it.each(CHAT_PROVIDERS)('%s: an event that holds nothing of the answer is passed over', async (_name, create, wire) => {
    const { chunks, thrown } = await stream(create, PROMPT_VERDICT + wire.half + wire.ending + PROMPT_VERDICT + sse('[DONE]'), 'the body ends');

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Half an answer');
    expect(chunks.some((chunk) => chunk.error)).toBe(false);
    expect(chunks.at(-1)).toMatchObject({ isFinal: true, choices: [{ finishReason: 'stop' }] });
  });
});
