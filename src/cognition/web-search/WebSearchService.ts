/**
 * @module web-search/WebSearchService
 *
 * Multi-provider web search orchestrator.
 * Pipeline: parallel search → semantic dedup → RRF fusion → optional neural reranking.
 */
import type {
  IWebSearchProvider,
  WebSearchConfig,
  EnrichedSearchResult,
  RRFCandidate,
} from './types';
import { normalizeUrl, computeWeightedRRF } from './fusion';
import { semanticDedup } from './dedup';
import type { ILogger } from '../../core/logging/ILogger';
import { createLogger } from '../../core/logging/loggerFactory';

/** The error names a line writes as given; any other name is written as `Error`. */
const KNOWN_ERROR_NAMES = new Set([
  'Error', 'TypeError', 'SyntaxError', 'RangeError', 'ReferenceError', 'URIError', 'EvalError', 'AggregateError',
  'AbortError', 'TimeoutError', 'NetworkError',
]);
/** The network and runtime error codes a line writes as given; any other code is left out. */
const KNOWN_ERROR_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'EPIPE', 'ABORT_ERR', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'UND_ERR_ABORTED', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
/** The bundled providers' error form, `Tavily search failed (401): <body>`, from the start of the message. */
const PROVIDER_FAILURE = /^[A-Za-z][A-Za-z0-9 ._-]{0,39} search failed \((\d{3})\)(?::|$)/;

/** `value` when it is one of `known`, else undefined. */
function known(value: unknown, names: ReadonlySet<string>): string | undefined {
  return typeof value === 'string' && names.has(value) ? value : undefined;
}

/** `value` when it is a whole number in the HTTP status range, else undefined. */
function httpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

/**
 * What a log line says of a rejection, with no text copied from its message, since a message can quote an answer's
 * body (the bundled providers append it, and a JSON parse error of a malformed body repeats it) or the query:
 *
 * - `error`: the error's name, and its code or its cause's code where one is set (`TypeError (ECONNRESET)`), each only
 *   when it is one of {@link KNOWN_ERROR_NAMES} or {@link KNOWN_ERROR_CODES}, so a value a provider put in those fields
 *   is never written: another name is written as `Error` and another code is left out; `non-error rejection` for a
 *   reason that is not an Error, `unprintable rejection` for one that cannot be read.
 * - `status`: a numeric `status` or `statusCode` field on the error, else the status of the bundled providers' form
 *   `<name> search failed (<status>)` at the start of the message, each only from 100 to 599; a number elsewhere in a
 *   message is not a status.
 */
function describeRejection(reason: unknown): { error: string; status?: number } {
  if (typeof reason !== 'object' || reason === null) return { error: 'non-error rejection' };
  let error: string;
  try {
    const { name, code, cause } = reason as { name?: unknown; code?: unknown; cause?: unknown };
    const causeCode = typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
    const kind = reason instanceof Error ? (known(name, KNOWN_ERROR_NAMES) ?? 'Error') : 'non-error rejection';
    const errorCode = known(code, KNOWN_ERROR_CODES) ?? known(causeCode, KNOWN_ERROR_CODES);
    error = errorCode ? `${kind} (${errorCode})` : kind;
  } catch {
    return { error: 'unprintable rejection' };
  }
  let status: number | undefined;
  try {
    const fields = reason as { status?: unknown; statusCode?: unknown; message?: unknown };
    status = httpStatus(fields.status) ?? httpStatus(fields.statusCode);
    if (status === undefined && reason instanceof Error && typeof fields.message === 'string') {
      const form = PROVIDER_FAILURE.exec(fields.message);
      if (form) status = httpStatus(Number(form[1]));
    }
  } catch {
    // A status that cannot be read is left out; the kind is still written.
  }
  return status === undefined ? { error } : { error, status };
}

export class WebSearchService {
  private providers: IWebSearchProvider[] = [];
  private readonly config: Required<
    Pick<WebSearchConfig, 'dedupThreshold' | 'maxResults'>
  > & WebSearchConfig;
  private readonly logger: ILogger;

  constructor(config?: WebSearchConfig) {
    this.config = {
      dedupThreshold: config?.dedupThreshold ?? 0.85,
      maxResults: config?.maxResults ?? 12,
      ...config,
    };
    this.logger = config?.logger ?? createLogger('WebSearchService');
  }

  /** Register a search provider. */
  registerProvider(provider: IWebSearchProvider): void {
    this.providers.push(provider);
  }

  /** Check if any providers are registered and available. */
  hasProviders(): boolean {
    return this.providers.some((p) => p.isAvailable());
  }

  /** List registered provider IDs. */
  listProviders(): string[] {
    return this.providers.map((p) => p.providerId);
  }

  /**
   * Full search pipeline: parallel query → dedup → RRF → optional rerank.
   *
   * @param query - Search query string
   * @param options - Override maxResults or disable reranking
   */
  async search(
    query: string,
    options?: { maxResults?: number; rerank?: boolean }
  ): Promise<EnrichedSearchResult[]> {
    const available = this.providers.filter((p) => p.isAvailable());
    if (available.length === 0) return [];

    // ── Parallel search across all available providers ──
    const settled = await Promise.allSettled(
      available.map((p) => p.search(query))
    );

    // ── A provider whose search rejected is left out, with one line naming it, its error's kind and its status ──
    const answered = settled.filter((outcome) => outcome.status === 'fulfilled').length;
    for (let i = 0; i < available.length; i++) {
      const outcome = settled[i];
      if (outcome.status === 'fulfilled') continue;
      try {
        this.logger.warn('web_search.provider_failed', {
          providerId: available[i].providerId,
          ...describeRejection(outcome.reason),
          answered,
          providers: available.length,
        });
      } catch {
        // A failing log sink never costs the other providers' results.
      }
    }

    // ── Collect as RRF candidates ──
    const allCandidates: RRFCandidate[] = [];
    for (let i = 0; i < available.length; i++) {
      const outcome = settled[i];
      if (outcome.status !== 'fulfilled') continue;
      const provider = available[i];
      for (let rank = 0; rank < outcome.value.length; rank++) {
        const r = outcome.value[rank];
        allCandidates.push({
          url: r.url,
          normalizedUrl: normalizeUrl(r.url),
          title: r.title,
          snippet: r.snippet,
          content: r.content,
          providerRanks: new Map([[provider.providerId, rank]]),
          providerSources: [provider.providerId],
          rrfScore: 0,
          relevanceScore: r.relevanceScore,
        });
      }
    }

    if (allCandidates.length === 0) return [];

    // ── Semantic dedup ──
    const deduped = semanticDedup(allCandidates, this.config.dedupThreshold);

    // ── RRF scoring with provider weights ──
    const weights: Record<string, number> = {};
    for (const p of available) {
      weights[p.providerId] = p.weight;
    }
    computeWeightedRRF(deduped, weights);

    // ── Slice to max results ──
    const maxResults = options?.maxResults ?? this.config.maxResults;
    const enriched: EnrichedSearchResult[] = deduped.slice(0, maxResults).map((c) => ({
      url: c.url,
      title: c.title,
      snippet: c.snippet,
      content: c.content,
      relevanceScore: c.relevanceScore,
      providerSources: c.providerSources,
      rrfScore: c.rrfScore,
    }));

    // ── Neural reranking (optional) ──
    const shouldRerank = options?.rerank !== false;
    if (shouldRerank && this.config.reranker && this.config.rerankChain) {
      try {
        const chunks = enriched.map((r, i) => ({
          id: `search-${i}`,
          originalDocumentId: r.url,
          content: r.content ?? r.snippet,
          relevanceScore: r.rrfScore,
          metadata: { url: r.url, title: r.title },
        }));

        const reranked = await this.config.reranker.rerankChain(
          query,
          chunks,
          this.config.rerankChain
        );

        const resultMap = new Map(enriched.map((r, i) => [`search-${i}`, r]));
        return reranked.map((chunk) => {
          const original = resultMap.get(chunk.id)!;
          return { ...original, rerankScore: chunk.relevanceScore ?? 0 };
        });
      } catch {
        // Reranking failure is non-fatal
      }
    }

    return enriched;
  }

  /** Convenience: return a function matching the legacy SearchFn signature. */
  asSearchFn(): (query: string) => Promise<EnrichedSearchResult[]> {
    return (query: string) => this.search(query);
  }
}
