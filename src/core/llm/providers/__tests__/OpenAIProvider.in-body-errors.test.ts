/**
 * @file OpenAIProvider.in-body-errors.test.ts
 * A Chat Completions answer can fail after its HTTP 200: an event of the stream carries an `error`, the body stops with
 * neither a finish reason nor `[DONE]`, or a whole answer holds an `error` in place of choices. None of them is a
 * finished answer. Before any output the call throws, as a failed HTTP request does; after output the stream ends on
 * one chunk that carries the error. Driven through OpenAIProvider and through providers that send through it.
 * cut-streams.http.test.ts holds the same rule for a body that stops, on every provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAIProvider } from '../implementations/OpenAIProvider.js';
import { BF16Provider } from '../implementations/BF16Provider.js';
import { GroqProvider } from '../implementations/GroqProvider.js';
import { LiteLLMProvider } from '../implementations/LiteLLMProvider.js';
import { MiniMaxProvider } from '../implementations/MiniMaxProvider.js';
import type { ModelCompletionResponse } from '../IProvider.js';

const messages = [{ role: 'user' as const, content: 'hello' }];

const text = (content: string) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const ROLE = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] };
const FINISH = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
const DONE = '[DONE]';
const SERVER_ERROR = { error: { message: 'The server had an error while processing your request.', type: 'server_error', param: null, code: null } };
/** A choice that a failure of the model ended, with the failure on it, as OpenRouter sends it. */
const failedChoice = (content: string) => ({ index: 0, finish_reason: 'error', error: { code: 502, message: 'Provider disconnected' }, delta: { content }, message: { role: 'assistant', content } });
/** `error` fields that say nothing. */
const NO_ERROR: Array<[string, unknown]> = [['null', null], ['an empty object', {}], ['empty fields', { message: '', type: null, code: null }]];
/** MiniMax's report on its own API, which comes with a 200 and no choices. */
const MINIMAX_LIMIT = { id: 'mm-1', choices: null, base_resp: { status_code: 2056, status_msg: 'usage limit exceeded' } };
/** MiniMax's report on a call that went well, as a number or as digits. */
const MINIMAX_FINE: Array<[string, unknown]> = [['0', { status_code: 0, status_msg: '' }], ['"0"', { status_code: '0', status_msg: 'success' }]];

/** A 200 whose body streams these events and then ends. */
function streamOf(...events: unknown[]): Response {
  const body = events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

/** Every chunk of a stream, and what it threw, if it did. */
async function read(stream: AsyncGenerator<ModelCompletionResponse>): Promise<{ chunks: ModelCompletionResponse[]; thrown?: any }> {
  const chunks: ModelCompletionResponse[] = [];
  try {
    for await (const chunk of stream) chunks.push(chunk);
    return { chunks };
  } catch (thrown) {
    return { chunks, thrown };
  }
}

const textOf = (chunks: ModelCompletionResponse[]): string => chunks.map((chunk) => chunk.responseTextDelta ?? '').join('');

let answer: () => Response;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) =>
    String(input).endsWith('/models') ? Response.json({ data: [] }) : answer(),
  ));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openAi() {
  const provider = new OpenAIProvider();
  await provider.initialize({ apiKey: 'test-key' });
  return provider;
}

describe('an error event in a chat stream', () => {
  it('throws before any output, with the status its class stands for and the error as it came', async () => {
    answer = () => streamOf(ROLE, SERVER_ERROR, DONE);
    const { chunks, thrown } = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(textOf(chunks)).toBe('');
    expect(chunks.some((chunk) => chunk.isFinal)).toBe(false);
    expect(thrown).toMatchObject({
      name: 'OpenAIProviderError',
      code: 'CHAT_ERROR_IN_BODY',
      message: 'The server had an error while processing your request.',
      openaiErrorType: 'server_error',
      httpStatus: 500,
      details: { error: SERVER_ERROR.error },
    });
  });

  it('ends the stream on one error chunk after output, and keeps the text that came', async () => {
    answer = () => streamOf(ROLE, text('Half an '), text('answer'), SERVER_ERROR, DONE);
    const { chunks, thrown } = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Half an answer');
    expect(chunks.filter((chunk) => chunk.isFinal)).toEqual([
      expect.objectContaining({
        modelId: 'm-1',
        choices: [],
        error: expect.objectContaining({ message: SERVER_ERROR.error.message, type: 'stream_error', code: 'server_error' }),
      }),
    ]);
    expect(chunks.at(-1)?.error).toBeDefined();
  });

  it.each([
    ['a status as digits', { message: 'Too many requests', type: 'None', code: '429' }, 429, 'Too many requests'],
    ['a status as a number', { message: 'Bad gateway', code: 502 }, 502, 'Bad gateway'],
    ['a status beside a word', { message: 'Over capacity', type: 'internal_server_error', code: 'over_capacity', status_code: 503 }, 503, 'Over capacity'],
    ['a word that stands for a status', { message: 'Slow down', code: 'rate_limit_exceeded' }, 429, 'Slow down'],
    ['a word that does not', { message: 'Failed to call a function', type: 'invalid_request_error', code: 'tool_use_failed' }, undefined, 'Failed to call a function'],
    // The endpoint took this key; the refusal came from behind it, so it is not this key's status.
    ['a 401 from behind the endpoint', { message: 'Incorrect API key', code: 401 }, undefined, 'In-body error 401: Incorrect API key'],
    ['its message alone', 'model runner has stopped', undefined, 'model runner has stopped'],
    ['a field this reader does not know', { detail: 'upstream died' }, undefined, 'The provider reported an error in its answer'],
    ["a code of the vendor's own", { code: 1302 }, undefined, 'The provider reported an error in its answer'],
  ])('reads %s', async (_shape, error, httpStatus, message) => {
    answer = () => streamOf({ error });
    const { thrown } = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(thrown).toMatchObject({ code: 'CHAT_ERROR_IN_BODY', message });
    expect(thrown.httpStatus).toBe(httpStatus);
  });

  it.each(NO_ERROR)('is no failure when it says nothing: %s', async (_shape, error) => {
    answer = () => streamOf({ ...text('Whole.'), error }, { ...FINISH, error }, DONE);
    const { chunks, thrown } = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Whole.');
    expect(chunks.some((chunk) => chunk.error)).toBe(false);
  });

  it('is read from the choice it ended', async () => {
    answer = () => streamOf(ROLE, { ...FINISH, choices: [failedChoice('')] }, DONE);
    const before = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));
    answer = () => streamOf(ROLE, text('Half'), { ...FINISH, choices: [failedChoice('')] }, DONE);
    const after = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(before.thrown).toMatchObject({ code: 'CHAT_ERROR_IN_BODY', httpStatus: 502, message: 'Provider disconnected' });
    expect(after.thrown).toBeUndefined();
    expect(after.chunks.at(-1)).toMatchObject({ isFinal: true, choices: [], error: { type: 'stream_error', code: 502, message: 'Provider disconnected' } });
  });

  it("is read from MiniMax's own report, which names no status", async () => {
    const provider = new MiniMaxProvider();
    await provider.initialize({ apiKey: 'test-key' });
    answer = () => streamOf(MINIMAX_LIMIT);

    const { thrown } = await read(provider.generateCompletionStream('MiniMax-M4', messages, {}));

    expect(thrown).toMatchObject({ code: 'CHAT_ERROR_IN_BODY', httpStatus: 502, message: 'MiniMax error 2056: usage limit exceeded' });
  });

  it.each(MINIMAX_FINE)("is no failure when MiniMax's own report says %s", async (_code, base_resp) => {
    const provider = new MiniMaxProvider();
    await provider.initialize({ apiKey: 'test-key' });
    answer = () => streamOf({ ...text('Whole.'), base_resp }, { ...FINISH, base_resp }, DONE);

    const { chunks, thrown } = await read(provider.generateCompletionStream('MiniMax-M4', messages, {}));

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Whole.');
    expect(chunks.some((chunk) => chunk.error)).toBe(false);
  });

  it('takes nothing from an answer that had finished', async () => {
    answer = () => streamOf(text('Whole.'), FINISH, SERVER_ERROR, DONE);
    const { chunks, thrown } = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Whole.');
    expect(chunks.some((chunk) => chunk.error)).toBe(false);
    expect(chunks.at(-1)?.choices[0]?.finishReason).toBe('stop');
  });

  it('still counts the usage a failure after the answer reports', async () => {
    const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };
    answer = () => streamOf(text('Whole.'), FINISH, { ...SERVER_ERROR, usage }, DONE);
    const { chunks, thrown } = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(thrown).toBeUndefined();
    expect(chunks.some((chunk) => chunk.error)).toBe(false);
    expect(chunks.at(-1)).toMatchObject({ isFinal: true, modelId: 'm-1', usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 } });
  });

  it('prices the usage of a failed stream as the model that answered', async () => {
    const usage = { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 };
    const answered = { ...text('Half'), model: 'gpt-4.1' };
    const costOf = async (events: unknown[], model: string) => {
      answer = () => streamOf(...events);
      return (await read((await openAi()).generateCompletionStream(model, messages, {}))).chunks.at(-1)?.usage?.costUSD;
    };

    const failed = await costOf([answered, { ...SERVER_ERROR, usage }], 'gpt-4o');
    const whole = await costOf([answered, { ...FINISH, model: 'gpt-4.1', usage }, DONE], 'gpt-4.1');

    expect(whole).toBeGreaterThan(0);
    expect(failed).toBe(whole);
  });

  it.each([
    ['Groq', () => new GroqProvider()],
    ['LiteLLM', () => new LiteLLMProvider()],
  ])('is an error through %s too', async (_name, create) => {
    const provider = create();
    await provider.initialize({ apiKey: 'test-key' });
    answer = () => streamOf(SERVER_ERROR, DONE);

    const { thrown } = await read(provider.generateCompletionStream('a-model', messages, {}));

    expect(thrown).toMatchObject({ code: 'CHAT_ERROR_IN_BODY', httpStatus: 500 });
  });
});

describe('a chat stream whose body stops', () => {
  it('throws as a dropped connection does when nothing came', async () => {
    answer = () => streamOf(ROLE);
    const { thrown } = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(thrown).toMatchObject({ code: 'NETWORK_ERROR', openaiErrorType: 'stream_truncated', message: 'OpenAI chat stream ended before the answer finished' });
  });

  it('ends on an error chunk after output', async () => {
    answer = () => streamOf(ROLE, text('Half an answer'));
    const { chunks, thrown } = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Half an answer');
    expect(chunks.at(-1)).toMatchObject({ isFinal: true, choices: [], error: { type: 'stream_truncated' } });
  });

  it.each([
    ['before any text', [ROLE]],
    ['after some', [ROLE, text('Half an answer')]],
  ])('keeps the cost its headers reported, %s', async (_when, events) => {
    const provider = new BF16Provider();
    await provider.initialize({ apiKey: 'test-key' });
    answer = () => {
      const response = streamOf(...events);
      response.headers.set('x-bf16-cost-usd', '0.0021');
      return response;
    };

    const { chunks, thrown } = await read(provider.generateCompletionStream('deepseek/deepseek-v4.1-flash-uncensored', messages, {}));

    expect(thrown?.details?.usage ?? chunks.at(-1)?.usage).toEqual({ totalTokens: 0, costUSD: 0.0021 });
  });

  it('counts the cost its headers reported once, when the usage had come before the failure', async () => {
    const provider = new BF16Provider();
    await provider.initialize({ apiKey: 'test-key' });
    const usage = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } };
    answer = () => {
      const response = streamOf(ROLE, text('Half'), usage, SERVER_ERROR);
      response.headers.set('x-bf16-cost-usd', '0.0021');
      return response;
    };

    const { chunks } = await read(provider.generateCompletionStream('deepseek/deepseek-v4.1-flash-uncensored', messages, {}));

    expect(chunks.filter((chunk) => chunk.usage?.costUSD !== undefined).map((chunk) => chunk.usage?.costUSD)).toEqual([0.0021]);
    expect(chunks.at(-1)).toMatchObject({ isFinal: true, error: { type: 'stream_error' } });
  });

  it.each([
    ['an empty delta after the finish reason', (_usage: unknown) => [text('Whole.'), FINISH, { ...ROLE, choices: [{ index: 0, delta: {}, finish_reason: null }] }, DONE]],
    ['its usage before the finish reason', (usage: unknown) => [usage, text('Whole.'), FINISH, DONE]],
  ])('ends a stream whose cost comes in a header on its finish chunk: %s', async (_shape, events) => {
    const provider = new BF16Provider();
    await provider.initialize({ apiKey: 'test-key' });
    const usage = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } };
    answer = () => {
      const response = streamOf(...events(usage));
      response.headers.set('x-bf16-cost-usd', '0.0021');
      return response;
    };

    const { chunks, thrown } = await read(provider.generateCompletionStream('deepseek/deepseek-v4.1-flash-uncensored', messages, {}));

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Whole.');
    expect(chunks.at(-1)).toMatchObject({ isFinal: true, choices: [{ finishReason: 'stop' }] });
    expect(chunks.filter((chunk) => chunk.usage?.costUSD !== undefined).map((chunk) => chunk.usage?.costUSD)).toEqual([0.0021]);
  });

  // A server that leaves out one of the two still ends its answer.
  it.each([
    ['a finish reason and no [DONE]', [text('Whole.'), FINISH]],
    ['a finish reason on a chunk with no delta', [text('Whole.'), { ...FINISH, choices: [{ index: 0, finish_reason: 'stop' }] }]],
    ['[DONE] and no finish reason', [text('Whole.'), DONE]],
  ])('is finished by %s', async (_end, events) => {
    answer = () => streamOf(...events);
    const { chunks, thrown } = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Whole.');
    expect(chunks.some((chunk) => chunk.error)).toBe(false);
    expect(chunks.at(-1)).toMatchObject({ isFinal: true, choices: [{ finishReason: 'stop' }] });
  });
});

describe('a whole chat answer that holds an error', () => {
  const whole = (fields: Record<string, unknown>) => () => Response.json({ id: 'c1', object: 'chat.completion', created: 1, model: 'm-1', ...fields });
  const emptyChoice = { index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' };

  it.each([
    ['beside a choice that holds nothing', { ...SERVER_ERROR, choices: [emptyChoice] }, { httpStatus: 500, message: SERVER_ERROR.error.message }],
    ['on a choice it ended, half an answer with it', { choices: [failedChoice('Half')] }, { httpStatus: 502, message: 'Provider disconnected' }],
    ["as MiniMax's own report", MINIMAX_LIMIT, { httpStatus: 502, message: 'MiniMax error 2056: usage limit exceeded' }],
  ])('throws it %s', async (_where, body, expected) => {
    answer = whole(body);
    const provider = await openAi();

    await expect(provider.generateCompletion('gpt-4o', messages, {})).rejects.toMatchObject({ code: 'CHAT_ERROR_IN_BODY', ...expected });
  });

  it('is the refusal when the answer holds one, an empty one included', async () => {
    answer = whole({ ...SERVER_ERROR, choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: '' }, finish_reason: 'stop' }] });
    const provider = await openAi();

    const result = await provider.generateCompletion('gpt-4o', messages, {});

    expect(result.choices[0]).toMatchObject({ refusal: '', finishReason: 'stop' });
  });

  it.each(NO_ERROR)('is an answer with nothing in it when the error says nothing: %s', async (_shape, error) => {
    answer = whole({ error, choices: [emptyChoice] });
    const provider = await openAi();

    const result = await provider.generateCompletion('gpt-4o', messages, {});

    expect(result.choices[0]).toMatchObject({ message: { content: '' }, finishReason: 'stop' });
  });

  it('throws it, with the status it names', async () => {
    answer = () => Response.json({ error: { message: 'Overloaded', type: 'server_error', code: 503 } });
    const provider = await openAi();

    await expect(provider.generateCompletion('gpt-4o', messages, {})).rejects.toMatchObject({
      code: 'CHAT_ERROR_IN_BODY', message: 'Overloaded', httpStatus: 503,
    });
  });

  it('is the answer when it has one, whatever else the body holds', async () => {
    answer = () => Response.json({
      id: 'c1', object: 'chat.completion', created: 1, model: 'm-1', error: { message: 'Usage not recorded' },
      choices: [{ index: 0, message: { role: 'assistant', content: 'Whole.' }, finish_reason: 'stop' }],
    });
    const provider = await openAi();

    const result = await provider.generateCompletion('gpt-4o', messages, {});

    expect(result.choices[0]?.message?.content).toBe('Whole.');
  });
});
