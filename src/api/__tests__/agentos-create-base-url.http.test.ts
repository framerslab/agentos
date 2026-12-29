/**
 * @file agentos-create-base-url.http.test.ts
 * A turn of the full runtime, booted with `AgentOS.create()`, goes where the environment's base-URL variable says, as a
 * `generateText()` call does: a local server answers as Anthropic's Messages API does
 * (https://platform.claude.com/docs/en/api/messages), `ANTHROPIC_BASE_URL` names it, and every request to another host
 * is refused and recorded, so a runtime that sent its key and the conversation to api.anthropic.com fails the case.
 *
 * The factory, the provider manager, AnthropicProvider, the GMI manager and the turn are the real ones. Ollama is
 * stubbed because the factory always configures it, on localhost when `OLLAMA_BASE_URL` is unset.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../core/llm/providers/implementations/OllamaProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/llm/providers/implementations/OllamaProvider')>()),
  OllamaProvider: class {
    readonly providerId = 'ollama';
    isInitialized = false;
    async initialize() { this.isInitialized = true; }
    async generateCompletion() { throw new Error('Ollama is not used in this case'); }
    async generateEmbeddings() { return { embeddings: [] }; }
    async listAvailableModels() { return []; }
    async getModelInfo() { return undefined; }
    async checkHealth() { return { isHealthy: true }; }
    async shutdown() {}
  },
}));

import { AgentOS, AgentOSResponseChunkType, BUILT_IN_PERSONAS } from '../../index';
import { PROVIDER_ROWS, type ProviderRow } from '../../core/llm/providers/provider-rows';

interface Received {
  route: string;
  key: string | undefined;
  body: string;
}

const received: Received[] = [];
/** The hosts a request was refused at. */
const refused: string[] = [];
let server: http.Server;
let origin: string;
const realFetch = globalThis.fetch;

/** The events of a streamed answer (https://platform.claude.com/docs/en/build-with-claude/streaming). */
const ANSWER: Array<[string, unknown]> = [
  ['message_start', { type: 'message_start', message: { id: 'msg_gateway', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Served at the gateway.' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }],
  ['message_stop', { type: 'message_stop' }],
];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received.push({ route: `${req.method} ${req.url}`, key: req.headers['x-api-key'] as string | undefined, body });
      if ((JSON.parse(body || '{}') as { stream?: boolean }).stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(ANSWER.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_gateway', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'Served at the gateway.' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let booted: AgentOS | undefined;

beforeEach(() => {
  received.length = 0;
  refused.length = 0;
  booted = undefined;
  for (const { keyVar, urlVar } of Object.values(PROVIDER_ROWS as Record<string, ProviderRow>)) {
    for (const name of [keyVar, urlVar]) if (name) vi.stubEnv(name, '');
  }
  vi.stubEnv('ENABLE_UTILITY_AI', 'false');
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(`${origin}/`)) return realFetch(input, init);
    refused.push(new URL(url).hostname);
    return Promise.reject(new Error(`outside the test server: ${url}`));
  });
});

afterEach(async () => {
  if (booted) await booted.shutdown();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('AgentOS.create() with ANTHROPIC_BASE_URL set', () => {
  it("sends a turn's requests and the key to that base URL, and none to api.anthropic.com", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-gateway-test');
    vi.stubEnv('ANTHROPIC_BASE_URL', ` ${origin}\n`);

    booted = await AgentOS.create({ personas: BUILT_IN_PERSONAS });
    let text = '';
    const errors: string[] = [];
    for await (const chunk of booted.processRequest({
      userId: 'user-42', sessionId: 'gateway-turn', selectedPersonaId: 'v_researcher',
      textInput: 'Summarize the open incidents from this week.',
    })) {
      if (chunk.type === AgentOSResponseChunkType.TEXT_DELTA) text += (chunk as { textDelta?: string }).textDelta ?? '';
      if (chunk.type === AgentOSResponseChunkType.ERROR) errors.push(`${(chunk as { code?: string }).code}: ${(chunk as { message?: string }).message}`);
    }

    expect(errors).toEqual([]);
    expect(text).toContain('Served at the gateway.');
    expect(received.some((request) => request.body.includes('Summarize the open incidents from this week.'))).toBe(true);
    for (const request of received) {
      expect(request.route).toBe('POST /v1/messages');
      expect(request.key).toBe('sk-ant-gateway-test');
    }
    expect(refused.filter((host) => host.endsWith('anthropic.com'))).toEqual([]);
  });
});
