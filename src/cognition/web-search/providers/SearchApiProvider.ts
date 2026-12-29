/**
 * @module web-search/providers/SearchApiProvider
 *
 * SearchApi (searchapi.io) web search provider: Google results over one GET request. A separate service from SerpApi
 * and Serper, with keys of its own.
 */
import type { IWebSearchProvider, WebSearchResult } from '../types';
import { ApiKeyPool } from '../../../core/providers/ApiKeyPool.js';
import { drawSearchKey, settleSearchAnswer } from './searchKeyFailure.js';

const ENDPOINT = 'https://www.searchapi.io/api/v1/search';
const REQUEST_TIMEOUT_MS = 30_000;

/** The start of SearchApi's `error` on a 200 when Google has no match, which is an empty list and not a failure. */
const NO_RESULTS = "Google didn't return any results";

/** A key that can go into a header: visible ASCII only. `fetch` quotes the whole header value when it refuses one. */
const SENDABLE_KEY = /^[\x21-\x7e]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The parsed http(s) address, or null for anything else. */
function webUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
}

/** Whether a link is Google's opaque redirect (`https://www.google.com/goto?url=...`), which does not name the site. */
function isGoogleRedirect(url: URL): boolean {
  return /^(?:www\.)?google\.com$/.test(url.hostname) && url.pathname === '/goto';
}

/**
 * One `organic_results` row as a result, or null for a row without an http(s) link. A Google redirect is kept as
 * returned, with the site SearchApi names in `domain` added to its title: `Title (site)`.
 */
function toResult(row: unknown): WebSearchResult | null {
  if (!isRecord(row)) return null;
  const url = webUrl(row.link);
  if (!url) return null;
  const title = typeof row.title === 'string' ? row.title : '';
  const site = isGoogleRedirect(url) && typeof row.domain === 'string' ? row.domain.trim() : '';
  return {
    url: String(row.link),
    title: site ? `${title} (${site})`.trim() : title,
    snippet: typeof row.snippet === 'string' ? row.snippet : '',
  };
}

/** The error of a 2xx that is not a completed search. `reason` is this module's own text, never the answer's. */
function unusableAnswer(httpStatus: number, reason: string): Error {
  return new Error(`SearchApi search failed (${httpStatus}): ${reason}`);
}

/** The results of a 2xx's body: an empty list when the search found nothing, an error when it did not complete. */
function resultsOf(body: string, httpStatus: number): WebSearchResult[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    // The parse error quotes the body.
    throw unusableAnswer(httpStatus, 'the answer is not JSON');
  }
  if (!isRecord(data)) throw unusableAnswer(httpStatus, 'the answer is not an object');

  const metadata = isRecord(data.search_metadata) ? data.search_metadata : null;
  const status = metadata?.status;
  if (status !== undefined && status !== null && status !== 'Success') throw unusableAnswer(httpStatus, 'the search did not complete');

  if (data.error !== undefined && data.error !== null) {
    if (typeof data.error === 'string' && data.error.startsWith(NO_RESULTS)) return [];
    throw unusableAnswer(httpStatus, 'the answer carries an error');
  }

  const rows = data.organic_results;
  if (rows === undefined || rows === null) {
    if (status === 'Success') return [];
    throw unusableAnswer(httpStatus, 'the answer has no results and does not say the search completed');
  }
  if (!Array.isArray(rows)) throw unusableAnswer(httpStatus, 'organic_results is not a list');

  const results = rows.map(toResult).filter((result): result is WebSearchResult => result !== null);
  if (rows.length > 0 && results.length === 0) throw unusableAnswer(httpStatus, 'no result has a usable link');
  return results;
}

/**
 * Web search provider backed by SearchApi's `google` engine (https://www.searchapi.io/docs/google). It is used only
 * when a host registers it. Google returns some links as redirects of its own (`https://www.google.com/goto?url=...`),
 * which may not open the site; they are kept as returned, with the site in the title when SearchApi names it.
 *
 * @example
 * ```typescript
 * service.registerProvider(new SearchApiProvider(process.env.SEARCHAPI_API_KEY!));
 * ```
 */
export class SearchApiProvider implements IWebSearchProvider {
  readonly providerId = 'searchapi' as const;
  readonly weight = 1.0;

  private readonly keyPool: ApiKeyPool;

  /** @param apiKey - One SearchApi key, or several separated by commas. */
  constructor(apiKey: string) {
    this.keyPool = new ApiKeyPool(apiKey, { id: 'searchapi' });
  }

  /** Whether at least one key was given. */
  isAvailable(): boolean {
    return this.keyPool.hasKeys;
  }

  /**
   * Searches with the next key of the pool. A rejected key (401) or a throttle (429) marks the key and throws, naming
   * the status, as does any other answer that is not 2xx; the next search draws another key. A key that cannot go into
   * a header is marked the same way, without a request. A 2xx that reports an error or an unfinished search throws too,
   * and leaves the key in rotation, since the API accepted it. No error quotes the key or the answer.
   *
   * @param query - The search query.
   * @param limit - The most results to return, from Google's first page (up to 10).
   */
  async search(query: string, limit: number = 5): Promise<WebSearchResult[]> {
    const apiKey = drawSearchKey(this.keyPool, 'SearchApi');
    const startedAt = Date.now();
    if (!SENDABLE_KEY.test(apiKey)) {
      this.keyPool.markFailed(apiKey, 'auth', { at: startedAt });
      throw new Error('SearchApi search: the API key has a character that cannot go into a header');
    }

    // No `num`: Google serves pages of up to 10 whatever it says, so the list is cut here instead.
    const params = new URLSearchParams({ engine: 'google', q: query });
    const res = await fetch(`${ENDPOINT}?${params}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    try {
      await settleSearchAnswer(this.keyPool, apiKey, res, 'SearchApi', startedAt);
    } catch {
      // The shared error ends with the start of the answer's body; the status alone is kept.
      throw new Error(`SearchApi search failed (${res.status})`);
    }

    return resultsOf(await res.text(), res.status).slice(0, Math.max(0, limit));
  }
}
