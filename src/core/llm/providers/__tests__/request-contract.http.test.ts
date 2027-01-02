/** The same requests through each provider's public methods and real HTTP client. */
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLoggerFactory, setLogger } from '../../../logging/loggerFactory.js';
import type { ChatMessage, IProvider, ModelCompletionOptions } from '../IProvider';
import { AnthropicProvider } from '../implementations/AnthropicProvider';
import { BF16Provider } from '../implementations/BF16Provider';
import { GeminiProvider } from '../implementations/GeminiProvider';
import { GroqProvider } from '../implementations/GroqProvider';
import { LiteLLMProvider } from '../implementations/LiteLLMProvider';
import { MiniMaxProvider } from '../implementations/MiniMaxProvider';
import { MistralProvider } from '../implementations/MistralProvider';
import { OllamaProvider } from '../implementations/OllamaProvider';
import { OpenAIProvider } from '../implementations/OpenAIProvider';
import { OpenRouterProvider } from '../implementations/OpenRouterProvider';
import { OpperProvider } from '../implementations/OpperProvider';
import { VoightProvider } from '../implementations/VoightProvider';
import { RequestyProvider } from '../implementations/RequestyProvider';
import { TogetherProvider } from '../implementations/TogetherProvider';
import { VeniceProvider } from '../implementations/VeniceProvider';
import { XAIProvider } from '../implementations/XAIProvider';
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
  { name: 'Requesty', make: () => new RequestyProvider(), ...chatWire, retries: 'both', rejection: openAIRejection },
  // Ollama sends one local request and has no key pool.
  { name: 'Ollama', make: () => new OllamaProvider(), path: '/api/chat', whole: ollama, stream: ollama, retries: 'neither', rejection: streamRejection },
];

let stub: ProviderStub;
const realWait = backoff.waitForRetry;
const retries: Record<string, unknown>[] = [];
beforeAll(async () => {
  stub = await startProviderStub({ 'GET /models': { json: { data: [] } }, 'GET /key': { json: { data: {} } }, 'GET /': { json: {} } });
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
      const throughOpenAI = ['OpenAI', 'Mistral', 'Requesty'].includes(row.name);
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
        const code = row.rejection[stream ? 1 : 0];
        await expect(ask(options)).rejects.toMatchObject({
          httpStatus: status, message: expect.stringContaining(reason),
          ...(final.includes(status) ? { code } : {}),
        });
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
          await result.toMatchObject({ name: 'AnthropicProviderError', code: 'API_REQUEST_FAILED', message: reason, httpStatus: 422, details: errorBody });
        } else if (row.name === 'Gemini') {
          await result.toMatchObject({
            name: 'GeminiProviderError', code: 'API_REQUEST_FAILED', message: reason,
            httpStatus: 422, geminiErrorStatus: 'INVALID_ARGUMENT', details: errorBody,
          });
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
        it.each([
          ['with a message', () => failure(402)],
          ['whose body is JSON null', (): StubAnswer => ({ status: 402, json: null })],
        ])('moves a 402 %s to the second key inside the first attempt', async (_what, refused) => {
          stub.queue(route, refused(), good);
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
        await expect(ask()).rejects.toMatchObject({ httpStatus: 422 });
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

it('masks a key split by the Requesty stream error body limit', async () => {
  const provider = new RequestyProvider();
  const start = '{"error":{"message":"';
  const padding = 'x'.repeat(streamBody.MAX_STREAM_ERROR_BODY_BYTES - start.length - 'fixture-'.length);
  stub.queue('POST /chat/completions', { status: 400, json: { error: { message: padding + 'fixture-a' } } });
  try {
    await provider.initialize({ baseURL: stub.origin, apiKey: 'fixture-a' });
    await expect(provider.generateCompletionStream(model, messages, {}).next()).rejects.toMatchObject({
      httpStatus: 400, message: start + padding + '[redacted]',
    });
  } finally {
    await provider.shutdown();
  }
});

it('keeps the charges of every refused Requesty send on the error a call ends with', async () => {
  const provider = new RequestyProvider();
  const route = 'POST /chat/completions';
  stub.queue(route,
    { status: 503, json: { error: { message: 'unavailable' }, usage: { cost: 0.01 } } },
    { status: 503, json: { error: { message: 'unavailable' }, usage: { cost: 0.02 } } },
  );
  try {
    await provider.initialize({ baseURL: stub.origin, apiKey: 'fixture-a' });
    const error = await provider.generateCompletion(model, messages, { maxAttempts: 2 }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ httpStatus: 503 });
    expect((error as { details?: { usage?: { costUSD?: number } } }).details?.usage?.costUSD).toBeCloseTo(0.03, 8);
    expect(stub.sent(route)).toHaveLength(2);
  } finally {
    await provider.shutdown();
  }
});

it.each([false, true])('adds the charges of Requesty sends before success with stream=%s', async stream => {
  const provider = new RequestyProvider();
  const route = 'POST /chat/completions';
  const usage = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, cost: 0.02 };
  stub.queue(route, { status: 429, json: { error: { message: 'busy' }, usage: { cost: 0.01 } } });
  if (stream) {
    // The first send hops, the next one retries and the stream corrects its own price.
    stub.queue(route,
      { status: 503, json: { error: { message: 'unavailable' }, usage: { cost: 0.03 } } },
      { sse: [...chatWire.stream.sse.slice(0, -1), { choices: [], usage: { ...usage, cost: 0 } },
        { error: { message: 'late' }, usage }, '[DONE]'] },
    );
  } else {
    stub.queue(route, { json: { ...chatWire.whole.json, usage } });
  }
  try {
    const apiKey = stream ? 'fixture-a,fixture-b' : 'fixture-a';
    await provider.initialize({ baseURL: stub.origin, apiKey, keyPool: { strategy: 'ordered' } });
    const onAttempt = vi.fn();
    const options = { maxAttempts: 2, onAttempt };
    if (stream) {
      const chunks = [];
      for await (const chunk of provider.generateCompletionStream(model, messages, options)) chunks.push(chunk);
      expect(chunks.at(-1)?.usage?.costUSD).toBeCloseTo(0.06, 8);
    } else {
      const answer = await provider.generateCompletion(model, messages, options);
      expect(answer.usage?.costUSD).toBeCloseTo(0.03, 8);
    }
    expect(onAttempt.mock.calls.map(([outcome]) => outcome.status)).toEqual([stream ? 503 : 429, 200]);
    expect(onAttempt.mock.calls[0][0].usage).toEqual({ cost: stream ? 0.03 : 0.01 });
  } finally {
    await provider.shutdown();
  }
});

it('keeps Requesty headers and the operation id across a retry, and sends only standard tool calls', async () => {
  vi.stubEnv('AGENTOS_OPERATION_ID_HEADER', 'X-Operation-Id');
  const provider = new RequestyProvider();
  const route = 'POST /chat/completions';
  stub.queue(route, { status: 503, json: errorBody }, chatWire.whole);
  const call = { id: 'c', type: 'function' as const, function: { name: 'read', arguments: '{}' } };
  try {
    await provider.initialize({
      baseURL: stub.origin, apiKey: 'fixture-a', defaultModelId: model, siteUrl: 'https://example.org', appName: 'Reader',
    });
    expect((await provider.checkHealth()).isHealthy).toBe(true);
    expect(stub.sent('GET /models')).toHaveLength(2);
    await provider.generateCompletion(model, [
      { role: 'assistant', content: null, tool_calls: [{ ...call, thoughtSignature: 'private' }] },
      { role: 'tool', tool_call_id: 'c', content: 'ready' },
    ], { operationId: 'op-42', maxAttempts: 2 });
    expect(stub.sent(route)).toHaveLength(2);
    for (const req of stub.sent(route)) {
      expect(req.headers).toMatchObject({
        'http-referer': 'https://example.org', 'x-title': 'Reader', 'user-agent': expect.stringContaining('Requesty'),
        'x-operation-id': 'op-42',
      });
      expect(req.json.messages).toEqual([
        { role: 'assistant', content: null, tool_calls: [call] },
        { role: 'tool', tool_call_id: 'c', content: 'ready' },
      ]);
    }
  } finally {
    vi.unstubAllEnvs();
    await provider.shutdown();
  }
});

/** The other providers that send through OpenAI's loop: what a call asks of it has to get there. */
describe.each<[string, () => IProvider]>([
  ['Groq', () => new GroqProvider()],
  ['Together', () => new TogetherProvider()],
  ['xAI', () => new XAIProvider()],
  ['Venice', () => new VeniceProvider()],
  ['bf16.ai', () => new BF16Provider()],
  ['Opper', () => new OpperProvider()],
  ['Voight', () => new VoightProvider()],
  ['LiteLLM', () => new LiteLLMProvider()],
  ['MiniMax', () => new MiniMaxProvider()],
])('%s', (_name, make) => {
  const route = 'POST /chat/completions';
  const onAttempt = vi.fn();
  let provider: IProvider;
  beforeEach(async () => {
    onAttempt.mockClear();
    provider = make();
    await provider.initialize({ baseURL: stub.origin, apiKey: 'fixture-a' });
  });
  afterEach(() => provider.shutdown());

  it('sends a 503 again and a 422 once, and reports each attempt', async () => {
    stub.queue(route, { status: 503, json: errorBody }, chatWire.whole, { status: 422, json: errorBody }, chatWire.whole);
    const answer = await provider.generateCompletion(model, messages, { onAttempt });
    expect(answer.choices[0]?.message.content).toBe('ok');
    await expect(provider.generateCompletion(model, messages, { onAttempt })).rejects.toMatchObject({ httpStatus: 422 });
    expect(stub.sent(route)).toHaveLength(3);
    expect(onAttempt.mock.calls.map(([outcome]) => [outcome.attempt, outcome.status])).toEqual([[1, 503], [2, 200], [1, 422]]);
  });

  it('sends once with maxAttempts 1, whole and streamed', async () => {
    stub.queue(route, { status: 503, json: errorBody }, { status: 503, json: errorBody });
    await expect(provider.generateCompletion(model, messages, { maxAttempts: 1 })).rejects.toMatchObject({ httpStatus: 503 });
    await expect(provider.generateCompletionStream(model, messages, { maxAttempts: 1 }).next()).rejects.toMatchObject({ httpStatus: 503 });
    expect(stub.sent(route)).toHaveLength(2);
  });
});

describe('a Gemini 200 without an answer', () => {
  const route = `POST /models/${model}:generateContent`;
  const usageMetadata = { promptTokenCount: 5, candidatesTokenCount: 0, totalTokenCount: 5 };
  let provider: GeminiProvider;
  beforeEach(async () => {
    provider = new GeminiProvider();
    await provider.initialize({ baseURL: stub.origin, apiKey: 'fixture-a', defaultModelId: model });
  });
  afterEach(() => provider.shutdown());

  it('is the error it reports, with what the request billed and without the key, also beside an empty candidate', async () => {
    stub.queue(route, { json: { error: { code: 503, message: 'fixture-a: no capacity', status: 'UNAVAILABLE' }, candidates: [{}], usageMetadata } });
    const error = await provider.generateCompletion(model, messages, {}).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      name: 'GeminiProviderError', httpStatus: 503, message: '[redacted]: no capacity', details: { usage: { promptTokens: 5 } },
    });
    expect(JSON.stringify(error)).not.toContain('fixture-a');
  });

  it('keeps a 401 from behind the gateway out of the status, which would be held against this key', async () => {
    stub.queue(route, { json: { error: { code: 401, message: 'upstream key refused' } } });
    const error = await provider.generateCompletion(model, messages, {}).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: 'In-body error 401: upstream key refused' });
    expect((error as { httpStatus?: number }).httpStatus).toBeUndefined();
  });

  it('is a blocked prompt first when it names a block reason', async () => {
    stub.queue(route, { json: { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, error: { code: 400, message: 'Rejected' } } });
    await expect(provider.generateCompletion(model, messages, {})).rejects.toMatchObject({ code: 'content_filter' });
  });

  it('fails the health check', async () => {
    stub.queue(route, { json: { error: { code: 503, message: reason } } });
    await expect(provider.checkHealth()).resolves.toMatchObject({ isHealthy: false, details: { message: reason } });
  });
});

describe('an Anthropic error inside a 200', () => {
  const event = (type: string): StubAnswer => ({ sse: [{ type: 'error', error: { type, message: reason } }] });
  const start = async (apiKey: string, streamCompletions = true): Promise<AnthropicProvider> => {
    const provider = new AnthropicProvider();
    await provider.initialize({ baseURL: stub.origin, apiKey, streamCompletions, keyPool: { strategy: 'ordered' } });
    return provider;
  };

  it.each(['billing_error', 'request_too_large'])('of type %s is not sent again, as its HTTP status is not', async (type) => {
    const provider = await start('fixture-a');
    stub.queue('POST /v1/messages', event(type), anthropicStream);
    await expect(provider.generateCompletion(model, messages, {})).rejects.toMatchObject({ anthropicErrorType: type });
    expect(stub.sent('POST /v1/messages')).toHaveLength(1);
    await provider.shutdown();
  });

  it('in a whole answer beside empty content is the error, with what the request billed', async () => {
    const provider = await start('fixture-a', false);
    stub.queue('POST /v1/messages', { json: { ...anthropic, content: [], error: { type: 'overloaded_error', message: reason } } });
    await expect(provider.generateCompletion(model, messages, {})).rejects.toMatchObject({
      httpStatus: 529, message: reason, details: { error: { type: 'overloaded_error' }, usage: { promptTokens: 3, completionTokens: 1 } },
    });
    await provider.shutdown();
  });

  it('for an unpaid account moves to the next key', async () => {
    const provider = await start('fixture-a,fixture-b');
    stub.queue('POST /v1/messages', event('billing_error'), anthropicStream);
    const answer = await provider.generateCompletion(model, messages, {});
    expect(answer.choices[0]?.message.content).toBe('ok');
    expect(stub.sent('POST /v1/messages').map((request) => request.headers['x-api-key'])).toEqual(['fixture-a', 'fixture-b']);
    await provider.shutdown();
  });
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

describe('Ollama HTTP errors', () => {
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

  it("does not take a proxy's HTML page for the message", async () => {
    const page: StubAnswer = { status: 502, html: '<html><body>502 Bad Gateway</body></html>' };
    stub.queue('POST /api/chat', page, page);
    const expected = { httpStatus: 502, message: 'Request failed with status code 502' };
    await expect(provider.generateCompletion(model, messages, {})).rejects.toMatchObject(expected);
    await expect(provider.generateCompletionStream(model, messages, {}).next()).rejects.toMatchObject(expected);
  });

  it('names the request in its details and never holds the conversation', async () => {
    const secret: ChatMessage[] = [{ role: 'user', content: 'what I told my doctor' }];
    stub.queue('POST /api/chat', { status: 404, json: { error: reason } }, { status: 404, json: { error: reason } });
    const streamed = await provider.generateCompletionStream(model, secret, {}).next().catch((error: unknown) => error);
    const whole = await provider.generateCompletion(model, secret, {}).catch((error: unknown) => error);
    for (const error of [streamed, whole]) {
      expect(error).toMatchObject({ message: reason, details: { requestEndpoint: '/chat', modelId: model } });
      expect(JSON.stringify(error)).not.toContain('doctor');
    }
  });

  it('masks a key that JSON writes with escapes, and leaves the text around a pattern whole', async () => {
    const awkward = new OllamaProvider();
    await awkward.initialize({ baseURL: stub.origin, apiKey: 'fix"ture\\key' });
    stub.queue('POST /api/chat', { status: 502, json: { error: 'Post "http://h/c?key=abc": EOF', sent: 'fix"ture\\key' } });
    const error = await awkward.generateCompletionStream(model, messages, {}).next().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ details: { responseData: { error: 'Post "http://h/c?key=[redacted]": EOF', sent: '[redacted]' } } });
    await awkward.shutdown();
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
    expect(streamBody.readErrorStream).toHaveBeenCalledTimes(1);
    expect(stub.sent('POST /api/chat')).toHaveLength(1);
  });
});
