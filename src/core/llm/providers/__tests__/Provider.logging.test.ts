import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { setLogger, resetLoggerFactory } from '../../../logging/loggerFactory.js';
import { OpenAIProvider } from '../implementations/OpenAIProvider.js';
import { AnthropicProvider } from '../implementations/AnthropicProvider.js';
import { GeminiProvider } from '../implementations/GeminiProvider.js';
import { GroqProvider } from '../implementations/GroqProvider.js';
import { TogetherProvider } from '../implementations/TogetherProvider.js';
import { MistralProvider } from '../implementations/MistralProvider.js';
import { LiteLLMProvider } from '../implementations/LiteLLMProvider.js';
import { MiniMaxProvider } from '../implementations/MiniMaxProvider.js';
import { XAIProvider } from '../implementations/XAIProvider.js';
import type { ModelCompletionOptions, ModelCompletionResponse } from '../IProvider.js';

const sentinel = 'sentinel-words-7731-é';
const messages = [{ role: 'user' as const, content: 'hello' }];

function streamResponse(body: string): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

async function drain(events: AsyncGenerator<ModelCompletionResponse>): Promise<void> {
  for await (const _event of events) { /* Consume the public stream to trigger parsing. */ }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const logged: Record<string, unknown>[] = [];
beforeEach(() => {
  logged.length = 0;
  setLogger(pino({ level: 'debug', base: undefined }, { write(line: string) { logged.push(JSON.parse(line)); } }));
});
afterEach(() => resetLoggerFactory());

describe('provider stream diagnostics', () => {
  it.each(['chat', 'responses', 'trailing'] as const)('keeps content out of OpenAI %s warnings', async (path) => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [] })));
    vi.stubGlobal('fetch', fetch);
    const provider = new OpenAIProvider();
    await provider.initialize({ apiKey: 'test-key' });
    const options: ModelCompletionOptions = path === 'responses'
      ? { effort: 'high', tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }] }
      : {};
    const completed = path === 'responses'
      ? `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'reply-1', status: 'completed', output: [] } })}\n\n`
      : '';
    fetch.mockResolvedValueOnce(streamResponse(path === 'trailing' ? sentinel : `data: ${sentinel}\n\n${completed}`));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const read = drain(provider.generateCompletionStream(path === 'responses' ? 'gpt-5.5' : 'gpt-4o', messages, options));
    // The two chat bodies hold nothing else, so their streams end before an answer.
    if (path === 'responses') await read;
    else await expect(read).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(logged.filter((line) => line.event === 'llm.stream_invalid')).toEqual([
      expect.objectContaining({ provider: 'openai', bytes: new TextEncoder().encode(sentinel).byteLength, reason: path === 'trailing' ? 'framing' : 'json' }),
    ]);
    expect(JSON.stringify(logged)).not.toContain('sentinel-words-7731');
    // The provider writes these diagnostics as events, and none reaches the console.
    expect(warn).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('sentinel-words-7731');
  });

  // Each of these sends through OpenAIProvider, whose events would read as OpenAI's own.
  it.each([
    ['groq', () => new GroqProvider()],
    ['together', () => new TogetherProvider()],
    ['mistral', () => new MistralProvider()],
    ['litellm', () => new LiteLLMProvider()],
    ['minimax', () => new MiniMaxProvider()],
    ['xai', () => new XAIProvider()],
  ] as const)('names %s, not openai, in the events of the transport it shares', async (providerId, create) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ data: [] }));
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const provider = create();
    await provider.initialize({ apiKey: 'test-key' });
    fetch.mockResolvedValueOnce(streamResponse(`data: ${sentinel}\n\ndata: [DONE]\n\n`));

    await drain(provider.generateCompletionStream('a-model', messages, {}));

    expect(logged.filter((line) => line.event === 'llm.stream_invalid')).toEqual([expect.objectContaining({ provider: providerId })]);
    expect(logged.filter((line) => line.provider === 'openai')).toEqual([]);
  });

  it.each(['stream', 'completion'] as const)('keeps content out of Anthropic %s warnings', async (path) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const provider = new AnthropicProvider();
    await provider.initialize({ apiKey: 'test-key' });
    const events = [
      sentinel,
      JSON.stringify({ type: 'message_start', message: { id: 'reply-1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1, output_tokens: 0 } } }),
      JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
      JSON.stringify({ type: 'message_stop' }),
    ];
    fetch.mockResolvedValueOnce(streamResponse(events.map((event) => `data: ${event}\n\n`).join('')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (path === 'stream') await drain(provider.generateCompletionStream('claude-sonnet-4-6', messages, { cache: false }));
    else await provider.generateCompletion('claude-sonnet-4-6', messages, { cache: false });
    expect(logged).toContainEqual(expect.objectContaining({
      component: 'anthropic_provider', event: 'AnthropicProvider: Could not parse SSE event JSON:',
      eventBytes: new TextEncoder().encode(sentinel).byteLength, error: 'Invalid stream JSON.',
    }));
    expect(JSON.stringify(logged)).not.toContain('sentinel-words-7731');
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps content out of Gemini warnings', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const provider = new GeminiProvider();
    await provider.initialize({ apiKey: 'test-key' });
    fetch.mockResolvedValueOnce(streamResponse(`data: ${sentinel}\n\n`));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await drain(provider.generateCompletionStream('gemini-2.5-flash', messages, {}));
    expect(logged.filter((line) => line.component === 'gemini_provider' && line.level === 40)).toEqual([expect.objectContaining({
      event: 'GeminiProvider: Could not parse SSE event JSON:',
      eventBytes: new TextEncoder().encode(sentinel).byteLength, error: 'Invalid stream JSON.',
    })]);
    expect(JSON.stringify(logged)).not.toContain('sentinel-words-7731');
    expect(warn).not.toHaveBeenCalled();
  });
});
