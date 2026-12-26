/**
 * @file SearchApiProvider.test.ts
 * The request a SearchApi search sends; how its rows map, Google's redirect links included; which 200s are an empty
 * list and which are failures; and what each answer does to the key: a rejected key (401) and a throttle (429) mark
 * it, a 200 that reports an error does not. No error quotes the key or the answer. `fetch` is stubbed; nothing leaves
 * the process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SearchApiProvider as ExportedProvider, WebSearchService } from '../index';
import { SearchApiProvider as ListedProvider } from '../providers/index';
import { SearchApiProvider } from '../providers/SearchApiProvider';

const fetchMock = vi.fn();

function answer(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** The key each search carried in its Authorization header, in order. */
function keysSent(): string[] {
  return fetchMock.mock.calls.map(([, init]) =>
    String(((init as RequestInit).headers as Record<string, string>).Authorization).replace(/^Bearer /, ''),
  );
}

function poolOf(provider: SearchApiProvider): { snapshot(): Array<Record<string, unknown>> } {
  return (provider as unknown as { keyPool: { snapshot(): Array<Record<string, unknown>> } }).keyPool;
}

/** The message a search rejects with. */
async function messageOfFailure(provider: SearchApiProvider): Promise<string> {
  const reason: unknown = await provider.search('weather today').then(
    () => expect.fail('the search resolved'),
    (error: unknown) => error,
  );
  expect(reason).toBeInstanceOf(Error);
  return (reason as Error).message;
}

const done = { search_metadata: { status: 'Success' } };
const row = (n: number) => ({ position: n, link: `https://example.com/${n}`, title: `T${n}`, snippet: `about ${n}`, domain: 'example.com' });
const result = (n: number) => ({ url: `https://example.com/${n}`, title: `T${n}`, snippet: `about ${n}` });
const redirect = 'https://www.google.com/goto?url=CAESabc';

describe('SearchApiProvider', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is exported by the module and its provider list, and is available only with a key', () => {
    expect(ExportedProvider).toBe(SearchApiProvider);
    expect(ListedProvider).toBe(SearchApiProvider);
    expect(new SearchApiProvider('').isAvailable()).toBe(false);
    const provider = new SearchApiProvider('sa-alpha-0001');
    expect(provider.isAvailable()).toBe(true);
    expect([provider.providerId, provider.weight]).toEqual(['searchapi', 1]);
  });

  it('sends one GET with the query and the key in the header alone, and cuts the page to the limit', async () => {
    const provider = new SearchApiProvider('sa-alpha-0001');
    const page = Array.from({ length: 10 }, (_, i) => row(i + 1));
    fetchMock.mockImplementation(async () => answer(200, { ...done, organic_results: page }));

    expect(await provider.search('c++ & "rust" é', 2)).toEqual([result(1), result(2)]);
    expect(await provider.search('weather today')).toHaveLength(5);
    expect(await provider.search('weather today', -1)).toEqual([]);

    const [address, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const url = new URL(address);
    expect(url.origin + url.pathname).toBe('https://www.searchapi.io/api/v1/search');
    expect(Object.fromEntries(url.searchParams)).toEqual({ engine: 'google', q: 'c++ & "rust" é' });
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.headers).toEqual({ Authorization: 'Bearer sa-alpha-0001' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("keeps Google's redirect links as returned, with the site in the title when the row names it", async () => {
    const provider = new SearchApiProvider('sa-alpha-0001');
    fetchMock.mockResolvedValueOnce(
      answer(200, {
        ...done,
        organic_results: [
          { link: redirect, title: 'Release notes', snippet: 's', domain: 'devblogs.microsoft.com' },
          { link: redirect, title: 'No site' },
          { link: 'https://www.google.com/maps', title: 'Maps', domain: 'www.google.com' },
          { link: 'https://example.com/goto', title: 'Other', domain: 'example.com' },
        ],
      }),
    );
    expect(await provider.search('typescript')).toEqual([
      { url: redirect, title: 'Release notes (devblogs.microsoft.com)', snippet: 's' },
      { url: redirect, title: 'No site', snippet: '' },
      { url: 'https://www.google.com/maps', title: 'Maps', snippet: '' },
      { url: 'https://example.com/goto', title: 'Other', snippet: '' },
    ]);
  });

  it('skips rows without an http(s) link before it applies the limit', async () => {
    const provider = new SearchApiProvider('sa-alpha-0001');
    const unusable = [null, 'text', { title: 'no link' }, { link: 'javascript:alert(1)' }, { link: 'not a link' }, { link: 7 }];
    fetchMock.mockResolvedValueOnce(answer(200, { ...done, organic_results: [...unusable, row(1), row(2)] }));
    expect(await provider.search('weather today', 2)).toEqual([result(1), result(2)]);
  });

  it.each([
    ["Google's no-results error", { ...done, error: "Google didn't return any results." }],
    ['a completed search without organic_results', done],
    ['an empty list', { ...done, organic_results: [] }],
  ])('returns an empty list for %s', async (_name, body) => {
    const provider = new SearchApiProvider('sa-alpha-0001');
    fetchMock.mockResolvedValueOnce(answer(200, body));
    expect(await provider.search('weather today')).toEqual([]);
  });

  it.each([
    ['another error', { ...done, error: 'SECRET-PAYLOAD' }],
    ['an error beside results', { ...done, error: 'SECRET-PAYLOAD', organic_results: [row(1)] }],
    ['an error that is an object', { ...done, error: { message: 'SECRET-PAYLOAD' } }],
    ['a search that did not complete', { search_metadata: { status: 'SECRET-PAYLOAD' }, organic_results: [row(1)] }],
    ['neither results nor metadata', { note: 'SECRET-PAYLOAD' }],
    ['no results and metadata that names no status', { search_metadata: { id: 'SECRET-PAYLOAD' } }],
    ['a list with no usable row', { ...done, organic_results: [{ title: 'SECRET-PAYLOAD' }] }],
    ['organic_results that is not a list', { ...done, organic_results: { note: 'SECRET-PAYLOAD' } }],
    ['a body that is a list', ['SECRET-PAYLOAD']],
    ['a body that is null', 'null'],
    ['a body that is not JSON', 'SECRET-PAYLOAD'],
  ])('throws on a 200 with %s, quotes none of it and keeps the key in rotation', async (_name, body) => {
    const provider = new SearchApiProvider('sa-alpha-0001');
    fetchMock.mockResolvedValueOnce(answer(200, body));
    const message = await messageOfFailure(provider);
    expect(message).toMatch(/^SearchApi search failed \(200\): /);
    expect(message).not.toContain('SECRET');
    expect(poolOf(provider).snapshot()[0]).toMatchObject({ status: 'ok', failures: 0 });
  });

  it('names the status of an unusable 2xx that is not a 200', async () => {
    const provider = new SearchApiProvider('sa-alpha-0001');
    fetchMock.mockResolvedValueOnce(answer(202, done.search_metadata));
    expect(await messageOfFailure(provider)).toMatch(/^SearchApi search failed \(202\): /);
  });

  it('marks a rejected key and a throttled one, naming the status alone, and draws another key each time', async () => {
    const provider = new SearchApiProvider('sa-alpha-0001,sa-beta-0002,sa-gamma-0003');
    // The body SearchApi answers a made-up key with (HTTP 401).
    fetchMock.mockResolvedValueOnce(answer(401, { error: 'Invalid API key.' }));
    expect(await messageOfFailure(provider)).toBe('SearchApi search failed (401)');
    fetchMock.mockResolvedValueOnce(answer(429, { error: 'Too many requests' }, { 'retry-after': '120' }));
    expect(await messageOfFailure(provider)).toBe('SearchApi search failed (429)');
    fetchMock.mockResolvedValueOnce(answer(200, { ...done, organic_results: [row(1)] }));
    expect(await provider.search('weather today')).toEqual([result(1)]);

    const sent = keysSent();
    expect(new Set(sent).size).toBe(3);
    const states = poolOf(provider).snapshot().map((s) => [s.status, s.kind]);
    expect(states).toEqual(expect.arrayContaining([['failed', 'auth'], ['resting', 'quota'], ['ok', undefined]]));
    const resting = poolOf(provider).snapshot().find((s) => s.status === 'resting');
    expect(Number(resting?.until) - Date.now()).toBeGreaterThan(60_000);
    expect(Number(resting?.until) - Date.now()).toBeLessThanOrEqual(120_000);
  });

  it('leaves the key alone on an answer that is not its fault, and records a 200 as good', async () => {
    const provider = new SearchApiProvider('sa-alpha-0001');
    for (const status of [400, 500]) {
      fetchMock.mockResolvedValueOnce(answer(status, { error: 'weather today' }));
      expect(await messageOfFailure(provider)).toBe(`SearchApi search failed (${status})`);
      expect(poolOf(provider).snapshot()[0]).toMatchObject({ status: 'ok', failures: 0 });
    }

    fetchMock.mockResolvedValueOnce(answer(401, { error: 'Invalid API key.' }));
    await messageOfFailure(provider);
    expect(poolOf(provider).snapshot()[0]).toMatchObject({ status: 'failed', kind: 'auth' });
    fetchMock.mockResolvedValueOnce(answer(200, done));
    await provider.search('weather today');
    expect(poolOf(provider).snapshot()[0]).toMatchObject({ status: 'ok', failures: 0 });
  });

  it.each([
    ['a space', 'sa alpha'],
    ['a line break', 'sa\nalpha'],
    ['a control character', 'sa\u0007alpha'],
    ['a non-ASCII character', 'sa-\u00e1lpha'],
  ])('sends nothing for a key with %s, never quotes it, and draws the other key next', async (_name, badKey) => {
    const provider = new SearchApiProvider(`${badKey},sa-beta-0002`);
    const message = await messageOfFailure(provider);
    expect(message).toContain('cannot go into a header');
    expect(message).not.toContain('lpha');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(poolOf(provider).snapshot()[0]).toMatchObject({ status: 'failed', kind: 'auth' });

    fetchMock.mockResolvedValueOnce(answer(200, { ...done, organic_results: [row(1)] }));
    expect(await provider.search('weather today')).toEqual([result(1)]);
    expect(keysSent()).toEqual(['sa-beta-0002']);
  });

  it('bounds the whole search, body included, at 30 seconds', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
        // The headers have arrived; the body never ends, until the request's signal ends it.
        const body = new ReadableStream({
          start: (controller) => init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason)),
        });
        return new Response(body, { status: 200 });
      });
      const search = new SearchApiProvider('sa-alpha-0001').search('weather today');
      setTimeout(() => deadline.abort(new DOMException('timed out', 'TimeoutError')), 0);
      await expect(search).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(timeout).toHaveBeenCalledWith(30_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it('gives its results to WebSearchService once registered, and its status to the warn line when it fails', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const service = new WebSearchService({ logger });
    service.registerProvider(new SearchApiProvider('sa-alpha-0001'));
    fetchMock.mockResolvedValueOnce(answer(200, { ...done, organic_results: [row(1)] }));
    expect(await service.search('weather today', { rerank: false })).toMatchObject([
      { ...result(1), providerSources: ['searchapi'] },
    ]);

    fetchMock.mockResolvedValueOnce(answer(401, { error: 'Invalid API key.' }));
    expect(await service.search('weather today', { rerank: false })).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      'web_search.provider_failed',
      expect.objectContaining({ providerId: 'searchapi', status: 401 }),
    );
  });
});
