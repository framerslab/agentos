/** The same requests through each provider's public methods and real HTTP client. */
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLoggerFactory, setLogger } from '../../../logging/loggerFactory.js';
import type { ChatMessage, IProvider, ModelCompletionOptions } from '../IProvider';
import { AnthropicProvider } from '../implementations/AnthropicProvider';
import { GeminiProvider } from '../implementations/GeminiProvider';
import { MistralProvider } from '../implementations/MistralProvider';
import { OllamaProvider } from '../implementations/OllamaProvider';
import { OpenAIProvider } from '../implementations/OpenAIProvider';
import { OpenRouterProvider } from '../implementations/OpenRouterProvider';
import { RequestyProvider } from '../implementations/RequestyProvider';
import * as backoff from '../implementations/retry-backoff.js';
import * as streamBody from '../stream-error-body.js';
import { startProviderStub, type ProviderStub, type StubAnswer } from './helpers/providerStub';

const messages: ChatMessage[] = [{ role: 'user', content: 'Hi' }];
const model = 'm-1';
const message = { role: 'assistant', content: 'ok' };
const chat = { id: 'c1', created: 1, model };
const chatWire = {
  path: '/chat/completions',
  header: 'authorization',
  whole: { json: { ...chat, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }] } },
  stream: { sse: [
    { ...chat, object: 'chat.completion.chunk', choices: [{ index: 0, delta: message, finish_reason: null }] },
    { ...chat, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    '[DONE]',
  ] },
};
const gemini = { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
const anthropic = {
  id: 'msg_1', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 },
};
const anthropicStream = { sse: [
  { type: 'message_start', message: { ...anthropic, content: [], stop_reason: null } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
] };
const ollama = { json: { model, message, created_at: '2026-01-01T00:00:00Z', done: true } };

interface ProviderCase {
  name: string;
  make: () => IProvider;
  path: string;
  streamPath?: string;
  header?: string;
  whole: StubAnswer;
  stream: StubAnswer;
  streamCompletions?: boolean;
  retries: 'both' | 'whole' | 'neither';
  /** The codes for a 402, 413 or 422 on the two paths. */
  rejection: readonly [whole: string, stream: string];
}

const openAIRejection = ['API_SERVER_ERROR', 'API_SERVER_ERROR'] as const;
const streamRejection = ['API_REQUEST_FAILED', 'STREAM_CONNECTION_FAILED'] as const;
const providers: ProviderCase[] = [
  { name: 'OpenAI', make: () => new OpenAIProvider(), ...chatWire, retries: 'both', rejection: openAIRejection },
  { name: 'Mistral', make: () => new MistralProvider(), ...chatWire, retries: 'both', rejection: openAIRejection },
  // Gemini's public stream leaves the next attempt to fallback. Only a key hop repeats the request.
  {
    name: 'Gemini', make: () => new GeminiProvider(), header: 'x-goog-api-key', retries: 'whole',
    path: `/models/${model}:generateContent`, streamPath: `/models/${model}:streamGenerateContent`,
    whole: { json: gemini }, stream: { sse: [gemini] }, rejection: streamRejection,
  },
  // Anthropic can assemble a whole answer from events. Its public stream only hops keys before output.
  ...[false, true].map((streamCompletions) => ({
    name: `Anthropic (streamCompletions ${streamCompletions})`, make: () => new AnthropicProvider(),
    path: '/v1/messages', header: 'x-api-key', streamCompletions, retries: 'whole' as const,
    whole: streamCompletions ? anthropicStream : { json: anthropic }, stream: anthropicStream,
    rejection: streamCompletions ? ['STREAM_CONNECTION_FAILED', 'STREAM_CONNECTION_FAILED'] as const : streamRejection,
  })),
  { name: 'OpenRouter', make: () => new OpenRouterProvider(), ...chatWire, retries: 'both', rejection: ['API_REQUEST_FAILED', 'API_REQUEST_FAILED'] },
  // Requesty's loop only moves a request to another key.
  { name: 'Requesty', make: () => new RequestyProvider(), ...chatWire, retries: 'neither', rejection: ['API_REQUEST_FAILED', 'api_error'] },
  // Ollama sends one local request and has no key pool.
  { name: 'Ollama', make: () => new OllamaProvider(), path: '/api/chat', whole: ollama, stream: ollama, retries: 'neither', rejection: streamRejection },
];

let stub: ProviderStub;
const realWait = backoff.waitForRetry;
const retries: Record<string, unknown>[] = [];
beforeAll(async () => {
  stub = await startProviderStub({ 'GET /models': { json: { data: [] } }, 'GET /': { json: {} } });
});
afterAll(() => stub.close());
beforeEach(() => {
  stub.reset();
  retries.length = 0;
  setLogger(pino({ level: 'warn', base: undefined }, { write(line: string) {
    const entry = JSON.parse(line);
    if (entry.event === 'llm.retry') retries.push(entry);
  } }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  // Keep fetch, axios and their timers real. Only the timing and cancellation cases need to sleep.
  vi.spyOn(backoff, 'waitForRetry').mockResolvedValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetLoggerFactory();
  expect(stub.unexpected).toEqual([]);
});

const final = [402, 413, 422];
const transient = [408, 409, 429, 503];
const reason = 'The vendor refused this request';
const errorBody = { error: { message: reason, code: 422, type: 'invalid_request_error', status: 'INVALID_ARGUMENT' } };

describe.each(providers)('$name', (row) => {
  for (const stream of [false, true]) {
    describe(stream ? 'stream' : 'whole answer', () => {
      const route = 'POST ' + (stream ? row.streamPath ?? row.path : row.path);
      const good = stream ? row.stream : row.whole;
      const resends = row.retries === 'both' || (!stream && row.retries === 'whole');
      const throughOpenAI = row.name === 'OpenAI' || row.name === 'Mistral';
      const header = row.header;
      const failure = (status: number): StubAnswer => ({
        status, json: row.name === 'Ollama' ? { error: reason } : { error: { message: reason } },
      });
      const onAttempt = vi.fn();
      let provider: IProvider;
      beforeEach(() => {
        provider = row.make();
        onAttempt.mockClear();
      });
      afterEach(() => provider.shutdown());

      async function ask(options: ModelCompletionOptions = {}, pool = false) {
        await provider.initialize({
          baseURL: stub.origin, streamCompletions: row.streamCompletions,
          apiKey: header ? (pool ? 'fixture-a,fixture-b' : 'fixture-a') : undefined,
          keyPool: { strategy: 'ordered' },
        });
        const params = { onAttempt, ...options };
        if (!stream) {
          const answer = await provider.generateCompletion(model, messages, params);
          return answer.choices[0]?.message.content;
        }
        let text = '';
        for await (const chunk of provider.generateCompletionStream(model, messages, params)) {
          if (chunk.error) throw chunk;
          text += chunk.responseTextDelta ?? '';
        }
        return text;
      }

      async function expectOneSend(status: number, options?: ModelCompletionOptions) {
        stub.queue(route, failure(status), good);
        // Requesty reports the HTTP status on its final error chunk.
        const result = expect(ask(options)).rejects;
        const code = row.rejection[stream ? 1 : 0];
        if (stream && row.name === 'Requesty') {
          await result.toMatchObject({ isFinal: true, error: { type: code, code: status, message: expect.stringContaining(reason) } });
        } else {
          await result.toMatchObject({
            httpStatus: status, message: expect.stringContaining(reason),
            ...(final.includes(status) ? { code } : {}),
          });
        }
        expect(stub.sent(route)).toHaveLength(1);
        expect(backoff.waitForRetry).not.toHaveBeenCalled();
        if (throughOpenAI) {
          expect(onAttempt.mock.calls).toEqual([[{ attempt: 1, status, ok: false }]]);
        }
      }

      it.each(final)('ends on the first %i', (status) => expectOneSend(status));
      it.each(transient)('sends once on %i with maxAttempts 1', (status) => expectOneSend(status, { maxAttempts: 1 }));

      it('rejects an error-only 200 instead of returning an empty answer', async () => {
        stub.queue(route, { json: errorBody });
        const result = expect(ask({ maxAttempts: 1 })).rejects;
        if (good.sse) {
          // A JSON body on an SSE route ends without a single event.
          await result.toMatchObject(stream && !throughOpenAI
            ? { isFinal: true, error: { code: 'NETWORK_ERROR' } }
            : { code: 'NETWORK_ERROR' });
        } else if (row.streamCompletions === false) {
          // Anthropic's JSON mapper throws on the missing content array.
          await result.toBeInstanceOf(Error);
        } else if (row.name === 'Gemini') {
          await result.toMatchObject({
            name: 'GeminiProviderError', code: 'API_REQUEST_FAILED', message: reason,
            httpStatus: 422, geminiErrorStatus: 'INVALID_ARGUMENT', details: errorBody,
          });
        } else if (row.name === 'Ollama' && !stream) {
          // Ollama's whole answer expects a string in the error field.
          await result.toMatchObject({ code: 'API_REQUEST_FAILED' });
        } else {
          await result.toMatchObject(stream
            ? { isFinal: true, error: { message: reason } }
            : { message: expect.stringContaining(reason) });
        }
        expect(stub.sent(route)).toHaveLength(1);
      });

      if (good.sse) {
        it('surfaces the error in a 200 with a single error event', async () => {
          const event = row.streamCompletions === undefined ? errorBody : { type: 'error', ...errorBody };
          stub.queue(route, { sse: [event] }, good);
          await expect(ask()).rejects.toMatchObject(stream && !throughOpenAI
            ? { isFinal: true, error: { message: expect.stringContaining(reason) } }
            : { message: expect.stringContaining(reason) });
          expect(stub.sent(route)).toHaveLength(1);
        });
      }

      if (header) {
        it('moves a 402 to the second key inside the first attempt', async () => {
          stub.queue(route, failure(402), good);
          await expect(ask({ maxAttempts: 1 }, true)).resolves.toBe('ok');
          const prefix = header === 'authorization' ? 'Bearer ' : '';
          expect(stub.sent(route).map((req) => req.headers[header])).toEqual([prefix + 'fixture-a', prefix + 'fixture-b']);
          expect(backoff.waitForRetry).not.toHaveBeenCalled();
          if (throughOpenAI) expect(onAttempt.mock.calls).toEqual([[{ attempt: 1, status: 200, ok: true }]]);
        });
      }

      if (!resends) {
        it.each(transient)('does not resend a %i', (status) => expectOneSend(status));
        return;
      }

      it('stops on a 422 even when the error body is JSON null', async () => {
        stub.queue(route, { status: 422, json: null }, good);
        await expect(ask()).rejects.toBeInstanceOf(Error);
        expect(stub.sent(route)).toHaveLength(1);
        expect(backoff.waitForRetry).not.toHaveBeenCalled();
      });

      it.each(transient)('returns the next answer after a %i', async (status) => {
        // On a conflict only OpenRouter takes the header. The HTTP status also outranks an error type in the body.
        const first = status === 409
          ? { status, headers: { 'Retry-After': '4' }, json: { error: { type: 'invalid_request_error', message: reason } } }
          : failure(status);
        stub.queue(route, first, good);
        await expect(ask()).resolves.toBe('ok');
        expect(stub.sent(route)).toHaveLength(2);
        expect(backoff.waitForRetry).toHaveBeenCalledTimes(1);
        const [waitMs] = vi.mocked(backoff.waitForRetry).mock.calls[0];
        expect(waitMs).toBeGreaterThan(0);
        if (status === 409 && row.name === 'OpenRouter') expect(waitMs).toBe(4000);
        else expect(waitMs).toBeLessThanOrEqual(1000);
        expect(retries).toEqual([expect.objectContaining({ provider: provider.providerId, status, attempt: 1, waitMs })]);
        if (throughOpenAI) {
          expect(onAttempt.mock.calls).toEqual([
            [{ attempt: 1, status, ok: false }],
            [{ attempt: 2, status: 200, ok: true }],
          ]);
        }
      });

      it('waits a full second after a 429 with Retry-After 1', async () => {
        vi.mocked(backoff.waitForRetry).mockImplementation(realWait);
        let first = 0;
        let second = 0;
        stub.queue(route, () => {
          first = Date.now();
          return { ...failure(429), headers: { 'Retry-After': '1' } };
        }, () => {
          second = Date.now();
          return good;
        });
        await expect(ask()).resolves.toBe('ok');
        expect(backoff.waitForRetry).toHaveBeenCalledWith(1000, undefined);
        expect(second - first).toBeGreaterThanOrEqual(1000);
        expect(stub.sent(route)).toHaveLength(2);
      });

      it('sends nothing after the caller aborts during backoff', async () => {
        const controller = new AbortController();
        vi.mocked(backoff.waitForRetry).mockImplementationOnce((ms, signal) => {
          const waiting = realWait(ms, signal);
          queueMicrotask(() => controller.abort());
          return waiting;
        });
        stub.queue(route, failure(503), good);
        await expect(ask({ abortSignal: controller.signal })).rejects.toMatchObject(stream
          ? { isFinal: true, error: { type: 'abort' } }
          : { code: 'REQUEST_ABORTED' });
        expect(backoff.waitForRetry).toHaveBeenCalledWith(expect.any(Number), controller.signal);
        expect(stub.sent(route)).toHaveLength(1);
      });
    });
  }
});

it('keeps the usage of a failed Responses result when a 422 ends the call', async () => {
  const provider = new OpenAIProvider();
  const onAttempt = vi.fn();
  const usage = { input_tokens: 3, output_tokens: 1, total_tokens: 4 };
  stub.queue('POST /responses',
    { json: { status: 'failed', error: { code: 'server_error', message: 'Overloaded' }, usage } },
    { status: 422, json: errorBody },
  );
  await provider.initialize({ baseURL: stub.origin, apiKey: 'fixture-a' });
  try {
    await expect(provider.generateCompletion('gpt-5.5-pro', messages, { onAttempt })).rejects.toMatchObject({
      name: 'OpenAIProviderError', code: 'API_SERVER_ERROR', httpStatus: 422, message: reason,
      details: { ...errorBody, usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 } },
    });
    expect(onAttempt.mock.calls).toEqual([
      [{ attempt: 1, status: 200, ok: true }],
      [{ attempt: 2, status: 422, ok: false }],
    ]);
    expect(stub.sent('POST /responses')).toHaveLength(2);
  } finally {
    await provider.shutdown();
  }
});

describe('Ollama streamed HTTP errors', () => {
  let provider: OllamaProvider;
  beforeEach(async () => {
    provider = new OllamaProvider();
    await provider.initialize({ baseURL: stub.origin.replace('://', '://user:fixture-pass@'), apiKey: 'fixture-key' });
  });
  afterEach(() => provider.shutdown());

  it('keeps the parsed body and masks echoed credentials in the message and details', async () => {
    stub.queue('POST /api/chat', { status: 404, json: {
      error: "model 'qwen3' not found at user:fixture-pass", nested: { value: 'fixture-key' },
    } });
    const message = "model 'qwen3' not found at [redacted]";
    const error = await provider.generateCompletionStream(model, messages, {}).next().catch((error: unknown) => error);
    expect(error).toMatchObject({
      name: 'OllamaProviderError', code: 'STREAM_CONNECTION_FAILED', httpStatus: 404, message,
      details: { responseData: { error: message, nested: { value: '[redacted]' } } },
    });
    expect(JSON.stringify(error)).not.toMatch(/fixture-pass|fixture-key/);
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('fixture-pass');
  });

  it('masks a credential cut by the error body limit', async () => {
    const partial = 'user:fixture-pa';
    const start = '{"error":"';
    const padding = 'x'.repeat(streamBody.MAX_STREAM_ERROR_BODY_BYTES - start.length - partial.length);
    stub.queue('POST /api/chat', { status: 404, json: { error: padding + 'user:fixture-pass' } });
    await expect(provider.generateCompletionStream(model, messages, {}).next()).rejects.toMatchObject({
      details: { responseData: start + padding + '[redacted]' },
    });
  });

  it('ends with the abort chunk if the caller cancels during the error body read', async () => {
    const controller = new AbortController();
    const read = streamBody.readErrorStream;
    vi.spyOn(streamBody, 'readErrorStream').mockImplementationOnce((stream, signal) => {
      const reading = read(stream, signal);
      controller.abort();
      return reading;
    });
    stub.queue('POST /api/chat', { status: 404, json: { error: reason } });
    const chunks = provider.generateCompletionStream(model, messages, { abortSignal: controller.signal });
    await expect(chunks.next()).resolves.toMatchObject({ value: { isFinal: true, error: { type: 'abort' } } });
    await expect(chunks.next()).resolves.toMatchObject({ done: true });
  });
});
