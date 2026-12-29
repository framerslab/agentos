/**
 * @file OpenAIProvider.in-body-errors.test.ts
 * A Chat Completions answer can fail after its HTTP 200: an event of the stream carries an `error`, the body stops with
 * neither a finish reason nor `[DONE]`, or a whole answer holds an `error` in place of choices. None of them is a
 * finished answer. Before any output the call throws, as a failed HTTP request does; after output the stream ends on
 * one chunk that carries the error. Driven through OpenAIProvider and through providers that send through it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAIProvider } from '../implementations/OpenAIProvider.js';
import { GroqProvider } from '../implementations/GroqProvider.js';
import { LiteLLMProvider } from '../implementations/LiteLLMProvider.js';
import type { ModelCompletionResponse } from '../IProvider.js';

const messages = [{ role: 'user' as const, content: 'hello' }];

const text = (content: string) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const ROLE = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] };
const FINISH = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
const DONE = '[DONE]';
const SERVER_ERROR = { error: { message: 'The server had an error while processing your request.', type: 'server_error', param: null, code: null } };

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
  ])('reads %s', async (_shape, error, httpStatus, message) => {
    answer = () => streamOf({ error });
    const { thrown } = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(thrown).toMatchObject({ code: 'CHAT_ERROR_IN_BODY', message });
    expect(thrown.httpStatus).toBe(httpStatus);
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

  // A server that leaves out one of the two still ends its answer.
  it.each([
    ['a finish reason and no [DONE]', [text('Whole.'), FINISH]],
    ['[DONE] and no finish reason', [text('Whole.'), DONE]],
  ])('is finished by %s', async (_end, events) => {
    answer = () => streamOf(...events);
    const { chunks, thrown } = await read((await openAi()).generateCompletionStream('gpt-4o', messages, {}));

    expect(thrown).toBeUndefined();
    expect(textOf(chunks)).toBe('Whole.');
    expect(chunks.some((chunk) => chunk.error)).toBe(false);
  });
});

describe('a whole chat answer that holds an error', () => {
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
