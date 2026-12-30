/**
 * The server withholds the rest of the answer until the provider has delivered
 * the first text. A reader that waits for EOF cannot pass by buffering both.
 */
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatMessage, IProvider, ModelCompletionResponse } from '../IProvider';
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
let first: string;
let pending: ServerResponse;
const server = createServer((req, res) => {
  req.resume();
  if (req.method !== 'POST') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [], models: [] }));
    return;
  }
  pending = res;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(first);
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function expectStream(provider: IProvider, opening: string, rest: string): Promise<void> {
  first = opening;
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

describe.each(providers)('%s over HTTP', (_name, create, wire) => {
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
  first = events.slice(0, -1).join('');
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
