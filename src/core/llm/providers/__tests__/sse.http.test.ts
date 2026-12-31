/**
 * The server withholds the rest of the answer until the provider has delivered
 * the first text. A reader that waits for EOF cannot pass by buffering both.
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shutdownProviderManagers } from '../../../../api/model';
import { streamText } from '../../../../api/streamText';
import { createGuardPipeline } from '../../../../safety/guardrails/createGuardPipeline';
import { guardStream } from '../../../../safety/guardrails/guardStream';
import type { ChatMessage, IProvider, ModelCompletionResponse } from '../IProvider';
import { readSse } from '../sse';
import { AnthropicProvider } from '../implementations/AnthropicProvider';
import { GeminiProvider } from '../implementations/GeminiProvider';
import { OpenAIProvider } from '../implementations/OpenAIProvider';
import { OpenRouterProvider } from '../implementations/OpenRouterProvider';
import { RequestyProvider } from '../implementations/RequestyProvider';

const messages: ChatMessage[] = [{ role: 'user', content: 'Hi' }];
const chat = (text: string, finish: string | null = null) => ({
  id: 'c1', object: 'chat.completion.chunk', model: 'm-1', created: 1,
  choices: [{ index: 0, delta: { content: text }, finish_reason: finish }],
});
const anthropic = (text: string) => ({
  type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text },
});
const gemini = (text: string, finishReason?: string) => ({
  candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason }],
});

interface Answer {
  first: unknown[];
  rest: unknown[];
}

const chatAnswer: Answer = { first: [chat('Hello')], rest: [chat(' world'), chat('', 'stop'), '[DONE]'] };
const anthropicAnswer: Answer = {
  first: [
    { type: 'message_start', message: { id: 'msg_1', model: 'm-1', usage: { input_tokens: 3, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    anthropic('Hello'),
  ],
  rest: [
    anthropic(' world'),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ],
};
const providers: [string, () => IProvider, Answer][] = [
  ['OpenAI', () => new OpenAIProvider(), chatAnswer],
  ['OpenRouter', () => new OpenRouterProvider(), chatAnswer],
  ['Requesty', () => new RequestyProvider(), chatAnswer],
  ['Anthropic', () => new AnthropicProvider(), anthropicAnswer],
  ['Gemini', () => new GeminiProvider(), { first: [gemini('Hello')], rest: [gemini(' world', 'STOP')] }],
];

let url: string;
let reply: (res: ServerResponse) => void;
let pending: ServerResponse;
const sockets: Socket[] = [];
const server = createServer((req, res) => {
  req.resume();
  if (req.method !== 'POST') {
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ object: 'list', data: [], models: [] }));
    return;
  }
  sockets.push(req.socket);
  pending = res;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  reply(res);
});

// Each case gets its own connection pool. Only the answer requests count.
beforeEach(async () => {
  sockets.length = 0;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await shutdownProviderManagers();
});

async function expectStream(provider: IProvider, opening: string, rest: string): Promise<void> {
  reply = (res) => res.write(opening);
  const chunks: ModelCompletionResponse[] = [];
  const pieces: string[] = [];
  await provider.initialize({ apiKey: 'test-key', baseURL: url });
  try {
    const options = { abortSignal: AbortSignal.timeout(3000) };
    for await (const chunk of provider.generateCompletionStream('m-1', messages, options)) {
      chunks.push(chunk);
      if (chunk.responseTextDelta) {
        pieces.push(chunk.responseTextDelta);
        if (pieces.length === 1) pending.end(rest);
      }
    }
    expect(pieces).toEqual(['Hello', ' world']);
    expect(chunks.some((chunk) => chunk.error)).toBe(false);
    expect(chunks.filter((chunk) => chunk.isFinal)).toHaveLength(1);
    expect(chunks.at(-1)).toMatchObject({ isFinal: true, choices: [{ finishReason: 'stop' }] });
  } finally {
    await provider.shutdown();
  }
}

const sse = (...events: unknown[]) => events.map((event) =>
  `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`
).join('');

/** Only the client can end this response. Measure from the break, including iterator cleanup. */
function keepWriting(opening: string, more?: string) {
  let closedAt = Infinity;
  reply = (res) => {
    res.write(opening);
    const timer = more ? setInterval(() => res.write(more), 20) : undefined;
    res.once('close', () => {
      closedAt = performance.now();
      clearInterval(timer);
    });
  };
  return async (leftAt: number) => {
    await vi.waitFor(() => expect(closedAt - leftAt).toBeLessThan(1000), { timeout: 1000 });
    return closedAt - leftAt;
  };
}

describe.each(providers)('%s over HTTP', (_name, create, wire) => {
  it.each(['break', 'abort'])('closes the request after the first text on %s', async (exit) => {
    const closed = keepWriting(sse(...wire.first), sse(wire.rest[0]));
    const provider = create();
    await provider.initialize({ apiKey: 'test-key', baseURL: url });
    try {
      const controller = exit === 'abort' ? new AbortController() : undefined;
      const options = { abortSignal: controller?.signal };
      const chunks: ModelCompletionResponse[] = [];
      let leftAt = 0;
      for await (const chunk of provider.generateCompletionStream('m-1', messages, options)) {
        chunks.push(chunk);
        if (!chunk.responseTextDelta) continue;
        expect(chunk.responseTextDelta).toBe('Hello');
        leftAt = performance.now();
        if (!controller) break;
        controller.abort();
      }
      expect(leftAt).toBeGreaterThan(0);
      if (controller) expect(chunks.at(-1)).toMatchObject({ isFinal: true, error: { type: 'abort' } });
      await closed(leftAt);
    } finally {
      await provider.shutdown();
    }
  });

  it.each([
    ['CRLF', 'data: ', '\r\n\r\n'],
    ['no space', 'data:', '\n\n'],
  ])('streams both pieces in order with %s', async (_framing, prefix, end) => {
    const encode = (events: unknown[]) => events.map((event) =>
      prefix + (typeof event === 'string' ? event : JSON.stringify(event)) + end
    ).join('');
    await expectStream(create(), encode(wire.first), encode(wire.rest));
  });
});

it('OpenAI accepts a bare [DONE] at EOF without a finish reason', async () => {
  await expectStream(
    new OpenAIProvider(),
    `data: ${JSON.stringify(chat('Hello'))}\n\n`,
    `data: ${JSON.stringify(chat(' world'))}\n\n[DONE]`,
  );
});

it('Anthropic returns the whole answer while the server still holds message_stop', async () => {
  const provider = new AnthropicProvider();
  const events = [...anthropicAnswer.first, ...anthropicAnswer.rest].map((event) => `data:${JSON.stringify(event)}\r\n\r\n`);
  reply = (res) => res.write(events.slice(0, -1).join(''));
  await provider.initialize({ apiKey: 'test-key', baseURL: url });
  try {
    const result = await provider.generateCompletion('m-1', messages, { abortSignal: AbortSignal.timeout(3000) });
    expect(pending.destroyed).toBe(false);
    pending.end(events.at(-1));
    expect(result.choices[0]).toMatchObject({ message: { content: 'Hello world' }, finishReason: 'stop' });
    expect(result.usage).toMatchObject({ promptTokens: 3, completionTokens: 2 });
  } finally {
    await provider.shutdown();
  }
});

it.each(['direct', 'guarded'])('closes OpenAI when the caller leaves streamText (%s)', async (path) => {
  const closed = keepWriting(sse(chat('Hello '.repeat(100))), sse(chat(' more')));
  const { textStream } = streamText({
    provider: 'openai', model: 'gpt-4o', prompt: 'Hi', apiKey: 'test-key', baseUrl: url, fallbackProviders: [],
  });
  let leftAt = 0;
  for await (const text of path === 'direct' ? textStream : guardStream(textStream)) {
    expect(text.startsWith('Hello')).toBe(true);
    leftAt = performance.now();
    break;
  }
  expect(leftAt).toBeGreaterThan(0);
  await closed(leftAt);
});

it.each([true, false])('closes a web response when a guarded consumer throws (filtering %s)', async (filtering) => {
  const closed = keepWriting('Hello '.repeat(100), ' more');
  const response = await fetch(url, { method: 'POST' });
  const source = response.body!.pipeThrough(new TextDecoderStream());
  const stream = filtering ? guardStream(source) : createGuardPipeline({ pii: false }).guardStream(source);
  let leftAt = 0;
  async function consume() {
    for await (const text of stream) {
      expect(text.startsWith('Hello')).toBe(true);
      leftAt = performance.now();
      throw new Error('chat closed');
    }
  }
  await expect(consume()).rejects.toThrow('chat closed');
  await closed(leftAt);
});

const responses = sse(
  { type: 'response.output_text.delta', delta: 'Hello world' },
  { type: 'response.completed', response: {
    id: 'r1', status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello world' }] }],
  } },
);
const untilStop = sse(...anthropicAnswer.first, ...anthropicAnswer.rest.slice(0, -1));
const endings: [string, () => IProvider, string, string, string, boolean][] = [
  ['OpenAI chat', () => new OpenAIProvider(), 'm-1', sse(...chatAnswer.first, ...chatAnswer.rest), ': end\n\n', false],
  ['OpenAI Responses', () => new OpenAIProvider(), 'gpt-5.5-pro', responses, ': end\n\n', false],
  ['Anthropic streamed', () => new AnthropicProvider(), 'm-1', untilStop, sse({ type: 'message_stop' }), false],
  ['Anthropic whole', () => new AnthropicProvider(), 'm-1', untilStop, sse({ type: 'message_stop' }), true],
];

describe.each(endings)('%s', (_name, create, model, answer, tail, whole) => {
  it.each([
    ['at once', false, false],
    ['late', true, false],
    ['at once, and the caller leaves at the final chunk', false, true],
  ])('serves one complete answer after another on one socket: the body ends %s', async (_when, delayed, leaves) => {
    reply = (res) => {
      res.write(answer);
      if (!delayed) res.end(tail);
    };
    const provider = create();
    await provider.initialize({ apiKey: 'test-key', baseURL: url });
    try {
      for (let i = 0; i < 3; i++) {
        const options = { abortSignal: AbortSignal.timeout(3000) };
        if (whole) {
          const result = await provider.generateCompletion(model, messages, options);
          expect(result.choices[0].message.content).toBe('Hello world');
        } else {
          const chunks: ModelCompletionResponse[] = [];
          for await (const chunk of provider.generateCompletionStream(model, messages, options)) {
            chunks.push(chunk);
            if (leaves && chunk.isFinal) break;
          }
          expect(chunks.map((chunk) => chunk.responseTextDelta).join('')).toBe('Hello world');
          expect(chunks.at(-1)).toMatchObject({ isFinal: true, choices: [{ finishReason: 'stop' }] });
        }
        if (delayed) {
          // Withhold the last bytes until the caller already has its answer.
          await delay(20);
          expect(pending.destroyed).toBe(false);
          pending.end(tail);
        }
        // Let fetch receive EOF and put the idle socket back in its pool.
        await delay(100);
      }
      expect(sockets).toHaveLength(3);
      // The first answer may still have found the connection of the model listing closing, and opened one of its own.
      expect(sockets[2] === sockets[1]).toBe(true);
    } finally {
      await provider.shutdown();
    }
  });
});

it.each(['silent', 'sending pings'])('returns at the marker and bounds the whole drain with the server %s', async (mode) => {
  const closed = keepWriting(sse('Hello', '[DONE]'), mode === 'silent' ? undefined : ': ping\n\n');
  const response = await fetch(url, { method: 'POST' });
  const drainTimeoutMs = 500;
  let leftAt = 0;
  const events = readSse(response.body!, { answerComplete: () => leftAt !== 0, drainTimeoutMs });
  const seen: string[] = [];
  for await (const event of events) {
    seen.push(event);
    if (event === '[DONE]') {
      leftAt = performance.now();
      break;
    }
  }
  expect(seen).toEqual(['Hello', '[DONE]']);
  expect(performance.now() - leftAt).toBeLessThan(drainTimeoutMs / 2);
  expect(await closed(leftAt)).toBeGreaterThanOrEqual(drainTimeoutMs - 10);
  expect(response.body!.locked).toBe(false);
});

it('cancels a read still outstanding at the idle timeout', async () => {
  const closed = keepWriting(sse('Hello'));
  const response = await fetch(url, { method: 'POST' });
  const events = readSse(response.body!, { idle: { ms: 100, error: () => new Error('idle') } });
  expect(await events.next()).toMatchObject({ value: 'Hello' });
  const started = performance.now();
  await expect(events.next()).rejects.toThrow('idle');
  await closed(started);
  expect(response.body!.locked).toBe(false);
});
