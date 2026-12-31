/**
 * @file stream-error-fallback.e2e.test.ts
 * A provider that answers 200 and then fails inside the stream, or inside the body, has failed: before any text the call
 * moves to the next provider, and after some text the stream ends as an error, never as a finished answer. The health
 * registry is told either way.
 *
 * Drives generateText and streamText through the real provider manager and the real OpenAIProvider and
 * AnthropicProvider classes; only fetch is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { generateText } from '../generateText.js';
import { setGlobalLlmObserver, type LlmUsageEvent } from '../observers.js';
import { SpendBudget } from '../runtime/spendBudget.js';
import { streamText, type StreamPart } from '../streamText.js';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';

const sse = (events: unknown[]): Response =>
  new Response(events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });

const delta = (content: string) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4.1', choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const FAILED = { error: { message: 'The server had an error while processing your request.', type: 'server_error', code: null } };

const anthropicStart = { type: 'message_start', message: { id: 'msg_fb', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } };
const anthropicAnswer = (text: string): Response =>
  sse([
    anthropicStart,
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);

/** Answers OpenAI's model listing, its chat call with `openAi()`, and Anthropic with `anthropic()`, the fallback's text by default. */
function serve(openAi: () => Response, anthropic = () => anthropicAnswer('Served by the fallback.')): void {
  fetchMock.mockImplementation(async (input: unknown) => {
    const url = String(input);
    if (url === 'https://api.openai.com/v1/models') return Response.json({ data: [] });
    if (url === 'https://api.openai.com/v1/chat/completions') return openAi();
    if (url === 'https://api.anthropic.com/v1/messages') return anthropic();
    throw new Error(`unexpected request ${url}`);
  });
}

const askedAnthropic = (): number => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('https://api.anthropic.com/')).length;

const CALL = {
  provider: 'openai',
  model: 'gpt-4.1',
  prompt: 'Hello?',
  fallbackProviders: [{ provider: 'anthropic', model: 'claude-opus-5-5' }],
};

let cases = 0;

beforeEach(() => {
  fetchMock.mockReset();
  globalLLMProviderHealth.reset();
  // A key of its own for each case, so none runs on a provider an earlier case set up.
  vi.stubEnv('OPENAI_API_KEY', `sk-stream-error-${(cases += 1)}`);
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-stream-error-fallback');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  setGlobalLlmObserver(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('a provider that fails after its 200', () => {
  it.each([
    ['an error event', [FAILED, '[DONE]']],
    ['a body that stops', [{ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4.1', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }]],
  ])('streamText moves on before any text: %s', async (_failure, events) => {
    serve(() => sse(events));

    const result = streamText(CALL);
    let text = '';
    for await (const piece of result.textStream) text += piece;

    expect(text).toBe('Served by the fallback.');
    expect(await result.finishReason).toBe('stop');
    expect(globalLLMProviderHealth.getStats('openai')).toMatchObject({ failureCount: 1 });
  });

  it('streamText moves on when the connection drops before any text', async () => {
    const dropped = () =>
      new Response(new ReadableStream({ pull: (controller) => controller.error(new TypeError('terminated')) }), { headers: { 'content-type': 'text/event-stream' } });
    serve(() => sse([delta('Served by OpenAI.'), { ...delta(''), choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, '[DONE]']), dropped);

    const result = streamText({ provider: 'anthropic', model: 'claude-opus-5-5', prompt: 'Hello?', fallbackProviders: [{ provider: 'openai', model: 'gpt-4.1' }] });
    let text = '';
    for await (const piece of result.textStream) text += piece;

    expect(text).toBe('Served by OpenAI.');
    expect(await result.finishReason).toBe('stop');
    expect(globalLLMProviderHealth.getStats('anthropic')).toMatchObject({ failureCount: 1 });
  });

  it('streamText ends as an error after some text, and asks nobody else', async () => {
    serve(() => sse([delta('Half an answer'), FAILED, '[DONE]']));

    const result = streamText(CALL);
    const parts: StreamPart[] = [];
    for await (const part of result.fullStream) parts.push(part);

    expect(parts.filter((part) => part.type === 'text').map((part) => (part as { text: string }).text).join('')).toBe('Half an answer');
    expect(parts.at(-1)).toMatchObject({ type: 'error', error: expect.objectContaining({ message: FAILED.error.message }) });
    expect(await result.finishReason).toBe('error');
    expect(await result.text).toBe('Half an answer');
    expect(askedAnthropic()).toBe(0);
    expect(globalLLMProviderHealth.getStats('openai')).toMatchObject({ failureCount: 1 });
  });

  it('generateText moves on from a 200 that holds only an error', async () => {
    serve(() => Response.json(FAILED));

    const result = await generateText(CALL);

    expect(result.text).toBe('Served by the fallback.');
    expect(result.provider).toBe('anthropic');
  });

  it('generateText counts the cut Anthropic request and the OpenAI answer once each', async () => {
    const budget = new SpendBudget({ maxCostUSD: 100 });
    const events: LlmUsageEvent[] = [];
    setGlobalLlmObserver((event) => { events.push(event); });
    const onFallback = vi.fn();
    serve(
      () => Response.json({
        id: 'c1', object: 'chat.completion', created: 1, model: 'gpt-4.1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Served by OpenAI.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }),
      () => sse([anthropicStart]),
    );

    const result = await generateText({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      prompt: 'Hello?',
      maxAttempts: 1,
      budget,
      onFallback,
      fallbackProviders: [{ provider: 'openai', model: 'gpt-4.1' }],
    });

    expect(askedAnthropic()).toBe(1);
    expect(onFallback).toHaveBeenCalledTimes(1);
    const error = onFallback.mock.calls[0][0];
    expect(error).toMatchObject({ code: 'NETWORK_ERROR', details: { streamCode: 'STREAM_INCOMPLETE' } });
    expect(error).not.toHaveProperty('details.missingMessageDelta');
    expect(result.text).toBe('Served by OpenAI.');
    expect(result.provider).toBe('openai');
    expect(events).toMatchObject([
      { provider: 'anthropic', finishReason: 'error', usageEstimated: true, usage: { promptTokens: 12, completionTokens: 1, totalTokens: 13, completionTokensEstimated: true } },
      { provider: 'openai', finishReason: 'stop', usage: { totalTokens: 8 } },
    ]);
    expect(result.usage).toMatchObject({ promptTokens: 17, completionTokens: 4, totalTokens: 21, completionTokensEstimated: true });
    expect(budget.tokensUsed()).toBe(21);
    // At the two models' prices, 68 millionths of a dollar for the cut and 34 for the answer.
    expect(result.usage.costUSD).toBeCloseTo(0.000102, 10);
    expect(budget.spentUSD()).toBeCloseTo(0.000102, 10);
  });

  it('generateText stops on an invalid request even when the SSE data line has no space', async () => {
    const openAi = vi.fn(() => Response.json(FAILED));
    serve(openAi, () => new Response('data:{"type":"error","error":{"type":"invalid_request_error","message":"bad field"}}\n\n'));

    await expect(generateText({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      prompt: 'Hello?',
      maxAttempts: 1,
      fallbackProviders: [{ provider: 'openai', model: 'gpt-4.1' }],
    })).rejects.toMatchObject({ code: 'STREAM_ERROR_EVENT', anthropicErrorType: 'invalid_request_error' });
    expect(openAi).not.toHaveBeenCalled();
  });
});
