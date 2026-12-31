/**
 * @fileoverview Tests for RequestyProvider tolerance of loosely shaped
 * upstream responses.
 *
 * Requesty routes to many upstream vendors, so three shapes need to be
 * handled without throwing raw TypeErrors:
 *   1. `/models` entries without prices.
 *   2. SSE streams that reach [DONE] without ever sending finish_reason.
 *   3. `/embeddings` responses missing `data` or `usage`.
 *
 * It also covers the request body, and the `/models` mapping over Requesty's documented response:
 * prices per token, the context window, the output limit and the capability
 * flags (https://docs.requesty.ai/api-reference/endpoint/models-list).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import pino from 'pino';
import { isTimeoutError } from '../../../../api/generateText.js';
import { resetLoggerFactory, setLogger } from '../../../logging/loggerFactory.js';
import type { ModelCompletionOptions } from '../IProvider.js';
import { customModelParamsAsSent } from '../openrouter-only-params.js';
import { RequestyProvider } from '../implementations/RequestyProvider.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetLoggerFactory();
});

/** Fetch has received headers. Its signal ends the body while the reader waits for more bytes. */
function stalledBody(signal: AbortSignal, status: number): Response {
  return new Response(new ReadableStream<Uint8Array>({
    /** A fetch abort also stops a pending body read. */
    start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  }), { status });
}

/** The events a gateway sends before the end marker. */
function streamAnswer(...events: unknown[]): Response {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
}

async function mountProvider(models: Record<string, unknown>[]) {
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: models }));
  vi.stubGlobal('fetch', request);
  const provider = new RequestyProvider();
  await provider.initialize({ apiKey: 'sk-test' });
  return { provider, request };
}

const CHAT_MODEL = {
  id: 'openai/gpt-4o-mini',
  description: 'mock model',
  context_window: 128000,
  input_price: 1.5e-7,
  output_price: 6e-7,
};

const EMBEDDING_MODEL = {
  id: 'openai/text-embedding-3-small',
  description: 'mock embedding model',
  context_window: 8191,
  input_price: 2e-8,
  output_price: 0,
};

describe('RequestyProvider response shape tolerance', () => {
  it('initializes when a /models entry has no prices', async () => {
    const { provider } = await mountProvider([
      { id: 'vendor/no-pricing', description: 'mock', context_window: 4096 },
      CHAT_MODEL,
    ]);

    const models = await provider.listAvailableModels();
    const noPricing = models.find((m) => m.modelId === 'vendor/no-pricing');
    expect(noPricing).toBeDefined();
    expect(noPricing!.pricePer1MTokensInput).toBeUndefined();
    expect(noPricing!.pricePer1MTokensOutput).toBeUndefined();
  });

  it('emits exactly one final chunk when the stream ends without finish_reason', async () => {
    const { provider, request } = await mountProvider([CHAT_MODEL]);
    const contentChunk = {
      id: 'gen-1',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'openai/gpt-4o-mini',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: null }],
    };
    request.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(contentChunk)}\n\ndata: [DONE]\n\n`));

    const chunks = [];
    for await (const chunk of provider.generateCompletionStream(
      'openai/gpt-4o-mini',
      [{ role: 'user', content: 'hi' }],
      {},
    )) {
      chunks.push(chunk);
    }

    const finals = chunks.filter((c) => c.isFinal);
    expect(finals).toHaveLength(1);
    expect(finals[0].error).toBeUndefined();
    expect(finals[0].choices[0]?.finishReason).toBe('stop');
    expect(chunks[0].isFinal).toBe(false);
  });

  describe('an answer that failed after its 200', () => {
    const OVERLOADED = { error: { message: 'Overloaded', type: 'overloaded_error', code: 503 } };
    const USAGE = { prompt_tokens: 9, completion_tokens: 0, total_tokens: 9, cost: 0.0004 };
    const HI = [{ role: 'user' as const, content: 'hi' }];

    it.each([
      ['an error and no choices', { id: 'gen-1', ...OVERLOADED, usage: USAGE }, { code: 'CHAT_ERROR_IN_BODY', message: 'Overloaded', httpStatus: 503, details: { usage: { costUSD: 0.0004 } } }],
      ['no choices', { id: 'gen-1', choices: [] }, { code: 'API_RESPONSE_MALFORMED', httpStatus: 502 }],
      ['nothing at all', '', { code: 'API_RESPONSE_MALFORMED', httpStatus: 502 }],
    ])('throws a retryable error for a body with %s', async (_shape, data, expected) => {
      const { provider, request } = await mountProvider([CHAT_MODEL]);
      request.mockResolvedValueOnce(data === '' ? new Response('') : Response.json(data));

      await expect(provider.generateCompletion('openai/gpt-4o-mini', HI, {})).rejects.toMatchObject(expected);
    });

    it('throws a first error event with its status and what it billed', async () => {
      const { provider, request } = await mountProvider([CHAT_MODEL]);
      request.mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ ...OVERLOADED, usage: USAGE })}\n\ndata: [DONE]\n\n`));

      await expect(provider.generateCompletionStream(CHAT_MODEL.id, HI, {}).next()).rejects.toMatchObject({
        name: 'OpenAIProviderError', message: 'Overloaded', code: 'CHAT_ERROR_IN_BODY', httpStatus: 503,
        details: { usage: { promptTokens: 9, costUSD: 0.0004 } },
      });
    });
  });

  it('raises API_RESPONSE_MALFORMED when the embeddings response lacks data or usage', async () => {
    const { provider, request } = await mountProvider([EMBEDDING_MODEL]);
    request.mockResolvedValueOnce(Response.json({ object: 'list', model: 'openai/text-embedding-3-small' }));

    await expect(
      provider.generateEmbeddings('openai/text-embedding-3-small', ['hi']),
    ).rejects.toMatchObject({ code: 'API_RESPONSE_MALFORMED' });

    request.mockResolvedValueOnce(Response.json({ data: [{}], usage: { prompt_tokens: 1, total_tokens: 1 } }));
    await expect(provider.generateEmbeddings(EMBEDDING_MODEL.id, ['hi'])).rejects.toMatchObject({
      code: 'API_RESPONSE_MALFORMED',
    });

    request.mockResolvedValueOnce(Response.json({
      object: 'list', model: 'openai/text-embedding-3-small', data: [{ object: 'embedding', embedding: [0.1], index: 0 }],
    }));
    await expect(
      provider.generateEmbeddings('openai/text-embedding-3-small', ['hi']),
    ).rejects.toMatchObject({ code: 'API_RESPONSE_MALFORMED' });
  });
});

describe('RequestyProvider requests', () => {
  const MESSAGES = [{ role: 'user' as const, content: 'hi' }];
  const CONTROLS = { temperature: 0.2, topP: 0.9, stopSequences: ['END'], presencePenalty: 0.5, frequencyPenalty: 0.5 };
  const SENT_CONTROLS = { temperature: 0.2, top_p: 0.9, stop: ['END'], presence_penalty: 0.5, frequency_penalty: 0.5 };
  const TOOL = { type: 'function', function: { name: 'look_up', parameters: { type: 'object', properties: {} } } };

  it.each([
    { stream: false, requestTimeout: undefined, ms: 60_000 },
    { stream: true, requestTimeout: undefined, ms: 180_000 },
    { stream: false, requestTimeout: 456, ms: 456 },
    { stream: true, requestTimeout: 456, ms: 456 },
  ])('times out after $ms ms with stream=$stream', async ({ stream, requestTimeout, ms }) => {
    const { provider, request } = await mountProvider([CHAT_MODEL]);
    vi.useFakeTimers();
    request.mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    }));
    const options = { maxAttempts: 1, requestTimeout };
    const result = stream
      ? provider.generateCompletionStream(CHAT_MODEL.id, MESSAGES, options).next()
      : provider.generateCompletion(CHAT_MODEL.id, MESSAGES, options);
    const failure = expect(result).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT', message: `Request timed out after ${ms}ms.` });
    await vi.advanceTimersByTimeAsync(ms);
    await failure;
  });

  it.each([
    { listing: true, status: 200, apiKeyOverride: undefined },
    { listing: false, status: 200, apiKeyOverride: undefined },
    { listing: false, status: 503, apiKeyOverride: undefined },
    { listing: false, status: 503, apiKeyOverride: 'test-override' },
  ])('bounds a stalled $status body for listing=$listing and override=$apiKeyOverride', async ({ listing, status, apiKeyOverride }) => {
    vi.useFakeTimers();
    const provider = new RequestyProvider();
    const request = vi.fn<typeof fetch>(async (_url, init) => stalledBody(init!.signal!, status));
    vi.stubGlobal('fetch', request);
    if (!listing) request.mockResolvedValueOnce(Response.json({ data: [CHAT_MODEL] }));
    const ready = provider.initialize({ apiKey: 'sk-test', requestTimeout: 123 });
    const call = listing ? ready : ready.then(() => provider.generateCompletion(CHAT_MODEL.id, MESSAGES, {
      maxAttempts: 1, requestTimeout: 45, apiKeyOverride,
    }));
    const result = call.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(listing ? 4000 : 45);
    expect(request.mock.calls.at(-1)![1]?.signal?.aborted).toBe(true);
    expect(await result).toMatchObject({ code: 'REQUEST_TIMEOUT' });
  });

  it.each([false, true])('reports an idle stream as a timeout with earlier text=%s', async afterText => {
    const { provider, request } = await mountProvider([CHAT_MODEL]);
    const logged: Record<string, unknown>[] = [];
    setLogger(pino({ level: 'warn', base: undefined }, {
      /** Keep the structured event so the test can check its level and error code. */
      write(line: string) { logged.push(JSON.parse(line)); },
    }));
    vi.useFakeTimers();
    request.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      /** Leave the stream open while the provider waits for the next event. */
      start(controller) {
        if (afterText) controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
      },
    })));
    const stream = provider.generateCompletionStream(CHAT_MODEL.id, MESSAGES, { requestTimeout: 37 });
    if (afterText) expect((await stream.next()).value).toMatchObject({ responseTextDelta: 'hi' });
    const result = stream.next().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(37);
    const end = await result;
    if (afterText) expect(end).toMatchObject({ done: false, value: { isFinal: true } });
    const failure = afterText ? (end as { value: { error: unknown } }).value.error : end;
    expect(failure).toMatchObject({ code: 'REQUEST_TIMEOUT' });
    expect(isTimeoutError(failure)).toBe(true);
    expect(logged.filter(line => line.event === 'llm.stream_failed')).toEqual([
      expect.objectContaining({ provider: 'requesty', code: 'REQUEST_TIMEOUT', level: 40 }),
    ]);
  });

  it('reports a lost connection and sends the request again', async () => {
    const { provider, request } = await mountProvider([CHAT_MODEL]);
    vi.useFakeTimers();
    const onAttempt = vi.fn();
    request.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(Response.json({
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }));
    const pending = provider.generateCompletion(CHAT_MODEL.id, MESSAGES, { maxAttempts: 2, onAttempt });
    await vi.advanceTimersByTimeAsync(1000);
    const answer = await pending;
    expect(answer).toMatchObject({ modelId: CHAT_MODEL.id, modelIdSource: 'requested' });
    expect(onAttempt.mock.calls).toEqual([
      [{ attempt: 1, status: null, ok: false }], [{ attempt: 2, status: 200, ok: true }],
    ]);
  });

  /** The body one call sends, streamed or read whole. */
  async function bodyOf(modelId: string, options: ModelCompletionOptions, streamed: boolean): Promise<Record<string, unknown>> {
    const { provider, request } = await mountProvider([CHAT_MODEL]);
    if (streamed) {
      request.mockResolvedValueOnce(new Response('data: [DONE]\n\n'));
      const chunks: unknown[] = [];
      for await (const chunk of provider.generateCompletionStream(modelId, MESSAGES, options)) chunks.push(chunk);
      expect(chunks).toHaveLength(1);
    } else {
      request.mockResolvedValueOnce(Response.json({
        id: 'gen-1', object: 'chat.completion', created: 1, model: modelId,
        choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
      }));
      await provider.generateCompletion(modelId, MESSAGES, options);
    }
    const [url, init] = request.mock.calls.at(-1)!;
    expect(url).toBe('https://router.requesty.ai/v1/chat/completions');
    return JSON.parse(String(init?.body));
  }

  it('sends the plain Chat Completions body and reserves a bounded output', async () => {
    expect(await bodyOf(CHAT_MODEL.id, {
      ...CONTROLS, userId: 'reader', responseFormat: { type: 'json_object' }, store: true,
    }, false)).toEqual({
      model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }], stream: false,
      max_tokens: 4096, temperature: 0.2, top_p: 0.9, stop: ['END'], presence_penalty: 0.5,
      frequency_penalty: 0.5, user: 'reader', response_format: { type: 'json_object' },
    });
  });

  it('keeps GPT-6 tools on Chat Completions without an effort or a schema', async () => {
    expect(await bodyOf('openai/gpt-6.2-sol', {
      ...CONTROLS, effort: 'low', tools: [TOOL], toolChoice: 'auto',
      responseFormat: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: {} } },
    }, false)).toEqual({
      model: 'openai/gpt-6.2-sol', messages: [{ role: 'user', content: 'hi' }], stream: false,
      max_tokens: 8192, tools: [TOOL], tool_choice: 'auto',
    });
  });

  it('keeps the named effort and the controls Requesty accepts with it', async () => {
    expect(await bodyOf('openai/gpt-5.4', { ...CONTROLS, effort: 'max', maxTokens: 321 }, false)).toEqual({
      model: 'openai/gpt-5.4', messages: [{ role: 'user', content: 'hi' }], stream: false,
      max_tokens: 321, reasoning_effort: 'max', stop: ['END'], presence_penalty: 0.5, frequency_penalty: 0.5,
    });
  });

  it('requests stream usage and clamps the cap to the model limit', async () => {
    expect(await bodyOf(CHAT_MODEL.id, { maxTokens: 32000, responseFormat: { type: 'text' } }, true)).toEqual({
      model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }], stream: true,
      stream_options: { include_usage: true }, max_tokens: 16384,
    });
  });

  it('counts and sends only the passthrough fields for this gateway', async () => {
    const params = {
      provider: { order: ['Groq'] }, models: ['backup'], route: 'fallback', transforms: ['middle-out'],
      venice_parameters: { include_venice_system_prompt: true }, thinkingConfig: {}, output_config: {}, seed: 7,
    };
    expect(await bodyOf(CHAT_MODEL.id, { customModelParams: params }, false)).toEqual({
      model: CHAT_MODEL.id, messages: MESSAGES, stream: false, max_tokens: 4096, seed: 7,
    });
    expect(customModelParamsAsSent('requesty', params)).toEqual({ params: { seed: 7 }, atRoot: true });
    expect(params.provider.order).toEqual(['Groq']);
  });

  it('keeps custom effort, schema and completion tokens over the typed options', async () => {
    const custom = {
      max_completion_tokens: 99, reasoning_effort: 'none',
      response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: { type: 'object' } } },
    };
    expect(await bodyOf(CHAT_MODEL.id, {
      ...CONTROLS, effort: 'low', responseFormat: { type: 'json_object' },
      customModelParams: { model: 'openai/gpt-6.2-sol', temperature: 0.7, tools: [TOOL], ...custom },
    }, true)).toEqual({
      model: 'openai/gpt-6.2-sol', messages: MESSAGES, stream: true,
      stream_options: { include_usage: true }, max_tokens: 4096, tools: [TOOL], ...custom,
    });
    expect(await bodyOf('anthropic/claude-haiku-5-5', { customModelParams: { reasoning_effort: 'high' } }, false))
      .toHaveProperty('reasoning_effort', 'high');
    expect(customModelParamsAsSent('requesty', custom)).toEqual({ params: custom, atRoot: true });
  });

  it.each([false, true])('uses the finish message once with earlier text=%s', async afterText => {
    const { provider, request } = await mountProvider([CHAT_MODEL]);
    const first = { choices: [{ index: 0, delta: afterText ? { content: 'answer' } : { role: 'assistant' } }] };
    const end = { choices: [{ index: 0, message: { content: 'answer' }, finish_reason: 'stop' }] };
    request.mockResolvedValueOnce(streamAnswer(first, end));
    const chunks = [];
    for await (const chunk of provider.generateCompletionStream(CHAT_MODEL.id, MESSAGES, {})) chunks.push(chunk);
    expect(chunks.map(chunk => chunk.responseTextDelta).join('')).toBe('answer');
    expect(chunks.at(-1)?.choices[0].message.content).toBe(afterText ? null : 'answer');
  });

  it('keeps an empty argument string on the assembled tool call', async () => {
    const { provider, request } = await mountProvider([CHAT_MODEL]);
    const call = { id: 'c', type: 'function', function: { name: 'look_up', arguments: '' } };
    request.mockResolvedValueOnce(streamAnswer(
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] } }] },
      { choices: [{ index: 0, finish_reason: 'tool_calls' }] },
    ));
    const chunks = [];
    for await (const chunk of provider.generateCompletionStream(CHAT_MODEL.id, MESSAGES, { tools: [TOOL] })) chunks.push(chunk);
    expect(chunks.at(-1)?.choices[0].message.tool_calls).toEqual([call]);
  });

  it.each([false, true])('keeps the finished answer and the latest cost on a trailing error=%s', async error => {
    const { provider, request } = await mountProvider([CHAT_MODEL]);
    const finish = { choices: [{ index: 0, delta: { content: 'yes' }, finish_reason: 'stop' }] };
    const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
    request.mockResolvedValueOnce(streamAnswer(
      { ...finish, usage },
      { choices: [], usage: { ...usage, cost: 0.01 } },
      { ...(error ? { error: { message: 'late' } } : { choices: [] }), usage: { cost: 0.02 } },
    ));
    const chunks = [];
    for await (const chunk of provider.generateCompletionStream(CHAT_MODEL.id, MESSAGES, {})) chunks.push(chunk);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].error).toBeUndefined();
    expect(chunks[0]).toMatchObject({
      isFinal: true, responseTextDelta: 'yes', choices: [{ finishReason: 'stop' }],
      usage: { totalTokens: 5, costUSD: 0.02 },
    });
  });

  it('keeps the last text and tool arguments with the finish reason and trailing usage', async () => {
    const { provider, request } = await mountProvider([CHAT_MODEL]);
    const events = [
      { choices: [{ index: 0, delta: { content: 'Looking', tool_calls: [
        { index: 0, id: 'c', type: 'function', function: { name: 'look_up', arguments: '{"q":' } },
      ] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: ' now', tool_calls: [
        { index: 0, function: { arguments: '1}' } },
      ] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7, cost: 0.002 } },
    ];
    request.mockResolvedValueOnce(new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'));
    const chunks = [];
    for await (const chunk of provider.generateCompletionStream('openai/gpt-6.2-sol', MESSAGES, { tools: [TOOL] })) {
      chunks.push(chunk);
    }
    expect(chunks.map(c => c.responseTextDelta).join('')).toBe('Looking now');
    expect(chunks.filter(c => c.isFinal)).toHaveLength(1);
    expect(chunks.at(-1)).toMatchObject({
      isFinal: true, modelId: 'openai/gpt-6.2-sol', modelIdSource: 'requested', responseTextDelta: ' now',
      toolCallsDeltas: [{ index: 0, function: { arguments_delta: '1}' } }],
      choices: [{ finishReason: 'tool_calls', message: { tool_calls: [
        { id: 'c', type: 'function', function: { name: 'look_up', arguments: '{"q":1}' } },
      ] } }],
      usage: { totalTokens: 7, costUSD: 0.002 },
    });
  });

  it.each([0.012, 0, undefined])('reads only the cost in usage (%s), even for a priced OpenAI id', async cost => {
    const { provider, request } = await mountProvider([CHAT_MODEL]);
    const usage = { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23, cost };
    const choice = { index: 0, message: { role: 'assistant', content: 'yes' }, finish_reason: 'stop' };
    request.mockResolvedValueOnce(Response.json({ model: 'gpt-4o', choices: [choice], usage, cost: 1 }));
    const answer = await provider.generateCompletion('gpt-4o', MESSAGES, {});
    expect(answer.usage?.costUSD).toBe(cost);

    const end = { model: 'gpt-4o', choices: [{ index: 0, delta: { content: 'yes' }, finish_reason: 'stop' }], usage, cost: 1 };
    request.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`));
    const chunks = [];
    for await (const chunk of provider.generateCompletionStream('gpt-4o', MESSAGES, {})) chunks.push(chunk);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].usage?.costUSD).toBe(cost);
    if (cost === undefined) {
      expect(answer.usage).not.toHaveProperty('costUSD');
      expect(chunks[0].usage).not.toHaveProperty('costUSD');
    }
  });

  it('refreshes a missing embedding model once and sends the embedding options and override', async () => {
    const { provider, request } = await mountProvider([CHAT_MODEL]);
    request.mockResolvedValueOnce(Response.json({ data: [EMBEDDING_MODEL] }));
    request.mockResolvedValueOnce(Response.json({
      data: [{ index: 0, embedding: [0.1] }], model: EMBEDDING_MODEL.id, usage: { prompt_tokens: 1, total_tokens: 1 },
    }));
    const answer = await provider.generateEmbeddings(EMBEDDING_MODEL.id, ['hi'], {
      encodingFormat: 'float', dimensions: 1, inputType: 'search_query', apiKeyOverride: 'test-override',
      customModelParams: { truncate: true, provider: {}, venice_parameters: {} },
    });
    expect(answer.usage).not.toHaveProperty('costUSD');
    expect(await provider.getModelInfo(EMBEDDING_MODEL.id)).toMatchObject({ contextWindowSize: 8191 });
    expect(request.mock.calls.map(([url]) => String(url).split('/').pop())).toEqual(['models', 'models', 'embeddings']);
    const init = request.mock.calls[2][1]!;
    expect(init.headers).toMatchObject({ Authorization: 'Bearer test-override' });
    expect(JSON.parse(String(init.body))).toEqual({
      model: EMBEDDING_MODEL.id, input: ['hi'], encoding_format: 'float', dimensions: 1, input_type: 'search_query', truncate: true,
    });
  });

  describe.each([false, true])('streamed: %s', (streamed) => {
    it.each(['openai/gpt-6.2-sol', 'openai/gpt-6-luna', 'azure/gpt-6-luna@swedencentral'])('sends %s none of the controls GPT-6 refuses', async (modelId) => {
      const body = await bodyOf(modelId, { ...CONTROLS, maxTokens: 200 }, streamed);

      expect(body).toMatchObject({ model: modelId, max_tokens: 200 });
      for (const key of Object.keys(SENT_CONTROLS)) expect(body).not.toHaveProperty(key);
    });

    it.each(['openai/gpt-4o', 'anthropic/claude-haiku-5-5'])('sends %s the controls as given', async (modelId) => {
      expect(await bodyOf(modelId, CONTROLS, streamed)).toMatchObject(SENT_CONTROLS);
    });

    it('sends GPT-5.4 a temperature until the call names an effort', async () => {
      expect(await bodyOf('openai/gpt-5.4', CONTROLS, streamed)).toMatchObject(SENT_CONTROLS);

      const body = await bodyOf('openai/gpt-5.4', { ...CONTROLS, effort: 'medium' }, streamed);
      expect(body).toMatchObject({ reasoning_effort: 'medium', stop: ['END'] });
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('top_p');
    });

    it('judges the model customModelParams selects', async () => {
      const body = await bodyOf('openai/gpt-4o', { ...CONTROLS, customModelParams: { model: 'openai/gpt-6-luna' } }, streamed);

      expect(body.model).toBe('openai/gpt-6-luna');
      expect(body).not.toHaveProperty('temperature');
      expect(await bodyOf('openai/gpt-6-luna', { effort: 'low', customModelParams: { model: 'anthropic/claude-haiku-5-5' } }, streamed)).not.toHaveProperty('reasoning_effort');
    });

    it('forwards the effort to an OpenAI reasoning model, without tools', async () => {
      expect(await bodyOf('openai/gpt-6-luna', { effort: 'low' }, streamed)).toHaveProperty('reasoning_effort', 'low');
      expect(await bodyOf('openai/gpt-6-luna', { effort: 'low', tools: [TOOL] }, streamed)).not.toHaveProperty('reasoning_effort');
      expect(await bodyOf('anthropic/claude-haiku-5-5', { effort: 'low' }, streamed)).not.toHaveProperty('reasoning_effort');
      expect(await bodyOf('openai/gpt-6-luna', {}, streamed)).not.toHaveProperty('reasoning_effort');
    });
  });
});

// ---------------------------------------------------------------------------
// GET /v1/models, as Requesty documents and returns it. Prices are USD per token.
// https://docs.requesty.ai/api-reference/endpoint/models-list
// https://docs.requesty.ai/api-reference/endpoint/models-chat-list (the schema)
// ---------------------------------------------------------------------------

/** An entry as the endpoint returns it: prices at the top level and as bands. */
const LISTED_GPT_4O_MINI = {
  api: 'chat',
  id: 'openai/gpt-4o-mini',
  object: 'model',
  created: 1721264400,
  updated: 1787843415,
  owned_by: 'system',
  input_price: 1.5e-7,
  output_price: 6e-7,
  cached_price: 7.5e-8,
  pricing: [{ prompt_tokens_threshold: 0, input_price: 1.5e-7, cached_price: 7.5e-8, output_price: 6e-7 }],
  context_window: 128000,
  max_output_tokens: 16384,
  supports_caching: true,
  supports_vision: true,
  supports_tool_calling: true,
  supports_output_json_object: true,
  supports_output_json_schema: true,
  description: 'Small multimodal model.',
  model_lab: 'openai',
  model_canonical_name: 'gpt-4o-mini',
};

/** The example entry on the documentation page: its prices sit only in the bands. */
const DOCUMENTED_CLAUDE_SONNET = {
  api: 'chat',
  id: 'vertex/claude-sonnet-4-5',
  object: 'model',
  created: 1747933971,
  updated: 1747933971,
  owned_by: 'system',
  pricing: [
    {
      prompt_tokens_threshold: 0,
      input_price: 3e-6,
      caching_price: 3.75e-6,
      caching_5m_price: 3.75e-6,
      caching_1h_price: 6e-6,
      cached_price: 3e-7,
      output_price: 1.5e-5,
    },
    {
      prompt_tokens_threshold: 200000,
      input_price: 6e-6,
      caching_price: 7.5e-6,
      caching_5m_price: 7.5e-6,
      caching_1h_price: 1.2e-5,
      cached_price: 6e-7,
      output_price: 2.25e-5,
    },
  ],
  max_output_tokens: 64000,
  context_window: 200000,
  supports_caching: true,
  supports_vision: true,
  supports_computer_use: true,
  supports_reasoning: true,
  supports_image_generation: false,
  supports_tool_calling: true,
  supports_role_developer: false,
  supports_web_search: true,
  supports_output_json_object: true,
  supports_output_json_schema: true,
  description: 'Hybrid reasoning model with toggleable extended thinking.',
  model_lab: 'vertex',
  model_canonical_name: 'claude-sonnet-4-5',
};

/** Tool calling without an id the provider's old name patterns recognised. */
const LISTED_GROK_4 = {
  api: 'chat',
  id: 'xai/grok-4',
  object: 'model',
  owned_by: 'system',
  input_price: 3e-6,
  output_price: 1.5e-5,
  context_window: 256000,
  max_output_tokens: 0,
  supports_vision: true,
  supports_tool_calling: true,
  supports_output_json_object: true,
  description: 'Flagship model.',
};

/** A Llama id, which the old name patterns took for tool calling; the flag says no. */
const LISTED_LLAMA_405B = {
  api: 'chat',
  id: 'deepinfra/meta-llama/Meta-Llama-3.1-405B-Instruct',
  object: 'model',
  owned_by: 'system',
  input_price: 8e-7,
  output_price: 8e-7,
  context_window: 130815,
  max_output_tokens: 0,
  supports_vision: false,
  supports_tool_calling: false,
  supports_output_json_object: true,
  description: 'Large instruct model.',
};

describe('RequestyProvider model list', () => {
  it('maps prices per million tokens, the context window and the output limit', async () => {
    const { provider } = await mountProvider([LISTED_GPT_4O_MINI]);

    expect(await provider.getModelInfo('openai/gpt-4o-mini')).toMatchObject({
      modelId: 'openai/gpt-4o-mini',
      providerId: 'requesty',
      description: 'Small multimodal model.',
      contextWindowSize: 128000,
      outputTokenLimit: 16384,
      pricePer1MTokensInput: 0.15,
      pricePer1MTokensOutput: 0.6,
    });
  });

  it('reads the base band when an entry lists its prices only under pricing', async () => {
    const { provider } = await mountProvider([DOCUMENTED_CLAUDE_SONNET]);

    expect(await provider.getModelInfo('vertex/claude-sonnet-4-5')).toMatchObject({
      contextWindowSize: 200000,
      outputTokenLimit: 64000,
      pricePer1MTokensInput: 3,
      pricePer1MTokensOutput: 15,
    });
  });

  it('takes vision, tool and JSON support from the flags, not from the model id', async () => {
    const { provider } = await mountProvider([LISTED_GROK_4, LISTED_LLAMA_405B]);

    const grok = await provider.getModelInfo('xai/grok-4');
    expect(grok!.capabilities).toEqual(
      expect.arrayContaining(['chat', 'vision_input', 'tool_use', 'json_mode']),
    );
    // max_output_tokens: 0 means the limit is not listed.
    expect(grok!.outputTokenLimit).toBeUndefined();

    const llama = await provider.getModelInfo('deepinfra/meta-llama/Meta-Llama-3.1-405B-Instruct');
    expect(llama!.capabilities).toContain('json_mode');
    expect(llama!.capabilities).not.toContain('tool_use');
    expect(llama!.capabilities).not.toContain('vision_input');

    expect(await provider.listAvailableModels({ capability: 'tool_use' })).toHaveLength(1);
  });
});
