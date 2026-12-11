/**
 * @fileoverview Per-scope GraphRAG manager for CognitiveMemoryManager recall.
 *
 * Stacks Layer 2 structured entity-relationship + Louvain community retrieval
 * ({@link GraphRAGEngine}) cleanly alongside Layer 1 {@link IMemoryGraph} /
 * `enableGraphActivation` spreading activation and hybrid dense+lexical recall.
 *
 * Design invariants:
 * - **Strict per-scope isolation:** Each `(scope, scopeId)` owns its own
 *   {@link GraphRAGEngine} and in-memory entity/community vector store, so
 *   entities, relationships, and community summaries never cross user or
 *   conversation boundaries.
 * - **Lazy batched ingestion with bounded durable reconciliation:** `enqueue(trace)`
 *   buffers traces in O(1) at encode time (bounded per scope), and `query()`
 *   reconciles against a bounded durable read of the requested scope (newest
 *   first) so direct store writes, edits, soft-deletes, re-files, and durable
 *   restarts stay synchronized while flushing in a single batch before recall.
 * - **Bounded latency without cleanup deadlock:** Every scope sync and search
 *   honors `queryTimeoutMs` with an unref'd timer; a timed-out scope flush is
 *   detached from the active scope map so deletion and shutdown never block on
 *   an unsettled `llmInvoker`.
 * - **Eligibility & version-gated Related Context:** Summary items carry every
 *   contributing source trace ID and indexed content snapshot, verified after
 *   {@link eligibleTracesOf} and again after reranking so deleted or edited
 *   traces never leak stale descriptions into prompts.
 * - **Deletion / GDPR hygiene:** `beginDeleting()` / `endDeleting()` fence
 *   traces in flight so concurrent recalls cannot re-ingest them while
 *   tombstoning runs; `forgetTraces()` and `deleteScope()` verify complete
 *   removal and reset the scope index if removal is incomplete or fails.
 * - **Non-fatal degradation:** Any GraphRAG error logs its error name/code via
 *   `contentSafeConsole` (never memory or query text) and degrades cleanly.
 *
 * @module agentos/cognition/memory/retrieval/recall/scopedGraphRag
 */
import type { IEmbeddingManager } from '../../../../core/embeddings/IEmbeddingManager.js';
import type { InMemoryVectorStoreConfig } from '../../../../core/config/VectorStoreConfiguration.js';
import { contentSafeConsole } from '../../../../core/logging/contentSafeConsole.js';
import { InMemoryVectorStore } from '../../../rag/vector_stores/InMemoryVectorStore.js';
import type { MemoryScope, MemoryTrace } from '../../core/types.js';
import { GraphRAGEngine } from '../graph/graphrag/GraphRAGEngine.js';
import type { LocalSearchResult } from '../graph/graphrag/IGraphRAG.js';
import type { MemoryStore } from '../store/MemoryStore.js';
import { eligibleTracesOf } from './legs/exactWords.js';
import type { LegQuery, LegResult } from './legs/leg.js';

/**
 * Configuration for Layer 2 GraphRAG retrieval inside cognitive memory
 * (`CognitiveMemoryConfig.graphRag` and `MemoryConfig.graphRag`).
 *
 * Stacks cleanly on top of Layer 1 (`IMemoryGraph` + `enableGraphActivation`)
 * and `recall.retrieval: 'hybrid'`.
 */
export interface MemoryGraphRagConfig {
  /** Whether per-scope GraphRAG entity/community retrieval is active. */
  enabled: boolean;
  /**
   * Optional LLM invoker for entity/relationship extraction and community
   * summaries. When omitted, {@link GraphRAGEngine} runs zero-LLM-cost
   * pattern extraction + entity embeddings + community clustering.
   */
  llmInvoker?: (prompt: string, options?: { maxTokens?: number; temperature?: number }) => Promise<string>;
  /** Maximum matched entities requested per scope in `localSearch` (default: 10). */
  topK?: number;
  /** RRF weight of the `graph_rag` recall leg under `retrieval: 'hybrid'` (default: 0.25). */
  weight?: number;
  /** Minimum entity similarity score in `localSearch` (default: 0.25). */
  minRelevance?: number;
  /**
   * Whether matched entity/relationship/community summary lines are appended
   * into `Related Context` during prompt assembly (default: true).
   */
  includeContext?: boolean;
  /**
   * Maximum wall-clock budget (ms) for one GraphRAG recall pass (flush + local
   * search). When exceeded, the recall leg degrades as absent and any timed-out
   * scope queue is detached so deletion and shutdown never hang (default: 15000).
   */
  queryTimeoutMs?: number;
}

/** A GraphRAG context summary line paired with the exact source trace versions used to derive it. */
export interface GraphRagContextItem {
  /** Compact rendered summary line for prompt assembly. */
  text: string;
  /** Deduplicated source trace IDs whose indexed text contributed to this summary line. */
  sourceTraceIds: string[];
  /** Exact indexed content snapshot for each ID in `sourceTraceIds`. */
  sourceContents: Record<string, string>;
}

/** Result of one GraphRAG recall pass across the turn's requested scopes. */
export interface GraphRagLegResult extends LegResult<MemoryTrace> {
  leg: 'graph_rag';
  /** Compact, scope-isolated entity/relationship/community summary lines for prompt assembly. */
  contextLines: string[];
  /** Structured summary items retaining source trace IDs and indexed text snapshots for post-rerank checks. */
  contextItems: GraphRagContextItem[];
}

interface ScopeEntry {
  key: string;
  scope: MemoryScope;
  scopeId: string;
  engine: GraphRAGEngine | null;
  vectorStore: InMemoryVectorStore | null;
  pending: Map<string, { id: string; content: string }>;
  /** Map of ingested trace id -> exact content snapshot last synced into this scope's engine. */
  ingestedContent: Map<string, string>;
  flushChain: Promise<void>;
  initPromise: Promise<GraphRAGEngine> | null;
  /** True once detached by timeout, scope deletion, or disposal so late-settling tasks never mutate live state. */
  detached: boolean;
  /** Number of serialized tasks currently executing or queued on `flushChain`. */
  inFlightOps: number;
}

const DEFAULT_TOP_K = 10;
const DEFAULT_WEIGHT = 0.25;
const DEFAULT_MIN_RELEVANCE = 0.25;
const DEFAULT_QUERY_TIMEOUT_MS = 15_000;
const MAX_TEARDOWN_GRACE_MS = 250;
const ONE_HOP_DISCOUNT = 0.7;
const MAX_CONTEXT_LINES = 6;
const MAX_LINE_CHARS = 240;
/** Upper bound on live traces indexed per scope so huge persisted scopes stay bounded on first recall. */
const MAX_TRACES_PER_SCOPE = 1000;

class GraphRagTimeoutError extends Error {
  readonly code = 'TIMEOUT';
  constructor(label: string, timeoutMs: number) {
    super(`[ScopedGraphRagManager] ${label} timed out after ${Math.round(timeoutMs)}ms`);
    this.name = 'GraphRagTimeoutError';
  }
}

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  // Prevent unhandled rejections if the underlying promise rejects after the deadline fires.
  promise.catch(() => undefined);
  const boundedMs = Math.max(1, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GraphRagTimeoutError(label, boundedMs)), boundedMs);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function scopeKeyOf(scope: MemoryScope, scopeId: string): string {
  return `${scope}:${scopeId}`;
}

function truncateLine(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_LINE_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_LINE_CHARS - 1)}…`;
}

function safeErrorLabel(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && code ? `${error.name}:${code}` : error.name || 'Error';
  }
  return typeof error;
}

/**
 * Manages per-scope {@link GraphRAGEngine} instances for one
 * {@link CognitiveMemoryManager}.
 */
export class ScopedGraphRagManager {
  private readonly scopes = new Map<string, ScopeEntry>();
  /** Ref-counted deletion fences preventing concurrent recalls from re-ingesting traces mid-deletion. */
  private readonly deletingTraceCounts = new Map<string, number>();
  private disposed = false;

  readonly topK: number;
  readonly weight: number;
  readonly minRelevance: number;
  readonly includeContext: boolean;
  readonly queryTimeoutMs: number;

  constructor(
    private readonly config: MemoryGraphRagConfig,
    private readonly embeddingManager: IEmbeddingManager,
  ) {
    this.topK = typeof config.topK === 'number' && Number.isInteger(config.topK) && config.topK >= 1 ? config.topK : DEFAULT_TOP_K;
    this.weight = typeof config.weight === 'number' && Number.isFinite(config.weight) && config.weight >= 0 ? config.weight : DEFAULT_WEIGHT;
    this.minRelevance =
      typeof config.minRelevance === 'number' && Number.isFinite(config.minRelevance) && config.minRelevance >= 0 && config.minRelevance <= 1
        ? config.minRelevance
        : DEFAULT_MIN_RELEVANCE;
    this.includeContext = config.includeContext !== false;
    this.queryTimeoutMs =
      typeof config.queryTimeoutMs === 'number' && Number.isFinite(config.queryTimeoutMs) && config.queryTimeoutMs > 0
        ? config.queryTimeoutMs
        : DEFAULT_QUERY_TIMEOUT_MS;
  }

  /**
   * Fences `traceIds` against buffering or re-ingestion while hard deletion is
   * in flight. Pair every call with {@link endDeleting} in a `finally` block.
   */
  beginDeleting(traceIds: readonly string[]): void {
    for (const id of new Set(traceIds)) {
      this.deletingTraceCounts.set(id, (this.deletingTraceCounts.get(id) ?? 0) + 1);
      for (const entry of this.scopes.values()) {
        entry.pending.delete(id);
      }
    }
  }

  /** Releases deletion fences acquired by {@link beginDeleting}. */
  endDeleting(traceIds: readonly string[]): void {
    for (const id of new Set(traceIds)) {
      const prev = this.deletingTraceCounts.get(id) ?? 0;
      if (prev <= 1) {
        this.deletingTraceCounts.delete(id);
      } else {
        this.deletingTraceCounts.set(id, prev - 1);
      }
    }
  }

  /** Whether `traceId` currently has a hard deletion in flight. */
  isDeleting(traceId: string): boolean {
    return (this.deletingTraceCounts.get(traceId) ?? 0) > 0;
  }

  /** Buffers a newly encoded trace in O(1) for the next batched flush of its scope. */
  enqueue(trace: MemoryTrace): void {
    if (this.disposed || !trace.isActive || this.isDeleting(trace.id) || !trace.content.trim()) return;
    const entry = this.getOrCreateScope(trace.scope, trace.scopeId);
    if (entry.pending.has(trace.id)) entry.pending.delete(trace.id);
    entry.pending.set(trace.id, { id: trace.id, content: trace.content });
    // Keep never-queried scopes bounded by evicting oldest buffered traces first.
    while (entry.pending.size > MAX_TRACES_PER_SCOPE) {
      const oldestKey = entry.pending.keys().next().value;
      if (oldestKey === undefined) break;
      entry.pending.delete(oldestKey);
    }
  }

  /** Removes forgotten/deleted traces from pending buffers and every affected GraphRAG index. */
  async forgetTraces(traceIds: readonly string[]): Promise<void> {
    if (traceIds.length === 0) return;
    const uniqueIds = [...new Set(traceIds)];
    const idSet = new Set(uniqueIds);
    for (const entry of [...this.scopes.values()]) {
      for (const id of idSet) entry.pending.delete(id);
      if (!entry.engine && !entry.initPromise && entry.ingestedContent.size === 0) continue;
      try {
        await withDeadline(
          this.serialize(entry, async () => {
            if (entry.detached || this.disposed || this.scopes.get(entry.key) !== entry) return;
            for (const id of idSet) entry.pending.delete(id);
            const stillIngested = uniqueIds.filter((id) => entry.ingestedContent.has(id));
            if (stillIngested.length === 0 || !entry.engine) return;
            try {
              const removed = await entry.engine.removeDocuments(stillIngested);
              if (removed.documentsRemoved !== stillIngested.length) {
                contentSafeConsole.warn(
                  `[ScopedGraphRagManager] removeDocuments incomplete (${removed.documentsRemoved}/${stillIngested.length}); resetting scope index.`,
                );
                await this.resetEntryEngines(entry);
                return;
              }
              for (const id of stillIngested) entry.ingestedContent.delete(id);
            } catch (error) {
              // If incremental purge fails, drop this scope's engine so deleted data can never persist in stale memory.
              contentSafeConsole.warn(
                `[ScopedGraphRagManager] removeDocuments failed (${safeErrorLabel(error)}); resetting scope index.`,
              );
              await this.resetEntryEngines(entry);
            }
          }),
          this.queryTimeoutMs,
          'forgetTraces',
        );
      } catch (error) {
        contentSafeConsole.warn(
          `[ScopedGraphRagManager] forgetTraces timed out or failed (${safeErrorLabel(error)}); detaching scope index.`,
        );
        this.detachEntry(entry);
      }
    }
  }

  /** Tears down and drops one scope's isolated GraphRAG engine completely. */
  async deleteScope(scope: MemoryScope, scopeId: string): Promise<void> {
    const key = scopeKeyOf(scope, scopeId);
    const entry = this.scopes.get(key);
    if (!entry) return;
    this.scopes.delete(key);
    entry.detached = true;
    entry.pending.clear();
    entry.ingestedContent.clear();
    await this.teardownEntry(entry);
  }

  /**
   * Runs per-scope GraphRAG local search across `q.scopes`, maps direct and
   * 1-hop entity/relationship matches back to live eligible traces in `store`,
   * and returns ranked traces plus optional eligibility- and version-gated
   * summary items.
   */
  async query(store: MemoryStore, q: LegQuery): Promise<GraphRagLegResult> {
    const started = performance.now();
    const deadlineAt = started + this.queryTimeoutMs;
    const remainingMs = (): number => deadlineAt - performance.now();

    if (this.disposed) {
      return { leg: 'graph_rag', ran: false, reason: 'disabled', traces: [], ineligible: 0, ms: 0, contextLines: [], contextItems: [] };
    }
    if (!q.scopes || q.scopes.length === 0) {
      return { leg: 'graph_rag', ran: false, reason: 'no_scopes', traces: [], ineligible: 0, ms: 0, contextLines: [], contextItems: [] };
    }

    const traceScores = new Map<string, number>();
    const rawSearches: Array<{ entry: ScopeEntry; engine: GraphRAGEngine; search: LocalSearchResult }> = [];
    let anyScopeRan = false;
    let hadError = false;

    for (const target of q.scopes) {
      if (remainingMs() <= 0) {
        hadError = true;
        contentSafeConsole.warn('[ScopedGraphRagManager] scope query failed (GraphRagTimeoutError:TIMEOUT).');
        break;
      }
      try {
        const entry = this.getOrCreateScope(target.scope, target.scopeId);
        // Bounded durable read of the requested scope (newest first, capped at MAX_TRACES_PER_SCOPE) so live Brain
        // traces are always included even when other scopes have newer rows or when another writer edited text.
        const liveTraces = await withDeadline(
          this.readLiveScopeTraces(store, target.scope, target.scopeId),
          remainingMs(),
          'scope read',
        );
        if (entry.detached || this.disposed || this.scopes.get(entry.key) !== entry) {
          continue;
        }
        const liveById = new Map(liveTraces.map((t) => [t.id, t]));

        const staleIds: string[] = [];
        for (const id of entry.ingestedContent.keys()) {
          if (!liveById.has(id)) staleIds.push(id);
        }
        for (const id of [...entry.pending.keys()]) {
          if (!liveById.has(id)) entry.pending.delete(id);
        }
        for (const trace of liveTraces) {
          if (entry.ingestedContent.get(trace.id) !== trace.content) {
            entry.pending.set(trace.id, { id: trace.id, content: trace.content });
          }
        }

        if (liveTraces.length === 0 && staleIds.length === 0 && entry.ingestedContent.size === 0) {
          anyScopeRan = true;
          continue;
        }

        const engine = await this.syncScope(entry, staleIds, liveTraces, remainingMs);
        if (entry.detached || this.disposed || this.scopes.get(entry.key) !== entry) {
          continue;
        }
        if (entry.ingestedContent.size === 0) {
          anyScopeRan = true;
          continue;
        }

        const searchLeft = remainingMs();
        if (searchLeft <= 0) {
          throw new GraphRagTimeoutError('localSearch', this.queryTimeoutMs);
        }
        const search = await withDeadline(
          engine.localSearch(q.query, {
            topK: this.topK,
            minRelevance: this.minRelevance,
          }),
          searchLeft,
          'localSearch',
        );
        anyScopeRan = true;
        rawSearches.push({ entry, engine, search });

        const seedRelevanceByEntity = new Map<string, number>();
        for (const entity of search.entities) {
          if (!Number.isFinite(entity.relevanceScore) || entity.relevanceScore <= 0) continue;
          const score = entity.relevanceScore;
          seedRelevanceByEntity.set(entity.id, score);
          for (const docId of entity.sourceDocumentIds) {
            const prev = traceScores.get(docId) ?? 0;
            if (score > prev) traceScores.set(docId, score);
          }
        }

        // 1-hop graph expansion: propagate relevance across connected relationships & neighbor entities.
        for (const rel of search.relationships) {
          const srcScore = seedRelevanceByEntity.get(rel.sourceEntityId) ?? 0;
          const tgtScore = seedRelevanceByEntity.get(rel.targetEntityId) ?? 0;
          const base = Math.max(srcScore, tgtScore);
          if (base <= 0) continue;
          const hopScore = base * ONE_HOP_DISCOUNT;

          for (const docId of rel.sourceDocumentIds) {
            const prev = traceScores.get(docId) ?? 0;
            if (hopScore > prev) traceScores.set(docId, hopScore);
          }

          const neighborId =
            srcScore > 0 && tgtScore === 0
              ? rel.targetEntityId
              : tgtScore > 0 && srcScore === 0
                ? rel.sourceEntityId
                : undefined;
          if (neighborId) {
            const neighbor = engine.getEntityById(neighborId);
            if (neighbor) {
              for (const docId of neighbor.sourceDocumentIds) {
                const prev = traceScores.get(docId) ?? 0;
                if (hopScore > prev) traceScores.set(docId, hopScore);
              }
            }
          }
        }
      } catch (error) {
        hadError = true;
        contentSafeConsole.warn(`[ScopedGraphRagManager] scope query failed (${safeErrorLabel(error)}).`);
      }
    }

    if (!anyScopeRan && hadError) {
      return {
        leg: 'graph_rag',
        ran: false,
        reason: 'query_error',
        traces: [],
        ineligible: 0,
        ms: Math.round(performance.now() - started),
        contextLines: [],
        contextItems: [],
      };
    }

    // Filter ALL ranked candidates through eligibility BEFORE cutting to q.limit so rejected/deleted traces never
    // crowd out lower-ranked eligible memories.
    const rankedIds = [...traceScores.entries()]
      .filter(([id]) => !this.isDeleting(id))
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([id]) => id);

    let eligible: Awaited<ReturnType<typeof eligibleTracesOf>>;
    try {
      const eligibilityLeft = remainingMs();
      if (eligibilityLeft <= 0 && rankedIds.length > 0) {
        throw new GraphRagTimeoutError('eligibility', this.queryTimeoutMs);
      }
      eligible = await withDeadline(eligibleTracesOf(store, rankedIds, q), Math.max(1, eligibilityLeft), 'eligibility');
    } catch (error) {
      contentSafeConsole.warn(`[ScopedGraphRagManager] eligibility check failed (${safeErrorLabel(error)}).`);
      return {
        leg: 'graph_rag',
        ran: false,
        reason: 'query_error',
        traces: [],
        ineligible: 0,
        ms: Math.round(performance.now() - started),
        contextLines: [],
        contextItems: [],
      };
    }

    const ms = Math.round(performance.now() - started);
    if (eligible === 'query_error') {
      return { leg: 'graph_rag', ran: false, reason: 'query_error', traces: [], ineligible: 0, ms, contextLines: [], contextItems: [] };
    }

    const eligibleTraces = eligible.traces.filter((t) => !this.isDeleting(t.id));
    const eligibleById = new Map(eligibleTraces.map((t) => [t.id, t]));
    const traces = eligibleTraces.slice(0, q.limit);

    // Build Related Context items strictly AFTER eligibility filtering, requiring every source trace ID to be
    // eligible, not mid-deletion, AND holding the exact same content version that was indexed into this scope.
    const contextItems: GraphRagContextItem[] = [];
    if (this.includeContext && eligibleById.size > 0) {
      const seenContext = new Set<string>();
      const allEligibleAndFresh = (
        entry: ScopeEntry,
        docIds: readonly string[],
      ): { sourceTraceIds: string[]; sourceContents: Record<string, string> } | null => {
        if (entry.detached || docIds.length === 0) return null;
        const uniqueDocIds = [...new Set(docIds)];
        const sourceContents: Record<string, string> = {};
        for (const id of uniqueDocIds) {
          if (this.isDeleting(id)) return null;
          const eligibleTrace = eligibleById.get(id);
          if (!eligibleTrace) return null;
          const indexedContent = entry.ingestedContent.get(id);
          if (indexedContent === undefined) return null;
          if (eligibleTrace.content !== indexedContent) {
            // Queue the updated text so the next recall refreshes the scope index.
            if (!entry.detached && !this.disposed && this.scopes.get(entry.key) === entry) {
              entry.pending.set(id, { id, content: eligibleTrace.content });
            }
            return null;
          }
          sourceContents[id] = indexedContent;
        }
        return { sourceTraceIds: uniqueDocIds, sourceContents };
      };
      const addContext = (
        line: string,
        verified: { sourceTraceIds: string[]; sourceContents: Record<string, string> },
      ): void => {
        if (contextItems.length >= MAX_CONTEXT_LINES) return;
        const trimmed = truncateLine(line);
        if (!trimmed || seenContext.has(trimmed)) return;
        seenContext.add(trimmed);
        contextItems.push({
          text: trimmed,
          sourceTraceIds: verified.sourceTraceIds,
          sourceContents: verified.sourceContents,
        });
      };

      for (const { entry, engine, search } of rawSearches) {
        if (entry.detached || this.disposed || entry.engine !== engine) continue;
        const commList = await engine.getCommunities();
        const commById = new Map(commList.map((c) => [c.id, c]));
        for (const comm of search.communityContext.slice(0, 2)) {
          if (!comm.summary) continue;
          const full = commById.get(comm.communityId);
          if (!full || full.entityIds.length === 0) continue;
          const commDocIds = full.entityIds.flatMap((eId) => engine.getEntityById(eId)?.sourceDocumentIds ?? []);
          const verified = allEligibleAndFresh(entry, commDocIds);
          if (verified) {
            addContext(`[graphrag community: ${comm.title}] ${comm.summary}`, verified);
          }
        }
        for (const rel of search.relationships.slice(0, 3)) {
          if (rel.sourceDocumentIds.length === 0) continue;
          const src = engine.getEntityById(rel.sourceEntityId);
          const tgt = engine.getEntityById(rel.targetEntityId);
          if (!src || !tgt || src.sourceDocumentIds.length === 0 || tgt.sourceDocumentIds.length === 0) continue;
          const verified = allEligibleAndFresh(entry, [
            ...rel.sourceDocumentIds,
            ...src.sourceDocumentIds,
            ...tgt.sourceDocumentIds,
          ]);
          if (verified) {
            const desc = rel.description ? `: ${rel.description}` : '';
            addContext(`[graphrag relation] ${src.name} --(${rel.type})--> ${tgt.name}${desc}`, verified);
          }
        }
        for (const entity of search.entities.slice(0, 3)) {
          if (!Number.isFinite(entity.relevanceScore) || entity.relevanceScore <= 0) continue;
          if (!entity.description) continue;
          const verified = allEligibleAndFresh(entry, entity.sourceDocumentIds);
          if (verified) {
            addContext(`[graphrag entity: ${entity.name}] ${entity.description}`, verified);
          }
        }
      }
    }

    return {
      leg: 'graph_rag',
      ran: true,
      traces,
      ineligible: eligible.ineligible,
      ms,
      contextLines: contextItems.map((item) => item.text),
      contextItems,
    };
  }

  /** Shuts down every per-scope GraphRAG engine and releases resources. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const entries = [...this.scopes.values()];
    this.scopes.clear();
    await Promise.all(
      entries.map(async (entry) => {
        entry.detached = true;
        entry.pending.clear();
        entry.ingestedContent.clear();
        await this.teardownEntry(entry);
      }),
    );
  }

  /**
   * Reads up to {@link MAX_TRACES_PER_SCOPE} newest live traces for `(scope, scopeId)`.
   * When a durable Brain is attached, queries the requested scope directly from the Brain
   * (independent of newer rows in other scopes and whether some traces are already cached)
   * and loads current row text via {@link MemoryStore.loadTracesForRecall}.
   */
  private async readLiveScopeTraces(
    store: MemoryStore,
    scope: MemoryScope,
    scopeId: string,
  ): Promise<MemoryTrace[]> {
    const brain = store.getBrain();
    let candidates: MemoryTrace[];
    if (brain) {
      const filed = typeof store.rowsCondition === 'function' ? store.rowsCondition('metadata') : undefined;
      const orderSql =
        brain.features.dialect.name === 'postgres'
          ? 'ORDER BY created_at DESC, id COLLATE "C" ASC'
          : 'ORDER BY created_at DESC, id ASC';
      const rows = await brain.all<{ id: string }>(
        `SELECT id
           FROM ${brain.tables.memory_traces}
          WHERE brain_id = ? AND scope = ? AND scope_id = ? AND deleted = 0${filed ? ` AND ${filed.sql}` : ''}
          ${orderSql}
          LIMIT ?`,
        [brain.brainId, scope, scopeId, ...(filed?.params ?? []), MAX_TRACES_PER_SCOPE],
      );
      const idSet = new Set(rows.map((r) => r.id));
      for (const cached of store.listTraces({ activeOnly: true, scope, scopeId })) {
        if (!store.isDeleted(cached.id)) idSet.add(cached.id);
      }
      if (idSet.size === 0) return [];
      const loaded = await store.loadTracesForRecall([...idSet]);
      if (loaded.unread > 0) {
        throw new Error(`Durable scope trace load incomplete (${loaded.unread} unread)`);
      }
      candidates = [...loaded.traces.values()];
    } else {
      candidates = await store.getByScope(scope, scopeId);
    }

    const liveTraces = candidates.filter(
      (t) =>
        t.isActive &&
        !store.isDeleted(t.id) &&
        !this.isDeleting(t.id) &&
        t.scope === scope &&
        t.scopeId === scopeId &&
        t.content.trim().length > 0,
    );
    liveTraces.sort(
      (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return liveTraces.slice(0, MAX_TRACES_PER_SCOPE);
  }

  /**
   * Synchronously detaches a timed-out or failed scope entry from the active scope map
   * so subsequent deletions, shutdowns, or recalls never block behind a hung queue.
   */
  private detachEntry(entry: ScopeEntry): void {
    entry.detached = true;
    if (this.scopes.get(entry.key) === entry) {
      this.scopes.delete(entry.key);
    }
    entry.pending.clear();
    entry.ingestedContent.clear();
    const engine = entry.engine;
    const vectorStore = entry.vectorStore;
    entry.engine = null;
    entry.vectorStore = null;
    entry.initPromise = null;
    void engine?.shutdown().catch(() => undefined);
    void vectorStore?.shutdown().catch(() => undefined);
  }

  private async resetEntryEngines(entry: ScopeEntry): Promise<void> {
    const engine = entry.engine;
    const vectorStore = entry.vectorStore;
    entry.engine = null;
    entry.vectorStore = null;
    entry.initPromise = null;
    entry.ingestedContent.clear();
    try {
      await engine?.shutdown();
    } catch {
      // Best-effort reset.
    }
    try {
      await vectorStore?.shutdown();
    } catch {
      // Best-effort reset.
    }
  }

  private async teardownEntry(entry: ScopeEntry): Promise<void> {
    const hasInFlight = entry.inFlightOps > 0 || entry.initPromise !== null;
    entry.detached = true;
    if (hasInFlight) {
      try {
        const settleAll = entry.flushChain.then(
          () => entry.initPromise?.then(() => undefined, () => undefined),
          () => entry.initPromise?.then(() => undefined, () => undefined),
        );
        await withDeadline(settleAll, Math.min(this.queryTimeoutMs, MAX_TEARDOWN_GRACE_MS), 'teardown');
      } catch {
        // In-flight op did not settle within teardown grace; detach without stalling deletion or shutdown.
      }
    }
    await this.resetEntryEngines(entry);
  }

  private getOrCreateScope(scope: MemoryScope, scopeId: string): ScopeEntry {
    const key = scopeKeyOf(scope, scopeId);
    let entry = this.scopes.get(key);
    if (!entry) {
      entry = {
        key,
        scope,
        scopeId,
        engine: null,
        vectorStore: null,
        pending: new Map(),
        ingestedContent: new Map(),
        flushChain: Promise.resolve(),
        initPromise: null,
        detached: false,
        inFlightOps: 0,
      };
      this.scopes.set(key, entry);
    }
    return entry;
  }

  private serialize<T>(entry: ScopeEntry, task: () => Promise<T>): Promise<T> {
    entry.inFlightOps += 1;
    const run = async (): Promise<T> => {
      try {
        return await task();
      } finally {
        entry.inFlightOps = Math.max(0, entry.inFlightOps - 1);
      }
    };
    const next = entry.flushChain.then(run, run);
    entry.flushChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Resolves a verified positive integer embedding dimension from the embedder.
   * Never falls back to an unverified hardcoded default (which would pin mismatched
   * vector collections in a cached engine); throws if neither metadata nor live probe succeeds.
   */
  private async probeEmbeddingDimension(): Promise<number> {
    try {
      const reported = await this.embeddingManager.getEmbeddingDimension();
      if (typeof reported === 'number' && Number.isInteger(reported) && reported > 0) {
        return reported;
      }
    } catch {
      // Fall through to live embedding probe.
    }

    const resp = await this.embeddingManager.generateEmbeddings({
      texts: 'dimension probe',
    });
    const vector = resp?.embeddings?.[0];
    if (Array.isArray(vector) && vector.length > 0) {
      return vector.length;
    }
    throw new Error('Embedding manager did not return a valid embedding dimension');
  }

  private async ensureEngine(entry: ScopeEntry): Promise<GraphRAGEngine> {
    if (entry.engine) return entry.engine;
    if (entry.initPromise) return entry.initPromise;

    const init = (async (): Promise<GraphRAGEngine> => {
      const dim = await this.probeEmbeddingDimension();
      if (this.disposed || entry.detached || this.scopes.get(entry.key) !== entry) {
        throw new Error('ScopedGraphRagManager scope disposed during initialization');
      }

      const vectorStore = new InMemoryVectorStore();
      const vsConfig: InMemoryVectorStoreConfig = {
        id: `cogmem-graphrag-${entry.key}`,
        type: 'in_memory',
        similarityMetric: 'cosine',
        defaultEmbeddingDimension: dim,
      };
      await vectorStore.initialize(vsConfig);

      const llmProvider = this.config.llmInvoker
        ? {
            generateText: (prompt: string, options?: { maxTokens?: number; temperature?: number }) =>
              this.config.llmInvoker!(prompt, options),
          }
        : undefined;

      const engine = new GraphRAGEngine({
        vectorStore,
        embeddingManager: this.embeddingManager,
        llmProvider,
      });
      try {
        await engine.initialize({
          engineId: `cogmem-graphrag-${entry.key}`,
          embeddingDimension: dim,
          generateEntityEmbeddings: true,
          minCommunitySize: 2,
        });
      } catch (error) {
        await engine.shutdown().catch(() => undefined);
        await vectorStore.shutdown().catch(() => undefined);
        throw error;
      }

      if (this.disposed || entry.detached || this.scopes.get(entry.key) !== entry) {
        await engine.shutdown().catch(() => undefined);
        await vectorStore.shutdown().catch(() => undefined);
        throw new Error('ScopedGraphRagManager scope disposed during initialization');
      }

      entry.vectorStore = vectorStore;
      entry.engine = engine;
      return engine;
    })();
    entry.initPromise = init;

    try {
      return await init;
    } catch (error) {
      if (entry.initPromise === init) {
        entry.initPromise = null;
      }
      throw error;
    }
  }

  private async syncScope(
    entry: ScopeEntry,
    staleIds: readonly string[],
    liveTraces: readonly MemoryTrace[],
    remainingMs: () => number,
  ): Promise<GraphRAGEngine> {
    const syncLeft = remainingMs();
    if (syncLeft <= 0) {
      throw new GraphRagTimeoutError('syncScope', this.queryTimeoutMs);
    }
    const taskPromise = this.serialize(entry, async () => {
      if (entry.detached || this.disposed || this.scopes.get(entry.key) !== entry) {
        throw new Error('ScopedGraphRagManager scope detached');
      }
      let engine = await this.ensureEngine(entry);

      const rebuildEngine = async (): Promise<void> => {
        await this.resetEntryEngines(entry);
        if (entry.detached || this.disposed || this.scopes.get(entry.key) !== entry) {
          throw new Error('ScopedGraphRagManager scope detached');
        }
        for (const trace of liveTraces) {
          if (!this.isDeleting(trace.id)) {
            entry.pending.set(trace.id, { id: trace.id, content: trace.content });
          }
        }
        engine = await this.ensureEngine(entry);
      };

      const toRemove = [...new Set(staleIds)].filter((id) => entry.ingestedContent.has(id));
      if (toRemove.length > 0) {
        try {
          const removed = await engine.removeDocuments(toRemove);
          if (removed.documentsRemoved !== toRemove.length) {
            contentSafeConsole.warn(
              `[ScopedGraphRagManager] stale cleanup incomplete (${removed.documentsRemoved}/${toRemove.length}); rebuilding scope index.`,
            );
            await rebuildEngine();
          } else {
            for (const id of toRemove) entry.ingestedContent.delete(id);
          }
        } catch (error) {
          contentSafeConsole.warn(
            `[ScopedGraphRagManager] stale cleanup failed (${safeErrorLabel(error)}); rebuilding scope index.`,
          );
          await rebuildEngine();
        }
      }

      if (entry.detached || this.disposed || this.scopes.get(entry.key) !== entry) {
        throw new Error('ScopedGraphRagManager scope detached');
      }

      if (entry.pending.size === 0) return engine;
      const batch = [...entry.pending.values()].filter((doc) => !this.isDeleting(doc.id));
      entry.pending.clear();
      if (batch.length === 0) return engine;

      try {
        await engine.ingestDocuments(batch);
        if (entry.detached || this.disposed || this.scopes.get(entry.key) !== entry) {
          await engine.shutdown().catch(() => undefined);
          return engine;
        }
        const fencedAfterIngest: string[] = [];
        for (const doc of batch) {
          entry.ingestedContent.set(doc.id, doc.content);
          if (this.isDeleting(doc.id)) fencedAfterIngest.push(doc.id);
        }
        // If a deletion fence arrived while ingestDocuments was running, purge those IDs immediately.
        if (fencedAfterIngest.length > 0) {
          try {
            const removed = await engine.removeDocuments(fencedAfterIngest);
            if (removed.documentsRemoved !== fencedAfterIngest.length) {
              await this.resetEntryEngines(entry);
            } else {
              for (const id of fencedAfterIngest) entry.ingestedContent.delete(id);
            }
          } catch {
            await this.resetEntryEngines(entry);
          }
        }
      } catch (error) {
        if (!entry.detached && !this.disposed && this.scopes.get(entry.key) === entry) {
          for (const doc of batch) {
            if (!this.isDeleting(doc.id) && !entry.pending.has(doc.id) && entry.ingestedContent.get(doc.id) !== doc.content) {
              entry.pending.set(doc.id, doc);
            }
          }
        }
        throw error;
      }
      return engine;
    });

    try {
      return await withDeadline(taskPromise, syncLeft, 'syncScope');
    } catch (error) {
      if (error instanceof GraphRagTimeoutError) {
        this.detachEntry(entry);
      }
      throw error;
    }
  }
}
