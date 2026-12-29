/**
 * @file provider-health-per-key.e2e.test.ts
 * A call's own key has a health record of its own: one caller's revoked key
 * opens the breaker for the calls on that key, and not for every caller of
 * the provider on the key in the environment.
 *
 * Drives generateText and streamText through the real provider manager and
 * OpenAIProvider; only fetch is stubbed, answering by the key a request
 * carries.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

import { generateText } from '../generateText.js';
import { streamText } from '../streamText.js';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry.js';
import { MAX_SCOPED_HEALTH_RECORDS, LLMProviderHealthRegistry } from '../../core/safety/LLMProviderHealthRegistry.js';
import { providerHealthKey } from '../runtime/providerHealthKey.js';

const GOOD = 'sk-env-good-key';
const REVOKED = 'sk-tenant-revoked-key';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** The key a request carried in its Authorization header. */
function keyOf(init?: RequestInit): string {
  return new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
}

/** OpenAI's API, which takes GOOD and answers 401 for any other key. */
function openAI(): void {
  fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    if (keyOf(init) !== GOOD) {
      return jsonResponse({ error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' } }, 401);
    }
    if (/\/v1\/models/.test(u)) return jsonResponse({ object: 'list', data: [{ id: 'gpt-4.1', object: 'model', created: 1, owned_by: 'openai' }] });
    if (/\/v1\/chat\/completions/.test(u)) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
      if (body.stream) {
        const chunks = [
          { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4.1', choices: [{ index: 0, delta: { role: 'assistant', content: 'Served.' }, finish_reason: null }] },
          { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4.1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } },
        ];
        return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return jsonResponse({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-4.1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Served.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      });
    }
    throw new Error(`unexpected request ${u}`);
  });
}

const requestsWith = (key: string) => fetchMock.mock.calls.filter(([, init]) => keyOf(init as RequestInit) === key).length;

beforeEach(() => {
  fetchMock.mockReset();
  globalLLMProviderHealth.reset();
  vi.stubEnv('OPENAI_API_KEY', GOOD);
  openAI();
});

afterEach(() => {
  vi.unstubAllEnvs();
  globalLLMProviderHealth.reset();
});

describe("a revoked key opens the breaker for its own calls, not for the provider's", () => {
  it('generateText on the environment key still runs after a caller key is refused', async () => {
    const call = (apiKey?: string) =>
      generateText({ provider: 'openai', model: 'gpt-4.1', prompt: 'Hello?', fallbackProviders: [], ...(apiKey ? { apiKey } : {}) });

    await expect(call(REVOKED)).rejects.toThrow();
    const revokedRequests = requestsWith(REVOKED);
    expect(revokedRequests).toBeGreaterThan(0);

    expect((await call()).text).toBe('Served.');
    // The revoked key's own breaker is open: its next call sends nothing.
    await expect(call(REVOKED)).rejects.toThrow(/circuit open/i);
    expect(requestsWith(REVOKED)).toBe(revokedRequests);
    expect(globalLLMProviderHealth.isOpen('openai')).toBe(false);
    const env = () => ({ providerId: 'openai', apiKey: GOOD });
    expect(globalLLMProviderHealth.isOpen(providerHealthKey({ providerId: 'openai', apiKey: REVOKED }, env))).toBe(true);
  });

  it("a call passing the environment's own key shares the environment's record", async () => {
    // The key OpenAI refuses is the one in the environment, passed inline too.
    vi.stubEnv('OPENAI_API_KEY', REVOKED);
    const call = (apiKey?: string) =>
      generateText({ provider: 'openai', model: 'gpt-4.1', prompt: 'Hello?', fallbackProviders: [], ...(apiKey ? { apiKey } : {}) });

    await expect(call(REVOKED)).rejects.toThrow();
    const requests = requestsWith(REVOKED);

    // The environment call is the same request, and its breaker is the one just opened.
    await expect(call()).rejects.toThrow(/circuit open/i);
    expect(requestsWith(REVOKED)).toBe(requests);
    expect(globalLLMProviderHealth.isOpen('openai')).toBe(true);
  });

  it('streamText on the environment key still runs after a caller key is refused', async () => {
    /** The stream's text, and the error part it ended with, if any. */
    const drain = async (apiKey?: string) => {
      const result = streamText({ provider: 'openai', model: 'gpt-4.1', prompt: 'Hello?', fallbackProviders: [], ...(apiKey ? { apiKey } : {}) });
      let text = '';
      let error: Error | undefined;
      for await (const part of result.fullStream) {
        if (part.type === 'text') text += part.text;
        if (part.type === 'error') error = part.error;
      }
      return { text, error };
    };

    // A stream reports its failure as an error part.
    const refused = await drain(REVOKED);
    expect(refused.error).toBeDefined();
    expect(requestsWith(REVOKED)).toBeGreaterThan(0);

    expect(await drain()).toEqual({ text: 'Served.', error: undefined });
    expect(globalLLMProviderHealth.isOpen('openai')).toBe(false);
  });
});

describe('providerHealthKey', () => {
  const shared = (apiKey?: string, baseUrl?: string) => () => ({ providerId: 'openai', apiKey, baseUrl });

  it("is the provider's id when the call brings nothing of its own, or brings what the provider already has", () => {
    expect(providerHealthKey({ providerId: 'openai', apiKey: GOOD })).toBe('openai');
    expect(providerHealthKey({ providerId: 'openai', apiKey: GOOD }, shared(GOOD))).toBe('openai');
    expect(providerHealthKey({ providerId: 'openai', apiKey: GOOD, baseUrl: 'https://gw.example/v1' }, shared(GOOD, 'https://gw.example/v1'))).toBe('openai');
  });

  it('is the id with a digest of the key and base URL when they differ, stable and holding no part of the key', () => {
    const keyed = providerHealthKey({ providerId: 'openai', apiKey: REVOKED }, shared(GOOD));
    expect(keyed).toMatch(/^openai@[0-9a-f]{12}$/);
    expect(keyed).not.toContain(REVOKED.slice(3, 10));
    expect(providerHealthKey({ providerId: 'openai', apiKey: REVOKED }, shared(GOOD))).toBe(keyed);
    expect(providerHealthKey({ providerId: 'openai', apiKey: REVOKED, baseUrl: 'https://gw.example/v1' }, shared(GOOD))).not.toBe(keyed);
    // No key in the environment: the resolver throws, and the call's key is its own.
    const none = () => {
      throw new Error('No API key for openai.');
    };
    expect(providerHealthKey({ providerId: 'openai', apiKey: REVOKED }, none)).toBe(keyed);
  });
});

describe('the per-credential records', () => {
  it('are kept up to MAX_SCOPED_HEALTH_RECORDS, the one that failed least recently dropped first, and the providers\' kept', () => {
    const registry = new LLMProviderHealthRegistry();
    // Each 401 trip logs an error line.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fail = (id: string) => registry.recordFailure(id, Object.assign(new Error('invalid key'), { httpStatus: 401 }));
    fail('openai');
    for (let n = 0; n < MAX_SCOPED_HEALTH_RECORDS; n += 1) fail(`openai@${n.toString(16).padStart(12, '0')}`);
    // The first scoped record fails again, so it is now the most recent.
    fail('openai@000000000000');
    fail('openai@ffffffffffff');

    expect(registry.isOpen('openai')).toBe(true);
    expect(registry.isOpen('openai@000000000000')).toBe(true);
    expect(registry.isOpen('openai@ffffffffffff')).toBe(true);
    // The second one failed least recently, and was dropped.
    expect(registry.getStats('openai@000000000001')).toBeNull();
  });
});

describe("a provider's run of failures", () => {
  const CALL = { provider: 'openai', model: 'gpt-4.1', prompt: 'Hello?', fallbackProviders: [] };
  const noop = { description: 'Does nothing.', parameters: { type: 'object', properties: {} }, execute: async () => 'ok' };

  // Failures far apart would otherwise add up, over any number of good streams, until the breaker opened.
  it.each([
    ['a stream', () => streamText(CALL)],
    ['a stream in prompt tool mode', () => streamText({ ...CALL, toolMode: 'prompt', tools: { noop } })],
  ])('ends with %s that ends well', async (_kind, start) => {
    for (let n = 0; n < 2; n += 1) globalLLMProviderHealth.recordFailure('openai', Object.assign(new Error('Bad gateway'), { httpStatus: 502 }));
    expect(globalLLMProviderHealth.getStats('openai')).toMatchObject({ state: 'closed', failureCount: 2 });

    const result = start();
    let text = '';
    for await (const piece of result.textStream) text += piece;

    expect(text).toBe('Served.');
    expect(globalLLMProviderHealth.getStats('openai')).toMatchObject({ failureCount: 0 });
  });

  it('ends with an answer of generateText()', async () => {
    globalLLMProviderHealth.recordFailure('openai', Object.assign(new Error('Bad gateway'), { httpStatus: 502 }));

    expect((await generateText(CALL)).text).toBe('Served.');
    expect(globalLLMProviderHealth.getStats('openai')).toMatchObject({ failureCount: 0 });
  });
});

describe('an answer with no choices', () => {
  const CALL = {
    provider: 'openai',
    model: 'gpt-4.1',
    messages: [
      { role: 'user' as const, content: 'First question?' },
      { role: 'assistant' as const, content: 'The first reply.' },
      { role: 'user' as const, content: 'Second question?' },
    ],
  };

  /** What gpt-4.1 streams before [DONE]. */
  let streamedNothing = '';

  beforeEach(() => {
    streamedNothing = '';
    // gpt-4.1 answers with nothing; any other model answers.
    const served = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; stream?: boolean };
      if (body.model !== 'gpt-4.1') return served(url, init);
      if (body.stream) return new Response(`${streamedNothing}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      return jsonResponse({ id: 'c1', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [], usage: { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 } });
    });
  });

  type Call = Parameters<typeof generateText>[0];
  const PROMPT_TOOLS = {
    toolMode: 'prompt' as const,
    tools: { noop: { description: 'Does nothing.', parameters: { type: 'object', properties: {} }, execute: async () => 'ok' } },
  };
  /** The text of a stream read to its end; the error it ends with is thrown. */
  const streamed = async (call: Call): Promise<string> => {
    let text = '';
    for await (const part of streamText(call).fullStream) {
      if (part.type === 'text') text += part.text;
      if (part.type === 'error') throw part.error;
    }
    return text;
  };

  it('is an error of a stream that reports its usage and nothing else, and the usage still counts', async () => {
    streamedNothing = `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'gpt-4.1', choices: [], usage: { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 } })}\n\n`;
    const result = streamText({ ...CALL, fallbackProviders: [{ provider: 'openai', model: 'gpt-4o' }] });
    let text = '';
    for await (const piece of result.textStream) text += piece;

    expect(text).toBe('Served.');
    // The 5 tokens of the empty answer, and what the fallback's answer reports.
    expect((await result.usage).promptTokens).toBeGreaterThan(5);
  });

  it.each([
    ['generateText() in prompt tool mode', async (call: Call) => (await generateText({ ...call, ...PROMPT_TOOLS })).text],
    ['streamText()', streamed],
    ['streamText() in prompt tool mode', (call: Call) => streamed({ ...call, ...PROMPT_TOOLS })],
  ])('is an error of %s, counted against the provider and passed on to a fallback', async (_path, textOf) => {
    await expect(textOf({ ...CALL, fallbackProviders: [] })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(globalLLMProviderHealth.getStats('openai')).toMatchObject({ failureCount: 1 });

    expect(await textOf({ ...CALL, fallbackProviders: [{ provider: 'openai', model: 'gpt-4o' }] })).toBe('Served.');
  });

  it('is an error of generateText(), never the reply before it', async () => {
    await expect(generateText({ ...CALL, fallbackProviders: [] })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE', message: 'openai answered with no choices',
    });
    expect(globalLLMProviderHealth.getStats('openai')).toMatchObject({ failureCount: 1 });
  });

  it('moves the call on to a fallback', async () => {
    const result = await generateText({ ...CALL, fallbackProviders: [{ provider: 'openai', model: 'gpt-4o' }] });

    expect(result.text).toBe('Served.');
    expect(result.model).toBe('gpt-4o');
  });
});
