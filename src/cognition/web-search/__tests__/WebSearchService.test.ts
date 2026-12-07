/**
 * @file WebSearchService.test.ts
 * A provider whose search rejects (a refused key, a spent plan, a timeout) is left out of the fused results, and the
 * service writes one warn line naming it and its error, so an outage is seen; the other providers' results still come
 * back, and nothing from the request, the key least of all, reaches the line.
 */
import { describe, expect, it, vi } from 'vitest';
import { WebSearchService } from '../WebSearchService';
import type { IWebSearchProvider, WebSearchResult } from '../types';
import type { ILogger } from '../../../core/logging/ILogger';

const KEY = 'sk-test-secret-0001';

/** A provider holding a key, whose search answers with `answer`. */
function provider(providerId: string, answer: () => Promise<WebSearchResult[]>): IWebSearchProvider & { apiKey: string } {
  return { providerId, weight: 1, apiKey: KEY, isAvailable: () => true, search: vi.fn(answer) };
}

type LogFn = (message: string, meta?: Record<string, any>) => void;

/** A logger that records every call. */
function recordingLogger() {
  return { info: vi.fn<LogFn>(), warn: vi.fn<LogFn>(), error: vi.fn<LogFn>(), debug: vi.fn<LogFn>() } satisfies ILogger;
}

describe('WebSearchService with a provider that rejects', () => {
  it('returns the other provider\'s result and writes one warn line naming the failed provider, never the key', async () => {
    const logger = recordingLogger();
    const service = new WebSearchService({ logger });
    service.registerProvider(provider('tavily', () => Promise.reject(new Error('Tavily search failed (401)'))));
    service.registerProvider(
      provider('serper', async () => [{ url: 'https://example.com/a', title: 'A', snippet: 'about a' }]),
    );

    const results = await service.search(`weather today ${KEY}`, { rerank: false });

    expect(results.map((r) => r.url)).toEqual(['https://example.com/a']);
    expect(results[0].providerSources).toEqual(['serper']);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const line = JSON.stringify(logger.warn.mock.calls[0]);
    expect(line).toContain('tavily');
    expect(line).toContain('401');

    const everything = JSON.stringify([
      logger.info.mock.calls,
      logger.warn.mock.calls,
      logger.error.mock.calls,
      logger.debug.mock.calls,
    ]);
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain('weather today');
  });

  it('still returns the other provider\'s result when the logger throws', async () => {
    const logger = recordingLogger();
    logger.warn.mockImplementation(() => {
      throw new Error('log sink down');
    });
    const service = new WebSearchService({ logger });
    service.registerProvider(provider('tavily', () => Promise.reject(new Error('Tavily search failed (429)'))));
    service.registerProvider(
      provider('serper', async () => [{ url: 'https://example.com/a', title: 'A', snippet: 'about a' }]),
    );

    const results = await service.search('weather today', { rerank: false });

    expect(results.map((r) => r.url)).toEqual(['https://example.com/a']);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('logs a rejection whose reason cannot be turned into a string, and keeps the other result', async () => {
    const logger = recordingLogger();
    const service = new WebSearchService({ logger });
    service.registerProvider(provider('brave', () => Promise.reject(Object.create(null))));
    service.registerProvider(
      provider('serper', async () => [{ url: 'https://example.com/a', title: 'A', snippet: 'about a' }]),
    );

    const results = await service.search('weather today', { rerank: false });

    expect(results.map((r) => r.url)).toEqual(['https://example.com/a']);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls[0])).toContain('brave');
  });

  it('logs an error whose message cannot be read', async () => {
    const logger = recordingLogger();
    const unreadable = new Error('placeholder');
    Object.defineProperty(unreadable, 'message', {
      get() {
        throw new Error('no message');
      },
    });
    const service = new WebSearchService({ logger });
    service.registerProvider(provider('brave', () => Promise.reject(unreadable)));
    service.registerProvider(
      provider('serper', async () => [{ url: 'https://example.com/a', title: 'A', snippet: 'about a' }]),
    );

    const results = await service.search('weather today', { rerank: false });

    expect(results.map((r) => r.url)).toEqual(['https://example.com/a']);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls[0])).toContain('brave');
  });

  it('drops the answer body a provider error carries and the query an error repeats', async () => {
    const logger = recordingLogger();
    const service = new WebSearchService({ logger });
    service.registerProvider(
      provider('serper', () =>
        Promise.reject(new Error(`Serper search failed (400): {"error":"bad query: weather today","key":"${KEY}"}`)),
      ),
    );
    service.registerProvider(provider('brave', () => Promise.reject(new Error('no answer for weather today'))));
    service.registerProvider(
      provider('tavily', async () => [{ url: 'https://example.com/a', title: 'A', snippet: 'about a' }]),
    );

    const results = await service.search('weather today', { rerank: false });

    expect(results.map((r) => r.url)).toEqual(['https://example.com/a']);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    const lines = JSON.stringify(logger.warn.mock.calls);
    expect(lines).toContain('serper');
    expect(lines).toContain('400');
    expect(lines).toContain('brave');
    expect(lines).not.toContain(KEY);
    expect(lines).not.toContain('weather today');
  });

  it('logs only the kind of an error that names no status, never the body its message quotes', async () => {
    const logger = recordingLogger();
    const service = new WebSearchService({ logger });
    // A malformed answer body read with `res.json()`: the runtime's parse error quotes the body, here a key.
    service.registerProvider(
      provider('serper', () => Promise.reject(new SyntaxError(`Unexpected token 's', "${KEY}" is not valid JSON`))),
    );
    // A network failure: `fetch` throws `fetch failed` with the socket's code on its cause.
    service.registerProvider(
      provider('brave', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))),
    );
    service.registerProvider(
      provider('tavily', async () => [{ url: 'https://example.com/a', title: 'A', snippet: 'about a' }]),
    );

    const results = await service.search('weather today', { rerank: false });

    expect(results.map((r) => r.url)).toEqual(['https://example.com/a']);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    const lines = JSON.stringify(logger.warn.mock.calls);
    expect(lines).toContain('serper');
    expect(lines).toContain('SyntaxError');
    expect(lines).toContain('brave');
    expect(lines).toContain('ECONNRESET');
    expect(lines).not.toContain(KEY);
    expect(lines).not.toContain('sk-test');
  });

  it('takes a status only from the error\'s own field or the providers\' "<name> search failed (<status>)" form', async () => {
    const logger = recordingLogger();
    const service = new WebSearchService({ logger });
    // A malformed body holding a key and a parenthesised number: the parse error quotes both, and neither is a status.
    service.registerProvider(
      provider('serper', () =>
        Promise.reject(new SyntaxError(`Unexpected token 'k', "${KEY}(400)" is not valid JSON`)),
      ),
    );
    // An HTTP client's error that carries its status as a field.
    service.registerProvider(
      provider('brave', () => Promise.reject(Object.assign(new Error(`upstream refused ${KEY}`), { status: 503 }))),
    );
    service.registerProvider(
      provider('tavily', async () => [{ url: 'https://example.com/a', title: 'A', snippet: 'about a' }]),
    );

    const results = await service.search('weather today', { rerank: false });

    expect(results.map((r) => r.url)).toEqual(['https://example.com/a']);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    const byProvider = Object.fromEntries(
      logger.warn.mock.calls.map(([, meta]) => [meta?.providerId as string, meta as Record<string, unknown>]),
    );
    expect(byProvider.serper).toMatchObject({ error: 'SyntaxError' });
    expect(byProvider.serper).not.toHaveProperty('status');
    expect(byProvider.brave).toMatchObject({ error: 'Error', status: 503 });
    const lines = JSON.stringify(logger.warn.mock.calls);
    expect(lines).not.toContain('sk-test');
    expect(lines).not.toContain('upstream refused');
  });

  it('writes only a known error name and a known code, never a value a provider put in those fields', async () => {
    const logger = recordingLogger();
    const service = new WebSearchService({ logger });
    service.registerProvider(
      provider('serper', () =>
        Promise.reject(Object.assign(new Error('refused'), { name: 'ApiKey123', code: 'API_KEY_123', cause: { code: 'SK_SECRET_9' } })),
      ),
    );
    service.registerProvider(
      provider('brave', () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'SK_SECRET_9' } }))),
    );
    service.registerProvider(
      provider('tavily', async () => [{ url: 'https://example.com/a', title: 'A', snippet: 'about a' }]),
    );

    const results = await service.search('weather today', { rerank: false });

    expect(results.map((r) => r.url)).toEqual(['https://example.com/a']);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    const byProvider = Object.fromEntries(
      logger.warn.mock.calls.map(([, meta]) => [meta?.providerId as string, meta as Record<string, unknown>]),
    );
    expect(byProvider.serper).toMatchObject({ error: 'Error' });
    expect(byProvider.brave).toMatchObject({ error: 'TypeError' });
    const lines = JSON.stringify(logger.warn.mock.calls);
    expect(lines).not.toContain('ApiKey123');
    expect(lines).not.toContain('API_KEY_123');
    expect(lines).not.toContain('SK_SECRET_9');
  });

  it('takes a status from the providers\' form only when it is in the HTTP range', async () => {
    const logger = recordingLogger();
    const service = new WebSearchService({ logger });
    service.registerProvider(provider('serper', () => Promise.reject(new Error('Serper search failed (999)'))));
    service.registerProvider(provider('brave', () => Promise.reject(new Error('Brave search failed (000)'))));
    service.registerProvider(
      provider('tavily', async () => [{ url: 'https://example.com/a', title: 'A', snippet: 'about a' }]),
    );

    await service.search('weather today', { rerank: false });

    expect(logger.warn).toHaveBeenCalledTimes(2);
    for (const [, meta] of logger.warn.mock.calls) expect(meta).not.toHaveProperty('status');
  });
});
