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

/** The most of a rejection's message a log line carries. */
const MAX_ERROR_CHARS = 200;

/** An error's name: letters and digits, as `SyntaxError` or `TimeoutError`. */
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
/** A system or runtime error code: capitals, digits and underscores, as `ECONNRESET` or `UND_ERR_CONNECT_TIMEOUT`. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,39}$/;

/** `value` when it is a string `pattern` matches, else undefined. */
function matching(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

/**
 * A rejection's kind, for a message that names no status: the error's name, and its code or its cause's code where one
 * is set (`TypeError (ECONNRESET)`). The message itself is left out, since it can quote an answer's body: a JSON parse
 * error does. A reason that is not an object is written as `non-error rejection`.
 */
function rejectionKind(reason: unknown): string {
  if (typeof reason !== 'object' || reason === null) return 'non-error rejection';
  try {
    const { name, code, cause } = reason as { name?: unknown; code?: unknown; cause?: unknown };
    const causeCode = typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
    const kind = matching(name, ERROR_NAME) ?? 'Error';
    const errorCode = matching(code, ERROR_CODE) ?? matching(causeCode, ERROR_CODE);
    return errorCode ? `${kind} (${errorCode})` : kind;
  } catch {
    return 'unprintable rejection';
  }
}

/**
 * A rejection's message for a log line. A message that names an HTTP status (`Tavily search failed (401): <body>`) is
 * kept up to the status, so the answer's body is dropped; the query as given is written as `[query]`, and the text is
 * cut at {@link MAX_ERROR_CHARS}. A message that names no status is replaced by the error's kind ({@link rejectionKind}),
 * and a reason that cannot be read by a fixed word.
 */
function describeRejection(reason: unknown, query: string): string {
  let text: string;
  try {
    text = reason instanceof Error ? String(reason.message) : String(reason);
  } catch {
    return 'unprintable rejection';
  }
  const status = /\(\d{3}\)/.exec(text);
  if (!status) return rejectionKind(reason);
  text = text.slice(0, status.index + status[0].length);
  if (query.trim() !== '') text = text.split(query).join('[query]');
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}...` : text;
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

    // ── A provider whose search rejected is left out, with one line naming it and its error, never the query ──
    const answered = settled.filter((outcome) => outcome.status === 'fulfilled').length;
    for (let i = 0; i < available.length; i++) {
      const outcome = settled[i];
      if (outcome.status === 'fulfilled') continue;
      try {
        this.logger.warn('web_search.provider_failed', {
          providerId: available[i].providerId,
          error: describeRejection(outcome.reason, query),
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
