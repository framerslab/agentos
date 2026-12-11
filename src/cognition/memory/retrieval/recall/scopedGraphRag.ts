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
 * - **Lazy batched ingestion with store reconciliation:** `enqueue(trace)`
 *   buffers traces in O(1) at encode time (bounded per scope), and `query()`
 *   reconciles against live traces in {@link MemoryStore.getByScope} so direct
 *   store writes, edits, soft-deletes, re-files, and durable restarts stay
 *   synchronized while flushing in a single batch before recall.
 * - **Eligibility-gated Related Context:** Summary lines are built strictly
 *   after {@link eligibleTracesOf} and only for entities, relationships, and
 *   communities whose source traces are all eligible for the current query.
 * - **Deletion / GDPR hygiene:** `forgetTraces()` and `deleteScope()` purge
 *   deleted traces; if incremental removal fails, the scope index is reset so
 *   stale content is never reused.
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
}

/** Result of one GraphRAG recall pass across the turn's requested scopes. */
export interface GraphRagLegResult extends LegResult<MemoryTrace> {
  leg: 'graph_rag';
  /** Compact, scope-isolated entity/relationship/community summary lines for prompt assembly. */
  contextLines: string[];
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
}

const DEFAULT_TOP_K = 10;
const DEFAULT_WEIGHT = 0.25;
const DEFAULT_MIN_RELEVANCE = 0.25;
const ONE_HOP_DISCOUNT = 0.7;
const MAX_CONTEXT_LINES = 6;
const MAX_LINE_CHARS = 240;
/** Upper bound on live traces indexed per scope so huge persisted scopes stay bounded on first recall. */
const MAX_TRACES_PER_SCOPE = 1000;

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
  private disposed = false;

  readonly topK: number;
  readonly weight: number;
  readonly minRelevance: number;
  readonly includeContext: boolean;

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
  }

  /** Buffers a newly encoded trace in O(1) for the next batched flush of its scope. */
  enqueue(trace: MemoryTrace): void {
    if (this.disposed || !trace.isActive || !trace.content.trim()) return;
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
    const idSet = new Set(traceIds);
    for (const entry of this.scopes.values()) {
      for (const id of idSet) entry.pending.delete(id);
      if (!entry.engine && !entry.initPromise && entry.ingestedContent.size === 0) continue;
      await this.serialize(entry, async () => {
        for (const id of idSet) entry.pending.delete(id);
        const stillIngested = traceIds.filter((id) => entry.ingestedContent.has(id));
        if (stillIngested.length === 0 || !entry.engine) return;
        try {
          await entry.engine.removeDocuments(stillIngested);
          for (const id of stillIngested) entry.ingestedContent.delete(id);
        } catch (error) {
          // If incremental purge fails, drop this scope's engine so deleted data can never persist in stale memory.
          contentSafeConsole.warn(
            `[ScopedGraphRagManager] removeDocuments failed (${safeErrorLabel(error)}); resetting scope index.`,
          );
          await this.resetEntryEngines(entry);
        }
      });
    }
  }

  /** Tears down and drops one scope's isolated GraphRAG engine completely. */
  async deleteScope(scope: MemoryScope, scopeId: string): Promise<void> {
    const key = scopeKeyOf(scope, scopeId);
    const entry = this.scopes.get(key);
    if (!entry) return;
    this.scopes.delete(key);
    entry.pending.clear();
    entry.ingestedContent.clear();
    await this.teardownEntry(entry);
  }

  /**
   * Runs per-scope GraphRAG local search across `q.scopes`, maps direct and
   * 1-hop entity/relationship matches back to live eligible traces in `store`,
   * and returns ranked traces plus optional eligibility-gated summary lines.
   */
  async query(store: MemoryStore, q: LegQuery): Promise<GraphRagLegResult> {
    const started = performance.now();
    if (this.disposed) {
      return { leg: 'graph_rag', ran: false, reason: 'disabled', traces: [], ineligible: 0, ms: 0, contextLines: [] };
    }
    if (!q.scopes || q.scopes.length === 0) {
      return { leg: 'graph_rag', ran: false, reason: 'no_scopes', traces: [], ineligible: 0, ms: 0, contextLines: [] };
    }

    const traceScores = new Map<string, number>();
    const rawSearches: Array<{ engine: GraphRAGEngine; search: LocalSearchResult }> = [];
    let anyScopeRan = false;
    let hadError = false;

    for (const target of q.scopes) {
      try {
        const entry = this.getOrCreateScope(target.scope, target.scopeId);
        // Reconcile against the store's live traces (newest first, capped at MAX_TRACES_PER_SCOPE) so direct store
        // writes, edits, soft-deletes, re-files, and durable restarts never drift out of sync.
        const liveTraces = (await store.getByScope(target.scope, target.scopeId))
          .filter((t) => t.isActive && !store.isDeleted(t.id) && t.content.trim().length > 0)
          .slice(0, MAX_TRACES_PER_SCOPE);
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

        const engine = await this.syncScope(entry, staleIds);
        if (entry.ingestedContent.size === 0) {
          anyScopeRan = true;
          continue;
        }

        const search = await engine.localSearch(q.query, {
          topK: this.topK,
          minRelevance: this.minRelevance,
        });
        anyScopeRan = true;
        rawSearches.push({ engine, search });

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
      };
    }

    // Filter ALL ranked candidates through eligibility BEFORE cutting to q.limit so rejected/deleted traces never
    // crowd out lower-ranked eligible memories.
    const rankedIds = [...traceScores.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([id]) => id);

    const eligible = await eligibleTracesOf(store, rankedIds, q);
    const ms = Math.round(performance.now() - started);
    if (eligible === 'query_error') {
      return { leg: 'graph_rag', ran: false, reason: 'query_error', traces: [], ineligible: 0, ms, contextLines: [] };
    }

    const eligibleIds = new Set(eligible.traces.map((t) => t.id));
    const traces = eligible.traces.slice(0, q.limit);

    // Build Related Context lines strictly AFTER eligibility filtering, and only for items whose source traces are
    // all eligible for this turn (preventing filtered/deleted trace text from leaking into prompt summaries).
    const contextLines: string[] = [];
    if (this.includeContext && eligibleIds.size > 0) {
      const seenContext = new Set<string>();
      const allEligible = (docIds: readonly string[]): boolean =>
        docIds.length > 0 && docIds.every((id) => eligibleIds.has(id));
      const addContext = (line: string): void => {
        if (contextLines.length >= MAX_CONTEXT_LINES) return;
        const trimmed = truncateLine(line);
        if (!trimmed || seenContext.has(trimmed)) return;
        seenContext.add(trimmed);
        contextLines.push(trimmed);
      };

      for (const { engine, search } of rawSearches) {
        const commList = await engine.getCommunities();
        const commById = new Map(commList.map((c) => [c.id, c]));
        for (const comm of search.communityContext.slice(0, 2)) {
          if (!comm.summary) continue;
          const full = commById.get(comm.communityId);
          if (!full || full.entityIds.length === 0) continue;
          const commDocIds = full.entityIds.flatMap((eId) => engine.getEntityById(eId)?.sourceDocumentIds ?? []);
          if (allEligible(commDocIds)) {
            addContext(`[graphrag community: ${comm.title}] ${comm.summary}`);
          }
        }
        for (const rel of search.relationships.slice(0, 3)) {
          if (!allEligible(rel.sourceDocumentIds)) continue;
          const src = engine.getEntityById(rel.sourceEntityId);
          const tgt = engine.getEntityById(rel.targetEntityId);
          if (src && tgt && allEligible(src.sourceDocumentIds) && allEligible(tgt.sourceDocumentIds)) {
            const desc = rel.description ? `: ${rel.description}` : '';
            addContext(`[graphrag relation] ${src.name} --(${rel.type})--> ${tgt.name}${desc}`);
          }
        }
        for (const entity of search.entities.slice(0, 3)) {
          if (!Number.isFinite(entity.relevanceScore) || entity.relevanceScore <= 0) continue;
          if (entity.description && allEligible(entity.sourceDocumentIds)) {
            addContext(`[graphrag entity: ${entity.name}] ${entity.description}`);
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
      contextLines,
    };
  }

  /** Shuts down every per-scope GraphRAG engine and releases resources. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const entries = [...this.scopes.values()];
    this.scopes.clear();
    await Promise.all(
      entries.map(async (entry) => {
        entry.pending.clear();
        entry.ingestedContent.clear();
        await this.teardownEntry(entry);
      }),
    );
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
    try {
      await entry.flushChain;
    } catch {
      // Ignore prior flush failure during teardown.
    }
    try {
      await entry.initPromise;
    } catch {
      // Ignore init failure during teardown.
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
      };
      this.scopes.set(key, entry);
    }
    return entry;
  }

  private serialize<T>(entry: ScopeEntry, task: () => Promise<T>): Promise<T> {
    const next = entry.flushChain.then(task, task);
    entry.flushChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureEngine(entry: ScopeEntry): Promise<GraphRAGEngine> {
    if (entry.engine) return entry.engine;
    if (entry.initPromise) return entry.initPromise;

    entry.initPromise = (async () => {
      let dim = 1536;
      try {
        const reported = await this.embeddingManager.getEmbeddingDimension();
        if (typeof reported === 'number' && Number.isFinite(reported) && reported > 0) {
          dim = reported;
        }
      } catch {
        // GraphRAGEngine will probe or use default 1536.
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
      await engine.initialize({
        engineId: `cogmem-graphrag-${entry.key}`,
        embeddingDimension: dim,
        generateEntityEmbeddings: true,
        minCommunitySize: 2,
      });

      if (this.disposed || this.scopes.get(entry.key) !== entry) {
        await engine.shutdown().catch(() => undefined);
        await vectorStore.shutdown().catch(() => undefined);
        throw new Error('ScopedGraphRagManager scope disposed during initialization');
      }

      entry.vectorStore = vectorStore;
      entry.engine = engine;
      return engine;
    })();

    try {
      return await entry.initPromise;
    } catch (error) {
      entry.initPromise = null;
      throw error;
    }
  }

  private async syncScope(entry: ScopeEntry, staleIds: readonly string[]): Promise<GraphRAGEngine> {
    return this.serialize(entry, async () => {
      let engine = await this.ensureEngine(entry);

      const toRemove = staleIds.filter((id) => entry.ingestedContent.has(id));
      if (toRemove.length > 0) {
        try {
          await engine.removeDocuments(toRemove);
          for (const id of toRemove) entry.ingestedContent.delete(id);
        } catch (error) {
          contentSafeConsole.warn(
            `[ScopedGraphRagManager] stale cleanup failed (${safeErrorLabel(error)}); rebuilding scope index.`,
          );
          await this.resetEntryEngines(entry);
          engine = await this.ensureEngine(entry);
        }
      }

      if (entry.pending.size === 0) return engine;
      const batch = [...entry.pending.values()];
      entry.pending.clear();
      try {
        await engine.ingestDocuments(batch);
        for (const doc of batch) entry.ingestedContent.set(doc.id, doc.content);
      } catch (error) {
        for (const doc of batch) {
          if (!entry.pending.has(doc.id) && entry.ingestedContent.get(doc.id) !== doc.content) {
            entry.pending.set(doc.id, doc);
          }
        }
        throw error;
      }
      return engine;
    });
  }
}
