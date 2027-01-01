/**
 * The server withholds the rest of the answer until the provider has delivered
 * the first text. A reader that waits for EOF cannot pass by buffering both.
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { ReadableStream } from 'node:stream/web';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { agent } from '../../../../api/agent';
import { AgentOSResponseChunkType } from '../../../../api/types/AgentOSResponse';
import { shutdownProviderManagers } from '../../../../api/model';
import { MEMORY_TURN_CHECK } from '../../../../api/runtime/memoryProviderHooks';
import { streamObject } from '../../../../api/streamObject';
import { setGlobalLlmObserver, type LlmUsageEvent } from '../../../../api/observers';
import { streamText, type StreamPart } from '../../../../api/streamText';
import { resetLoggerFactory, setLoggerFactory } from '../../../logging/loggerFactory';
import { globalLLMProviderHealth } from '../../../safety/LLMProviderHealthRegistry';
import { createGuardPipeline } from '../../../../safety/guardrails/createGuardPipeline';
import { guardStream } from '../../../../safety/guardrails/guardStream';
import type { IGuardrailService } from '../../../../safety/guardrails/IGuardrailService';
import { ApiKeyPool } from '../../../providers/ApiKeyPool';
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
  res.setHeader('content-type', 'text/event-stream');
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
function keepWriting(opening: string, more?: string, status = 200) {
  let closedAt = Infinity;
  reply = (res) => {
    res.statusCode = status;
    if (opening) res.write(opening);
    else res.flushHeaders();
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

/** The socket must close even when the consumer has yet to await return(). */
async function closePending(
  reader: AsyncIterator<unknown>,
  pull: Promise<IteratorResult<unknown>>,
  closed: ReturnType<typeof keepWriting>,
) {
  const leftAt = performance.now();
  const closing = reader.return!();
  await closed(leftAt);
  expect(await pull).toMatchObject({ done: true });
  expect(await closing).toMatchObject({ done: true });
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

it.each(['HTTP error', 'error event after the role'])('streamText falls back after a Requesty %s before text', async failure => {
  globalLLMProviderHealth.reset();
  reply = res => {
    if (sockets.length > 1) return void res.end(sse(...chatAnswer.first, ...chatAnswer.rest));
    const error = { error: { message: 'Overloaded', code: 503 } };
    if (failure === 'HTTP error') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify(error));
    } else {
      res.end(sse({ choices: [{ index: 0, delta: { role: 'assistant' } }] }, error));
    }
  };
  try {
    const result = streamText({
      provider: 'requesty', model: 'openai/gpt-6-luna', prompt: 'Hi', apiKey: 'test-key', baseUrl: url, maxAttempts: 1,
      fallbackProviders: [{ provider: 'openai', model: 'gpt-4.1', apiKey: 'test-key', baseUrl: url }],
    });
    const pieces = [];
    for await (const text of result.textStream) pieces.push(text);
    expect(pieces.join('')).toBe('Hello world');
    expect(await result.fallback).toMatchObject({ fired: true, finalProvider: 'openai' });
    expect(sockets).toHaveLength(2);
  } finally {
    globalLLMProviderHealth.reset();
  }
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

const sessionOptions = () => ({
  provider: 'openai', model: 'gpt-4o', apiKey: 'test-key', baseUrl: url, fallbackProviders: [],
});

/** Resolves once an adapter has the headers of an answer with `status` and asks for its body. */
function bodyAskedFor(status: number): Promise<void> {
  const json = Response.prototype.json;
  return new Promise((resolve) => {
    vi.spyOn(Response.prototype, 'json').mockImplementation(function (this: Response) {
      if (this.status === status) resolve();
      return json.call(this);
    });
  });
}

describe('closing an outstanding pull from outside', () => {
  const call = () => ({ ...sessionOptions(), prompt: 'Hi' });
  const zero = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const unhandled = vi.fn();
  const logError = vi.fn();
  /** What the case's keys failed of. */
  let keyFailures: string[];

  beforeEach(() => {
    keyFailures = [];
    unhandled.mockClear();
    logError.mockClear();
    setLoggerFactory(() => ({ info: vi.fn(), warn: vi.fn(), error: logError }));
    process.on('unhandledRejection', unhandled);
    globalLLMProviderHealth.reset();
    vi.spyOn(globalLLMProviderHealth, 'recordFailure');
    vi.spyOn(ApiKeyPool.prototype, 'markFailed');
    vi.spyOn(console, 'error');
  });

  afterEach(async () => {
    await delay(0);
    process.off('unhandledRejection', unhandled);
    try {
      expect(unhandled).not.toHaveBeenCalled();
      expect(globalLLMProviderHealth.recordFailure).not.toHaveBeenCalled();
      expect(vi.mocked(ApiKeyPool.prototype.markFailed).mock.calls.map(([, kind]) => kind)).toEqual(keyFailures);
      expect(console.error).not.toHaveBeenCalled();
      expect(logError).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(1);
    } finally {
      resetLoggerFactory();
      vi.restoreAllMocks();
    }
  });

  // The server has sent headers and will never supply the missing piece.
  async function waiting() {
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(pending.destroyed).toBe(false);
  }

  describe.each([
    { provider: 'openai', model: 'gpt-4o', first: chatAnswer.first, responseModel: 'm-1' },
    { provider: 'anthropic', model: 'claude-sonnet-5-5', first: anthropicAnswer.first, responseModel: 'claude-sonnet-5-5' },
  ])('$provider', ({ provider, model, first, responseModel }) => {
    it.each([
      ['textStream', false], ['textStream', true], ['fullStream', false], ['fullStream', true],
    ] as const)('returns %s during a read (already received text %s)', async (view, received) => {
      const closed = keepWriting(received ? sse(...first) : '');
      const onFallback = vi.fn();
      const onAfterGeneration = vi.fn();
      const result = streamText({
        ...call(), provider, model, onFallback, onAfterGeneration, cacheDiagnostics: { previousMessageId: 'seed' },
        fallbackProviders: [{ provider: 'openai', model: 'gpt-4.1', apiKey: 'test-key', baseUrl: url }],
      });
      const reader = result[view][Symbol.asyncIterator]();
      if (received) {
        expect((await reader.next()).value).toEqual(view === 'textStream' ? 'Hello' : { type: 'text', text: 'Hello' });
      }
      const pull = reader.next();
      await waiting();
      await closePending(reader, pull, closed);
      expect(await result.text).toBe(received ? 'Hello' : '');
      expect(await result.usage).toEqual(zero);
      expect(await result.finishReason).toBe('stop');
      expect(await result.provider).toBe(provider);
      expect(await result.model).toBe(model);
      expect(await result.responseModel).toBe(received ? responseModel : undefined);
      expect(await result.serviceTier).toBeUndefined();
      expect(await result.toolCalls).toEqual([]);
      expect(await result.refusal).toBeUndefined();
      expect(await result.fallback).toEqual({
        fired: false, finalProvider: provider, finalModel: model, hops: [{ provider, model, ok: true }],
      });
      expect(await result.cacheDiagnostics).toBeNull();
      expect(await result.providerMessageId).toBeNull();
      expect(onFallback).not.toHaveBeenCalled();
      expect(onAfterGeneration).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['openai', 'gpt-4o'],
    ['anthropic', 'claude-sonnet-5-5'],
    ['gemini', 'gemini-3.8-flash'],
  ])('rests the %s key a status names, and sends nothing with the next, when closed before the body of the error', async (provider, model) => {
    keyFailures = ['quota'];
    const asked = bodyAskedFor(429);
    const closed = keepWriting('', undefined, 429);
    const onAttempt = vi.fn();
    const result = streamText({ ...call(), apiKey: 'key-1,key-2', provider, model, maxAttempts: 2, onAttempt });
    const reader = result.fullStream[Symbol.asyncIterator]();
    const pull = reader.next();
    await asked;
    await closePending(reader, pull, closed);
    expect(await result.finishReason).toBe('stop');
    if (provider === 'openai') expect(onAttempt.mock.calls.map(([outcome]) => outcome.status)).toEqual([429]);
  });

  it('counts a reader that leaves between two reads as the first stop', async () => {
    const closed = keepWriting(sse(...anthropicAnswer.first));
    const controller = new AbortController();
    const result = streamText({
      ...call(), provider: 'anthropic', model: 'claude-sonnet-5-5', abortSignal: controller.signal,
    });
    const reader = result.fullStream[Symbol.asyncIterator]();
    expect((await reader.next()).value).toEqual({ type: 'text', text: 'Hello' });
    const leftAt = performance.now();
    const closing = reader.return!();
    controller.abort(new Error('caller stopped'));
    await closed(leftAt);
    await closing;
    expect(await result.finishReason).toBe('stop');
    expect(await result.text).toBe('Hello');
  });

  it('leaves the reservation for reconciliation as on break, without charging an abort estimate', async () => {
    const closed = keepWriting(sse(...anthropicAnswer.first));
    const meter = {
      reserve: vi.fn().mockResolvedValue({ status: 'reserved', expiresAt: Date.now() + 60_000 }),
      settle: vi.fn(), heartbeat: vi.fn(), reconcile: vi.fn(), snapshot: vi.fn(), setAllowance: vi.fn(),
    };
    const result = streamText({
      ...call(), provider: 'anthropic', model: 'claude-sonnet-5-5', maxTokens: 128,
      budget: { maxCostUSD: 100, meter, accountId: 'chat' },
    });
    const reader = result.textStream[Symbol.asyncIterator]();
    expect((await reader.next()).value).toBe('Hello');
    await closePending(reader, reader.next(), closed);
    expect(await result.usage).toEqual(zero);
    expect(meter.reserve).toHaveBeenCalledOnce();
    expect(meter.settle).not.toHaveBeenCalled();
  });

  it('cancels a web reader waiting for the first text', async () => {
    const closed = keepWriting('');
    const result = streamText(call());
    const reader = ReadableStream.from(result.textStream).getReader();
    const pull = reader.read();
    await waiting();
    const leftAt = performance.now();
    const closing = reader.cancel();
    await closed(leftAt);
    await closing;
    expect(await pull).toMatchObject({ done: true });
    expect(await result.finishReason).toBe('stop');
  });

  it.each(['plan', 'prompt'])('interrupts the %s request before its whole answer', async (mode) => {
    const closed = keepWriting('');
    const result = streamText({
      ...call(), planning: mode === 'plan', toolMode: 'prompt',
      tools: { lookup: { description: 'Look up a word.', execute: async () => 'found' } },
    });
    const reader = result.fullStream[Symbol.asyncIterator]();
    const pull = reader.next();
    await waiting();
    await closePending(reader, pull, closed);
    expect(await result.finishReason).toBe('stop');
  });

  it('leaves a retry wait without sending the next attempt', async () => {
    reply = (res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' });
      res.end(JSON.stringify({ error: { message: 'slow down' } }));
    };
    const onAttempt = vi.fn();
    const result = streamText({ ...call(), maxAttempts: 2, onAttempt });
    const reader = result.textStream[Symbol.asyncIterator]();
    const pull = reader.next();
    await vi.waitFor(() => expect(onAttempt).toHaveBeenCalledTimes(1));
    const leftAt = performance.now();
    await reader.return!();
    expect(await pull).toMatchObject({ done: true });
    expect(performance.now() - leftAt).toBeLessThan(1000);
    expect(await result.finishReason).toBe('stop');
  });

  it.each(['reader', 'caller'])('lets a running tool finish without starting another request (the %s stops)', async (who) => {
    const tool = { index: 0, id: 'call1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
    reply = (res) => res.end(sse({
      ...chat(''), choices: [{ index: 0, delta: { tool_calls: [tool] }, finish_reason: 'tool_calls' }],
    }, '[DONE]'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let finished = false;
    const execute = vi.fn(async () => {
      await gate;
      finished = true;
      return 'found';
    });
    const controller = new AbortController();
    const result = streamText({ ...call(), maxSteps: 2, tools: { lookup: { execute } }, abortSignal: controller.signal });
    const reader = result.fullStream[Symbol.asyncIterator]();
    expect((await reader.next()).value).toMatchObject({ type: 'tool-call' });
    const pull = reader.next();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    if (who === 'caller') controller.abort(new Error('caller stopped'));
    const closing = reader.return!();
    release();
    await closing;
    if (who === 'reader') expect(await pull).toMatchObject({ done: true });
    else await pull;
    expect(finished).toBe(true);
    expect(await result.finishReason).toBe(who === 'reader' ? 'tool-calls' : 'error');
  });

  it('starts no tool once the reader has left while its hook was deciding', async () => {
    const tool = { index: 0, id: 'call1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
    reply = (res) => res.end(sse({
      ...chat(''), choices: [{ index: 0, delta: { tool_calls: [tool] }, finish_reason: 'tool_calls' }],
    }, '[DONE]'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let deciding!: () => void;
    const asked = new Promise<void>((resolve) => { deciding = resolve; });
    const execute = vi.fn(async () => 'found');
    const result = streamText({
      ...call(), maxSteps: 2, tools: { lookup: { execute } },
      onBeforeToolExecution: async (asking) => {
        deciding();
        await gate;
        return asking;
      },
    });
    const reader = result.fullStream[Symbol.asyncIterator]();
    expect((await reader.next()).value).toMatchObject({ type: 'tool-call' });
    const pull = reader.next();
    await asked;
    const closing = reader.return!();
    release();
    await closing;
    expect(await pull).toMatchObject({ done: true });
    expect(execute).not.toHaveBeenCalled();
    expect(await result.toolCalls).toEqual([]);
  });

  it.each([true, false])('interrupts a standalone guard read (filtering %s)', async (filtering) => {
    const closed = keepWriting('');
    const controller = new AbortController();
    const result = streamText({ ...call(), abortSignal: controller.signal });
    const reader = filtering ? guardStream(result.textStream) : createGuardPipeline({ pii: false }).guardStream(result.textStream);
    const pull = reader.next();
    await waiting();
    const closing = closePending(reader, pull, closed);
    controller.abort();
    await closing;
    expect(await result.finishReason).toBe('stop');
  });

  it.each(['textStream', 'fullStream'] as const)('rejects only the throw into %s', async (view) => {
    const closed = keepWriting('');
    const result = streamText(call());
    const reader = result[view][Symbol.asyncIterator]();
    const pull = reader.next();
    await waiting();
    const error = new Error('chat closed');
    const leftAt = performance.now();
    const thrown = expect(reader.throw!(error)).rejects.toBe(error);
    await closed(leftAt);
    await thrown;
    expect(await pull).toMatchObject({ done: true });
    expect(await result.finishReason).toBe('stop');
  });

  it.each(['before', 'after'])('honors the first stop when the caller aborts %s return()', async (order) => {
    const closed = keepWriting(sse(...anthropicAnswer.first));
    const controller = new AbortController();
    const result = streamText({
      ...call(), provider: 'anthropic', model: 'claude-sonnet-5-5', abortSignal: controller.signal,
    });
    const reader = result.fullStream[Symbol.asyncIterator]();
    expect((await reader.next()).value).toEqual({ type: 'text', text: 'Hello' });
    const pull = reader.next();
    const reason = new Error('caller stopped');
    const leftAt = performance.now();
    if (order === 'before') controller.abort(reason);
    const closing = reader.return!();
    if (order === 'after') controller.abort(reason);
    await closed(leftAt);
    await closing;
    if (order === 'before') {
      expect((await pull).value.error).toBe(reason);
      expect(await result.finishReason).toBe('error');
      expect(await result.usage).toMatchObject({ promptTokens: 3, completionTokensEstimated: true });
    } else {
      expect(await pull).toMatchObject({ done: true });
      expect(await result.finishReason).toBe('stop');
      expect(await result.usage).toEqual(zero);
    }
    expect(await result.text).toBe('Hello');
  });

  it.each(['legacy', 'gmi'] as const)('closes a %s session mid-answer', async (runtime) => {
    const closed = keepWriting(sse(...chatAnswer.first));
    const a = agent({ ...sessionOptions(), runtime, memory: false });
    try {
      const result = a.session('chat').stream('Hi');
      const reader = result.textStream[Symbol.asyncIterator]();
      expect((await reader.next()).value).toBe('Hello');
      await closePending(reader, reader.next(), closed);
      expect(await result.text).toBe('Hello');
      expect(await result.finishReason).toBe('stop');
    } finally {
      await a.close();
    }
  });

  it('drops text the output guard was holding when its reader left', async () => {
    const closed = keepWriting(sse(...chatAnswer.first));
    const result = streamText({
      ...call(),
      guards: {
        context: { userId: 'u', sessionId: 'chat' },
        services: [{ id: 'check', evaluateOutput: async () => null }],
      },
    });
    const reader = result.textStream[Symbol.asyncIterator]();
    const pull = reader.next();
    await waiting();
    await result.provider; // The inner stream delivered the text to the guards.
    await closePending(reader, pull, closed);
    expect(await result.text).toBe('');
    expect(await result.finishReason).toBe('stop');
    expect(await result.guardReport).toBeDefined();
  });

  it.each(['partialObjectStream', 'elementStream'] as const)('closes only the last object reader (%s first)', async (view) => {
    const closed = keepWriting('');
    const result = streamObject({ ...call(), schema: z.object({ items: z.array(z.number()) }), elements: 'items' });
    const first = result[view][Symbol.asyncIterator]();
    const last = result[view === 'elementStream' ? 'partialObjectStream' : 'elementStream'][Symbol.asyncIterator]();
    const firstPull = first.next();
    const lastPull = last.next();
    await waiting();
    await first.return!();
    expect(await firstPull).toMatchObject({ done: true });
    // The other reader still gets what the server sends next.
    pending.write(sse(chat('{"items":[1,2')));
    expect((await lastPull).done).toBe(false);
    await closePending(last, last.next(), closed);
    await expect(result.object).rejects.toThrow('reading stopped');
    expect(await result.text).toBe('{"items":[1,2');
    expect(await result.usage).toEqual(zero);
    expect(await result.reportedUsage).toBeUndefined();
    expect(await result.skipped).toBe(0);
  });
});

it('ends every read an object reader had waiting when it left, while the other reader goes on', async () => {
  const closed = keepWriting(sse(chat('{"items":[1,2')));
  const result = streamObject({
    ...sessionOptions(), prompt: 'Hi', schema: z.object({ items: z.array(z.number()) }), elements: 'items',
  });
  const partials = result.partialObjectStream[Symbol.asyncIterator]();
  expect((await partials.next()).done).toBe(false);
  const elements = result.elementStream[Symbol.asyncIterator]();
  const reads = [elements.next(), elements.next(), elements.return!()];
  expect((await Promise.all(reads)).at(-1)).toMatchObject({ done: true });
  expect(pending.destroyed).toBe(false);
  const leftAt = performance.now();
  await partials.return!();
  await closed(leftAt);
  await expect(result.object).rejects.toThrow('reading stopped');
});

it('leaves a call whose route is never decided, with no usage event', async () => {
  const events: LlmUsageEvent[] = [];
  setGlobalLlmObserver((event) => { events.push(event); });
  const result = streamText({
    ...sessionOptions(), prompt: 'Hi', router: { selectModel: () => new Promise<never>(() => undefined) } as never,
  });
  const reader = result.textStream[Symbol.asyncIterator]();
  const pull = reader.next();
  await delay(20);
  await reader.return!();
  expect(await pull).toMatchObject({ done: true });
  expect(await result.text).toBe('');
  expect(await result.finishReason).toBe('stop');
  expect(sockets).toHaveLength(0);
  setGlobalLlmObserver(null);
  expect(events).toEqual([]);
});

it.each(['rejects at the stop', 'never answers'])('reports no failure and no block for a guard that the leaving reader cut short (it %s)', async (guard) => {
  reply = (res) => res.end(sse(chat('Hello'), chat('', 'stop'), '[DONE]'));
  const warn = vi.fn();
  setLoggerFactory(() => ({ info: vi.fn(), warn, error: vi.fn() }));
  let judging!: () => void;
  const started = new Promise<void>((resolve) => { judging = resolve; });
  const slow: IGuardrailService = {
    id: 'slow',
    config: { failClosed: true },
    evaluateOutput: ({ chunk, deadlineSignal }) => new Promise((resolve, reject) => {
      if (chunk.type !== AgentOSResponseChunkType.FINAL_RESPONSE) return resolve(null);
      if (guard === 'rejects at the stop') deadlineSignal!.addEventListener('abort', () => reject(new Error('request aborted')), { once: true });
      judging();
    }),
  };
  const onVerdict = vi.fn();
  try {
    const result = streamText({
      ...sessionOptions(), prompt: 'Hi', guards: { services: [slow], context: { userId: 'u1', sessionId: 's1' }, onVerdict },
    });
    const reader = result.textStream[Symbol.asyncIterator]();
    const pull = reader.next();
    await started;
    await reader.return!();
    expect(await pull).toMatchObject({ done: true });
    expect(await result.text).toBe('');
    expect((await result.guardReport)?.output).toEqual([]);
    expect(onVerdict).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('guardrail.failed');
  } finally {
    resetLoggerFactory();
  }
});

it.each([true, false])('keeps a closed session turn when some of its answer was read (read %s)', async (read) => {
  const closed = keepWriting(read ? sse(...chatAnswer.first) : '');
  const memoryProvider = { observe: vi.fn() };
  const a = agent({ ...sessionOptions(), memoryProvider });
  try {
    const session = a.session('chat');
    const result = session.stream('Hi');
    const reader = result.textStream[Symbol.asyncIterator]();
    if (read) expect((await reader.next()).value).toBe('Hello');
    const pull = reader.next();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    await closePending(reader, pull, closed);
    expect(await result.finishReason).toBe('stop');
    expect(await result.text).toBe(read ? 'Hello' : '');
    expect(session.messages().map(({ role, content }) => [role, content])).toEqual(read ? [['user', 'Hi'], ['assistant', 'Hello']] : []);
    expect(memoryProvider.observe).toHaveBeenCalledTimes(read ? 2 : 0);
  } finally {
    await a.close();
  }
});

it('keeps nothing of a session turn closed during its tool round, before any word', async () => {
  const tool = { index: 0, id: 'call1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
  reply = (res) => res.end(sse({
    ...chat(''), choices: [{ index: 0, delta: { tool_calls: [tool] }, finish_reason: 'tool_calls' }],
  }, '[DONE]'));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const execute = vi.fn(async () => {
    await gate;
    return 'found';
  });
  const a = agent({ ...sessionOptions(), maxSteps: 2, tools: { lookup: { description: 'Look up a word.', execute } } });
  try {
    const session = a.session('chat');
    const result = session.stream('Hi');
    const reader = result.textStream[Symbol.asyncIterator]();
    const pull = reader.next();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    const closing = reader.return!();
    release();
    await closing;
    expect(await pull).toMatchObject({ done: true });
    expect(await result.text).toBe('');
    expect(session.messages()).toEqual([]);
    expect(sockets).toHaveLength(1);
  } finally {
    await a.close();
  }
});

it('ends the session stream of a reader that stays on an error when the other one cut the turn', async () => {
  const closed = keepWriting(sse(...chatAnswer.first));
  const a = agent({ ...sessionOptions(), runtime: 'gmi', memory: false });
  try {
    const result = a.session('chat').stream('Hi');
    const parts: StreamPart[] = [];
    const staying = (async () => { for await (const part of result.fullStream) parts.push(part); })();
    const leaving = result.textStream[Symbol.asyncIterator]();
    expect((await leaving.next()).value).toBe('Hello');
    const leftAt = performance.now();
    await leaving.return!();
    await closed(leftAt);
    await staying;
    expect(parts.map((part) => part.type)).toEqual(['text', 'error']);
  } finally {
    await a.close();
  }
});

it('keeps an earlier caller abort on a pending GMI session read', async () => {
  const closed = keepWriting('');
  const a = agent({ ...sessionOptions(), runtime: 'gmi', memory: false });
  try {
    const controller = new AbortController();
    const result = a.session('chat').stream('Hi', { abortSignal: controller.signal });
    const reader = result.fullStream[Symbol.asyncIterator]();
    const pull = reader.next();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const reason = new Error('caller stopped');
    const leftAt = performance.now();
    controller.abort(reason);
    await reader.return!();
    await closed(leftAt);
    expect((await pull).value.error).toBe(reason);
    expect(await result.finishReason).toBe('error');
    expect(await reader.next()).toMatchObject({ done: true });
  } finally {
    await a.close();
  }
});

it('settles a session closed during its history check without starting a request', async () => {
  let release!: (value: 'keep') => void;
  const checking = new Promise<'keep'>((resolve) => { release = resolve; });
  const memoryProvider = { [MEMORY_TURN_CHECK]: vi.fn(() => checking), observe: vi.fn() };
  const a = agent({ ...sessionOptions(), memoryProvider });
  try {
    const result = a.session('chat').stream('Hi');
    const reader = result.textStream[Symbol.asyncIterator]();
    const pull = reader.next();
    await vi.waitFor(() => expect(memoryProvider[MEMORY_TURN_CHECK]).toHaveBeenCalledOnce());
    await reader.return!();
    expect(await pull).toMatchObject({ done: true });
    expect(await result.finishReason).toBe('stop');
    expect(await result.text).toBe('');
    expect(memoryProvider.observe).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
  } finally {
    release('keep');
    await a.close();
  }
});

it.each([true, false])('closes the active fallback without starting another one or recording another failure (read %s)', async (read) => {
  const closed = keepWriting(read ? sse(...anthropicAnswer.first) : '');
  const stall = reply;
  reply = (res) => {
    if (sockets.length > 1) return stall(res);
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'unavailable' } }));
  };
  const failures = vi.spyOn(globalLLMProviderHealth, 'recordFailure');
  const onFallback = vi.fn();
  try {
    const result = streamText({
      provider: 'openai', model: 'gpt-4o', prompt: 'Hi', apiKey: 'test-key', baseUrl: url, maxAttempts: 1, onFallback,
      fallbackProviders: [
        { provider: 'anthropic', model: 'claude-sonnet-5-5', apiKey: 'test-key', baseUrl: url },
        { provider: 'openai', model: 'gpt-4.1', apiKey: 'test-key', baseUrl: url },
      ],
    });
    const reader = result.textStream[Symbol.asyncIterator]();
    if (read) expect((await reader.next()).value).toBe('Hello');
    const pull = reader.next();
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    await closePending(reader, pull, closed);
    expect(await result.text).toBe(read ? 'Hello' : '');
    expect(await result.provider).toBe('anthropic');
    expect(await result.model).toBe('claude-sonnet-5-5');
    expect(await result.finishReason).toBe('stop');
    expect(await result.fallback).toMatchObject({ fired: true, finalProvider: 'anthropic' });
    expect(sockets).toHaveLength(2);
    expect(failures).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledTimes(1);
  } finally {
    failures.mockRestore();
    globalLLMProviderHealth.reset();
  }
});

it('keeps a finished answer draining on its socket after a late return', async () => {
  reply = (res) => res.write(untilStop);
  const result = streamText({
    provider: 'anthropic', model: 'claude-sonnet-5-5', prompt: 'Hi', apiKey: 'test-key', baseUrl: url, fallbackProviders: [],
  });
  const reader = result.fullStream[Symbol.asyncIterator]();
  while (!(await reader.next()).done) { /* read through the stop reason */ }
  await reader.return!();
  await delay(50);
  expect(pending.destroyed).toBe(false);
  pending.end(sse({ type: 'message_stop' }));
  expect(await result.text).toBe('Hello world');
  expect(await result.finishReason).toBe('stop');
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
