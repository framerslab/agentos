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
 *   first, including legacy metadata-filed rows) inside the serialized scope
 *   queue so direct store writes, edits, soft-deletes, re-files, and durable
 *   restarts stay synchronized without drifting past the per-scope cap.
 * - **Bounded latency without cleanup deadlock:** Every scope sync and search
 *   honors `queryTimeoutMs` (bounded to Node's 32-bit timer max) with an unref'd
 *   timer; a timed-out scope flush is detached from the active scope map so
 *   deletion and shutdown never block on an unsettled `llmInvoker`.
 * - **Version-, scope-, and eligibility-gated Related Context:** Summary items
 *   are bound to the exact graph version that produced them and carry every
 *   contributing source trace ID, indexed content snapshot, and source scope for
 *   authoritative re-verification after reranking, assembly waits, and budget
 *   rerenders.
 * - **Deletion / GDPR hygiene:** `beginDeleting()` / `endDeleting()` fence
 *   traces in flight so concurrent recalls cannot re-ingest them while
 *   tombstoning runs; `forgetTraces()` skips unrelated scopes, verifies complete
 *   removal on affected scopes, and resets the scope index if removal is
 *   incomplete or fails.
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
import { isQuarantinedFromSemanticPromotion } from '../../core/types.js';
import { GraphRAGEngine } from '../graph/graphrag/GraphRAGEngine.js';
import type { LocalSearchResult } from '../graph/graphrag/IGraphRAG.js';
import type { MemoryStore } from '../store/MemoryStore.js';
import { isEligibleForRecall } from './eligibility.js';
import { eligibleTracesOf } from './legs/exactWords.js';
import type { LegQuery, LegResult } from './legs/leg.js';

/** Maximum timer delay accepted by Node's 32-bit signed `setTimeout` implementation (ms). */
export const MAX_GRAPH_RAG_QUERY_TIMEOUT_MS = 2_147_483_647;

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
   * Maximum wall-clock budget (ms, up to `2_147_483_647`) for one GraphRAG
   * recall pass (flush + local search). When exceeded, the recall leg degrades
   * as absent and any timed-out scope queue is detached so deletion and
   * shutdown never hang (default: 15000).
   */
  queryTimeoutMs?: number;
}

/** A GraphRAG context summary line paired with the exact source trace versions and scopes used to derive it. */
export interface GraphRagContextItem {
  /** Compact rendered summary line for prompt assembly. */
  text: string;
  /** Deduplicated source trace IDs whose indexed text contributed to this summary line. */
  sourceTraceIds: string[];
  /** Exact indexed content snapshot for each ID in `sourceTraceIds`. */
  sourceContents: Record<string, string>;
  /** Source scope (`scope`, `scopeId`) of each ID in `sourceTraceIds` when the summary was generated. */
  sourceScopes: Record<string, { scope: MemoryScope; scopeId: string }>;
}

/** Eligibility filters needed to re-verify {@link GraphRagContextItem}s at final consumption or budget rerender. */
export type GraphRagContextEligibilityQuery = Pick<
  LegQuery,
  | 'scopes'
  | 'types'
  | 'minConfidence'
  | 'after'
  | 'before'
  | 'now'
  | 'usableFor'
  | 'includeSuperseded'
>;

/** Result of one GraphRAG recall pass across the turn's requested scopes. */
export interface GraphRagLegResult extends LegResult<MemoryTrace> {
  leg: 'graph_rag';
  /** Compact, scope-isolated entity/relationship/community summary lines for prompt assembly. */
  contextLines: string[];
  /** Structured summary items retaining source trace IDs, scopes, and indexed text snapshots for downstream checks. */
  contextItems: GraphRagContextItem[];
}

interface ScopeEntry {
  key: string;
  scope: MemoryScope;
  scopeId: string;
  engine: GraphRAGEngine | null;
  vectorStore: InMemoryVectorStore | null;
  pending: Map<string, { id: string; content: string }>;
  /** True while this scope's serialized sync is reading live traces from the store/Brain before selecting IDs. */
  readingStore: boolean;
  /** Trace IDs whose deletion ran while `readingStore` was true; excluded when the in-flight read settles. */
  deletedWhileReading: Set<string>;
  /** Trace IDs selected by the currently executing serialized sync before and during ingestion/rebuild. */
  selectedIds: Set<string>;
  /** Trace IDs currently inside an active `engine.ingestDocuments(batch)` call on this scope. */
  inFlightIds: Set<string>;
  /** Map of ingested trace id -> exact content snapshot last synced into this scope's engine. */
  ingestedContent: Map<string, string>;
  /** Monotonic mutation version incremented whenever this scope's graph changes or resets. */
  graphVersion: number;
  flushChain: Promise<void>;
  initPromise: Promise<GraphRAGEngine> | null;
  /** True once detached by timeout, scope deletion, or disposal so late-settling tasks never mutate live state. */
  detached: boolean;
  /** Number of serialized tasks currently executing or queued on `flushChain`. */
  inFlightOps: number;
  /** Aborted on detach, scope reset, scope deletion, or disposal to stop in-flight engine work immediately. */
  abortController: AbortController;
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

/**
 * Process-local registry of live {@link ScopedGraphRagManager} instances keyed by a
 * Brain's coordination token so deletions in one manager fence and purge sibling
 * managers attached to the same backing Brain.
 */
type HeldGraphRag = { deref(): ScopedGraphRagManager | undefined };
const holdGraphRag = (manager: ScopedGraphRagManager): HeldGraphRag =>
  typeof WeakRef === 'function' ? new WeakRef(manager) : { deref: () => manager };
const graphRagsByBrainToken = new WeakMap<object, Set<HeldGraphRag>>();

/**
 * Registers `graphRag` under a Brain's coordination token.
 * @returns An unregister callback to invoke during manager shutdown.
 * @internal
 */
export function registerBrainGraphRag(token: object, graphRag: ScopedGraphRagManager): () => void {
  let held = graphRagsByBrainToken.get(token);
  if (!held) {
    held = new Set();
    graphRagsByBrainToken.set(token, held);
  }
  const ref = holdGraphRag(graphRag);
  held.add(ref);
  return () => {
    graphRagsByBrainToken.get(token)?.delete(ref);
  };
}

/**
 * Returns all live {@link ScopedGraphRagManager} instances registered on `token`.
 * @internal
 */
export function liveBrainGraphRags(token: object | undefined): ScopedGraphRagManager[] {
  if (!token) return [];
  const held = graphRagsByBrainToken.get(token);
  if (!held) return [];
  const managers: ScopedGraphRagManager[] = [];
  for (const ref of [...held]) {
    const manager = ref.deref();
    if (manager) managers.push(manager);
    else held.delete(ref);
  }
  return managers;
}

/**
 * Tag timeout errors via a private WeakSet rather than declaring a custom Error
 * subclass or overriding `.name`, keeping error-list registries clean.
 */
const timeoutErrors = new WeakSet<Error>();

function createTimeoutError(label: string, timeoutMs: number): Error {
  const err = new Error(`[ScopedGraphRagManager] ${label} timed out after ${Math.round(timeoutMs)}ms`);
  timeoutErrors.add(err);
  return err;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && timeoutErrors.has(error);
}

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  // Prevent unhandled rejections if the underlying promise rejects after the deadline fires.
  promise.catch(() => undefined);
  const boundedMs = Math.min(MAX_GRAPH_RAG_QUERY_TIMEOUT_MS, Math.max(1, timeoutMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(createTimeoutError(label, boundedMs)), boundedMs);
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
  if (isTimeoutError(error)) return 'Timeout';
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && code ? `${error.name}:${code}` : error.name || 'Error';
  }
  return typeof error;
}

/**
 * Loads traces via {@link MemoryStore.loadTracesForRecall} within a bounded wall-clock
 * deadline so a hung durable Brain read never stalls recall or budget rerenders.
 * Returns `null` when the read times out or fails (callers fail closed).
 * @internal
 */
export async function loadTracesWithinDeadline(
  store: MemoryStore,
  traceIds: readonly string[],
  timeoutMs: number | undefined,
  label: string,
): Promise<{ traces: Map<string, MemoryTrace>; unread: number } | null> {
  if (typeof store.loadTracesForRecall !== 'function') return null;
  const effectiveTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.floor(timeoutMs), MAX_GRAPH_RAG_QUERY_TIMEOUT_MS)
      : DEFAULT_QUERY_TIMEOUT_MS;
  try {
    return await withDeadline(store.loadTracesForRecall(traceIds), effectiveTimeoutMs, label);
  } catch (error) {
    if (isTimeoutError(error)) {
      contentSafeConsole.warn(`[ScopedGraphRagManager] ${label} timed out; omitting unverified state.`);
    }
    return null;
  }
}

/**
 * Filters {@link GraphRagContextItem}s synchronously against an already-loaded
 * authoritative trace snapshot (when `loadedById` is non-null) and current
 * deletion tombstones/fences, checking liveness, exact indexed text version,
 * recorded scope, allowed scopes, and recall eligibility.
 * @internal
 */
export function filterVerifiedGraphRagContextItems(
  store: MemoryStore,
  graphRag: ScopedGraphRagManager | null,
  items: readonly GraphRagContextItem[] | undefined,
  eligibilityQuery: GraphRagContextEligibilityQuery,
  loadedById: ReadonlyMap<string, MemoryTrace> | null,
): GraphRagContextItem[] {
  if (!items || items.length === 0) return [];
  const allowedScopeKeys =
    eligibilityQuery.scopes.length > 0
      ? new Set(eligibilityQuery.scopes.map((s) => scopeKeyOf(s.scope, s.scopeId)))
      : null;

  const fullQuery: LegQuery = {
    query: '',
    scopes: eligibilityQuery.scopes,
    types: eligibilityQuery.types,
    minConfidence: eligibilityQuery.minConfidence,
    after: eligibilityQuery.after,
    before: eligibilityQuery.before,
    limit: items.length,
    now: eligibilityQuery.now,
    usableFor: eligibilityQuery.usableFor,
    includeSuperseded: eligibilityQuery.includeSuperseded,
  };

  return items.filter((item) => {
    if (item.sourceTraceIds.length === 0) return false;
    return item.sourceTraceIds.every((id) => {
      if (typeof store.isDeleted === 'function' && store.isDeleted(id)) return false;
      if (graphRag?.isDeleting(id)) return false;
      const current = loadedById
        ? loadedById.get(id)
        : typeof store.getTrace === 'function'
          ? store.getTrace(id)
          : undefined;
      if (loadedById && !current) return false;
      if (!current) {
        if (allowedScopeKeys) {
          const recorded = item.sourceScopes?.[id];
          if (!recorded || !allowedScopeKeys.has(scopeKeyOf(recorded.scope, recorded.scopeId))) {
            return false;
          }
        }
        return true;
      }
      if (!current.isActive || isQuarantinedFromSemanticPromotion(current)) return false;
      if (current.content !== item.sourceContents[id]) return false;
      const recordedScope = item.sourceScopes?.[id];
      if (recordedScope && (current.scope !== recordedScope.scope || current.scopeId !== recordedScope.scopeId)) {
        return false;
      }
      if (allowedScopeKeys && !allowedScopeKeys.has(scopeKeyOf(current.scope, current.scopeId))) {
        return false;
      }
      if (!isEligibleForRecall(current, fullQuery)) return false;
      return true;
    });
  });
}

/**
 * Authoritatively re-verifies {@link GraphRagContextItem}s after reranking,
 * assembly waits, or budget rerenders. Uses {@link MemoryStore.loadTracesForRecall}
 * under a bounded deadline when available so Brain-backed deletes, external edits,
 * trust-policy changes, and `refileScope()` moves are caught without letting a
 * slow durable read stall recall past `queryTimeoutMs`.
 */
export async function verifyGraphRagContextItems(
  store: MemoryStore,
  graphRag: ScopedGraphRagManager | null,
  items: readonly GraphRagContextItem[] | undefined,
  eligibilityQuery: GraphRagContextEligibilityQuery,
  timeoutMs?: number,
): Promise<GraphRagContextItem[]> {
  if (!items || items.length === 0) return [];
  const allIds = [...new Set(items.flatMap((item) => item.sourceTraceIds))];
  if (allIds.length === 0) return [];

  let loadedById: Map<string, MemoryTrace> | null = null;
  if (typeof store.loadTracesForRecall === 'function') {
    const loaded = await loadTracesWithinDeadline(
      store,
      allIds,
      timeoutMs ?? graphRag?.queryTimeoutMs,
      'context verification',
    );
    if (!loaded || (loaded.unread > 0 && loaded.traces.size === 0)) return [];
    loadedById = loaded.traces;
  }

  return filterVerifiedGraphRagContextItems(store, graphRag, items, eligibilityQuery, loadedById);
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
  private cachedEmbeddingDim: number | null = null;

  readonly topK: number;
  readonly weight: number;
  readonly minRelevance: number;
  readonly includeContext: boolean;
  readonly queryTimeoutMs: number;

  constructor(
    private readonly config: MemoryGraphRagConfig,
    private readonly embeddingManager: IEmbeddingManager,
  ) {
    if (
      config.queryTimeoutMs !== undefined &&
      !(
        typeof config.queryTimeoutMs === 'number' &&
        Number.isFinite(config.queryTimeoutMs) &&
        config.queryTimeoutMs > 0 &&
        config.queryTimeoutMs <= MAX_GRAPH_RAG_QUERY_TIMEOUT_MS
      )
    ) {
      throw new TypeError(
        `ScopedGraphRagManager: queryTimeoutMs must be a positive finite number of at most ${MAX_GRAPH_RAG_QUERY_TIMEOUT_MS}.`,
      );
    }
    this.topK = typeof config.topK === 'number' && Number.isInteger(config.topK) && config.topK >= 1 ? config.topK : DEFAULT_TOP_K;
    this.weight = typeof config.weight === 'number' && Number.isFinite(config.weight) && config.weight >= 0 ? config.weight : DEFAULT_WEIGHT;
    this.minRelevance =
      typeof config.minRelevance === 'number' && Number.isFinite(config.minRelevance) && config.minRelevance >= 0 && config.minRelevance <= 1
        ? config.minRelevance
        : DEFAULT_MIN_RELEVANCE;
    this.includeContext = config.includeContext !== false;
    this.queryTimeoutMs = config.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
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
    if (isQuarantinedFromSemanticPromotion(trace)) return;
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
      // If this scope is mid-read, record the deleted IDs synchronously so the in-flight read drops
      // them upon settling without queuing cleanup behind an unrelated scope's slow store read.
      if (entry.readingStore) {
        for (const id of idSet) entry.deletedWhileReading.add(id);
      }
      let affectsScope = false;
      for (const id of idSet) {
        if (entry.pending.delete(id)) affectsScope = true;
        if (entry.ingestedContent.has(id) || entry.inFlightIds.has(id) || entry.selectedIds.has(id)) {
          affectsScope = true;
        }
      }
      // Skip scopes that hold none of the target IDs (committed, pending, selected, or in-flight) so
      // deletion never blocks behind an unrelated scope's slow store read or hung llmInvoker.
      if (!affectsScope) continue;
      if (
        !entry.engine &&
        !entry.initPromise &&
        entry.ingestedContent.size === 0 &&
        entry.inFlightIds.size === 0 &&
        entry.selectedIds.size === 0
      ) {
        continue;
      }
      try {
        await withDeadline(
          this.serialize(entry, async () => {
            if (entry.detached || this.disposed || this.scopes.get(entry.key) !== entry) return;
            for (const id of idSet) entry.pending.delete(id);
            const stillIngested = uniqueIds.filter((id) => entry.ingestedContent.has(id));
            if (stillIngested.length === 0 || !entry.engine) return;
            try {
              const removed = await entry.engine.removeDocuments(stillIngested, {
                signal: entry.abortController.signal,
              });
              if (removed.documentsRemoved !== stillIngested.length) {
                contentSafeConsole.warn(
                  `[ScopedGraphRagManager] removeDocuments incomplete (${removed.documentsRemoved}/${stillIngested.length}); resetting scope index.`,
                );
                await this.resetEntryEngines(entry);
                return;
              }
              for (const id of stillIngested) entry.ingestedContent.delete(id);
              entry.graphVersion += 1;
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
    entry.abortController.abort();
    entry.readingStore = false;
    entry.deletedWhileReading.clear();
    entry.graphVersion += 1;
    entry.pending.clear();
    entry.selectedIds.clear();
    entry.inFlightIds.clear();
    entry.ingestedContent.clear();
    await this.teardownEntry(entry);
  }

  /**
   * Runs per-scope GraphRAG local search across `q.scopes`, maps direct and
   * 1-hop entity/relationship matches back to live eligible traces in `store`,
   * and returns ranked traces plus optional version-, scope-, and
   * eligibility-gated summary items.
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
    const rawSearches: Array<{
      entry: ScopeEntry;
      engine: GraphRAGEngine;
      search: LocalSearchResult;
      versionAtSearch: number;
      contentSnapshot: Map<string, string>;
      contextValid: boolean;
    }> = [];
    let anyScopeRan = false;
    let hadError = false;

    for (const target of q.scopes) {
      if (remainingMs() <= 0) {
        hadError = true;
        contentSafeConsole.warn('[ScopedGraphRagManager] scope query failed (Timeout).');
        break;
      }
      try {
        const entry = this.getOrCreateScope(target.scope, target.scopeId);
        // Reconcile the requested scope inside its serialized queue (reading the live durable scope
        // strictly after prior batches settle so completed deletions cannot be overtaken by stale snapshots).
        const engine = await this.syncScope(store, entry, remainingMs);
        if (entry.detached || this.disposed || this.scopes.get(entry.key) !== entry) {
          continue;
        }
        if (!engine || entry.ingestedContent.size === 0) {
          anyScopeRan = true;
          continue;
        }

        const searchLeft = remainingMs();
        if (searchLeft <= 0) {
          throw createTimeoutError('localSearch', this.queryTimeoutMs);
        }
        const versionAtSearch = entry.graphVersion;
        const contentSnapshot = new Map(entry.ingestedContent);
        const scopeSignal = entry.abortController.signal;
        const searchAbort = new AbortController();
        const onScopeAbort = (): void => searchAbort.abort();
        if (scopeSignal.aborted) {
          searchAbort.abort();
        } else {
          scopeSignal.addEventListener('abort', onScopeAbort, { once: true });
        }
        let search: LocalSearchResult;
        try {
          search = await withDeadline(
            engine.localSearch(q.query, {
              topK: this.topK,
              minRelevance: this.minRelevance,
              signal: searchAbort.signal,
            }),
            searchLeft,
            'localSearch',
          );
        } catch (error) {
          searchAbort.abort();
          throw error;
        } finally {
          scopeSignal.removeEventListener('abort', onScopeAbort);
        }
        if (
          entry.detached ||
          this.disposed ||
          this.scopes.get(entry.key) !== entry ||
          entry.engine !== engine ||
          scopeSignal.aborted ||
          searchAbort.signal.aborted
        ) {
          hadError = true;
          continue;
        }
        anyScopeRan = true;
        const contextValid =
          !entry.detached &&
          entry.engine === engine &&
          entry.graphVersion === versionAtSearch;
        rawSearches.push({ entry, engine, search, versionAtSearch, contentSnapshot, contextValid });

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
        throw createTimeoutError('eligibility', this.queryTimeoutMs);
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

    const eligibleTraces = eligible.traces.filter((t) => !this.isDeleting(t.id) && !isQuarantinedFromSemanticPromotion(t));
    const eligibleById = new Map(eligibleTraces.map((t) => [t.id, t]));
    const traces = eligibleTraces.slice(0, q.limit);

    // Build Related Context items strictly AFTER eligibility filtering, requiring every search's graph version
    // to remain unchanged and every source trace ID to be eligible, in the matching scope, not mid-deletion,
    // AND holding the exact same content version that was indexed into that search's graph snapshot.
    const contextItems: GraphRagContextItem[] = [];
    if (this.includeContext && eligibleById.size > 0) {
      const seenContext = new Set<string>();
      const allEligibleAndFresh = (
        entry: ScopeEntry,
        versionAtSearch: number,
        contentSnapshot: Map<string, string>,
        docIds: readonly string[],
      ): {
        sourceTraceIds: string[];
        sourceContents: Record<string, string>;
        sourceScopes: Record<string, { scope: MemoryScope; scopeId: string }>;
      } | null => {
        if (entry.detached || entry.graphVersion !== versionAtSearch || docIds.length === 0) return null;
        const uniqueDocIds = [...new Set(docIds)];
        const sourceContents: Record<string, string> = {};
        const sourceScopes: Record<string, { scope: MemoryScope; scopeId: string }> = {};
        for (const id of uniqueDocIds) {
          if (this.isDeleting(id)) return null;
          const eligibleTrace = eligibleById.get(id);
          if (!eligibleTrace) return null;
          if (eligibleTrace.scope !== entry.scope || eligibleTrace.scopeId !== entry.scopeId) return null;
          const indexedContent = contentSnapshot.get(id);
          if (indexedContent === undefined) return null;
          if (eligibleTrace.content !== indexedContent) {
            // Queue the updated text so the next recall refreshes the scope index.
            if (!entry.detached && !this.disposed && this.scopes.get(entry.key) === entry) {
              entry.pending.set(id, { id, content: eligibleTrace.content });
            }
            return null;
          }
          sourceContents[id] = indexedContent;
          sourceScopes[id] = { scope: eligibleTrace.scope, scopeId: eligibleTrace.scopeId };
        }
        return { sourceTraceIds: uniqueDocIds, sourceContents, sourceScopes };
      };
      const addContext = (
        line: string,
        verified: {
          sourceTraceIds: string[];
          sourceContents: Record<string, string>;
          sourceScopes: Record<string, { scope: MemoryScope; scopeId: string }>;
        },
      ): void => {
        if (contextItems.length >= MAX_CONTEXT_LINES) return;
        const trimmed = truncateLine(line);
        if (!trimmed || seenContext.has(trimmed)) return;
        seenContext.add(trimmed);
        contextItems.push({
          text: trimmed,
          sourceTraceIds: verified.sourceTraceIds,
          sourceContents: verified.sourceContents,
          sourceScopes: verified.sourceScopes,
        });
      };

      for (const { entry, engine, search, versionAtSearch, contentSnapshot, contextValid } of rawSearches) {
        if (
          !contextValid ||
          entry.detached ||
          this.disposed ||
          entry.engine !== engine ||
          entry.graphVersion !== versionAtSearch
        ) {
          continue;
        }
        const summarizableCommunities = search.communityContext.slice(0, 2).filter((comm) => Boolean(comm.summary));
        if (summarizableCommunities.length > 0) {
          const commList = await engine.getCommunities();
          // Re-check graph version after awaiting getCommunities() so concurrent updates discard stale summaries.
          if (entry.detached || this.disposed || entry.engine !== engine || entry.graphVersion !== versionAtSearch) {
            continue;
          }
          const commById = new Map(commList.map((c) => [c.id, c]));
          for (const comm of summarizableCommunities) {
            const full = commById.get(comm.communityId);
            if (!full || full.entityIds.length === 0) continue;
            const commDocIds = full.entityIds.flatMap((eId) => engine.getEntityById(eId)?.sourceDocumentIds ?? []);
            const verified = allEligibleAndFresh(entry, versionAtSearch, contentSnapshot, commDocIds);
            if (verified) {
              addContext(`[graphrag community: ${comm.title}] ${comm.summary}`, verified);
            }
          }
        }
        for (const rel of search.relationships.slice(0, 3)) {
          if (rel.sourceDocumentIds.length === 0) continue;
          const src = engine.getEntityById(rel.sourceEntityId);
          const tgt = engine.getEntityById(rel.targetEntityId);
          if (!src || !tgt || src.sourceDocumentIds.length === 0 || tgt.sourceDocumentIds.length === 0) continue;
          const verified = allEligibleAndFresh(entry, versionAtSearch, contentSnapshot, [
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
          const verified = allEligibleAndFresh(entry, versionAtSearch, contentSnapshot, entity.sourceDocumentIds);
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
        entry.abortController.abort();
        entry.readingStore = false;
        entry.deletedWhileReading.clear();
        entry.graphVersion += 1;
        entry.pending.clear();
        entry.selectedIds.clear();
        entry.inFlightIds.clear();
        entry.ingestedContent.clear();
        await this.teardownEntry(entry);
      }),
    );
  }

  /**
   * Reads up to {@link MAX_TRACES_PER_SCOPE} newest live non-whitespace traces for `entry`.
   * When a durable Brain is attached, filters whitespace-only content in SQL before `LIMIT` (and pages
   * past any exotic Unicode whitespace or locally tombstoned rows while preserving newest-first order),
   * includes legacy rows where `scope_id = ''` and `metadata.scopeId` holds the scope id (while keeping
   * any populated `scope_id` authoritative), and calls {@link MemoryStore.loadTracesForRecall} only for
   * new, edited, uncached, or locally mismatched rows so unchanged scopes avoid reloading embedding BLOBs.
   */
  private async readLiveScopeTraces(
    store: MemoryStore,
    entry: ScopeEntry,
    remainingMs?: () => number,
  ): Promise<Array<{ id: string; content: string; createdAt: number }>> {
    const { scope, scopeId } = entry;
    const signal = entry.abortController.signal;
    const brain = typeof store.getBrain === 'function' ? store.getBrain() : null;
    if (brain) {
      const filed = typeof store.rowsCondition === 'function' ? store.rowsCondition('metadata') : undefined;
      const dialect = brain.features.dialect;
      const orderSql =
        dialect.name === 'postgres'
          ? 'ORDER BY created_at DESC, id COLLATE "C" ASC'
          : 'ORDER BY created_at DESC, id ASC';
      const nonEmptyContentSql =
        dialect.name === 'postgres'
          ? "BTRIM(content, chr(32) || chr(9) || chr(10) || chr(11) || chr(12) || chr(13)) <> ''"
          : "TRIM(content, char(32, 9, 10, 11, 12, 13)) != ''";
      const isJson = dialect.name === 'sqlite' ? ' AND json_valid(metadata)' : '';
      const legacyScopeExpr = `(CASE WHEN metadata LIKE ?${isJson} THEN ${dialect.jsonExtract('metadata', '$.scopeId')} END)`;
      const scopeIdSql =
        scopeId === ''
          ? `((scope_id IS NULL OR scope_id = '') AND (${legacyScopeExpr} IS NULL OR ${legacyScopeExpr} = ''))`
          : `(scope_id = ? OR ((scope_id IS NULL OR scope_id = '') AND ${legacyScopeExpr} = ?))`;
      const scopeIdParams =
        scopeId === ''
          ? ['%"scopeId"%', '%"scopeId"%']
          : [scopeId, '%"scopeId"%', scopeId];
      const baseWhere = `brain_id = ? AND scope = ? AND ${scopeIdSql} AND deleted = 0 AND ${nonEmptyContentSql}${filed ? ` AND ${filed.sql}` : ''}`;
      const baseParams = [brain.brainId, scope, ...scopeIdParams, ...(filed?.params ?? [])];

      const sqlSeenIds = new Set<string>();
      const verifiedUnchanged: Array<{ id: string; content: string; createdAt: number }> = [];
      const idsNeedingLoad = new Set<string>();
      const hasGetTrace = typeof store.getTrace === 'function';
      let offset = 0;
      for (;;) {
        if (signal.aborted || entry.detached || this.disposed) {
          throw new Error('ScopedGraphRagManager scope detached');
        }
        if (remainingMs && remainingMs() <= 0) {
          throw createTimeoutError('scope read', this.queryTimeoutMs);
        }
        const limitSql = offset > 0 ? 'LIMIT ? OFFSET ?' : 'LIMIT ?';
        const params = offset > 0 ? [...baseParams, MAX_TRACES_PER_SCOPE, offset] : [...baseParams, MAX_TRACES_PER_SCOPE];
        const rows = await brain.all<{ id: string; content: string; created_at?: number | string | null; tags: string; metadata: string }>(
          `SELECT id, content, created_at, tags, metadata
             FROM ${brain.tables.memory_traces}
            WHERE ${baseWhere}
            ${orderSql}
            ${limitSql}`,
          params,
        );
        for (const row of rows) {
          // A durable quarantine overrides an older in-process copy in the extra-cache pass below.
          if (isQuarantinedFromSemanticPromotion(row)) {
            sqlSeenIds.add(row.id);
            continue;
          }
          if (
            typeof row.content === 'string' &&
            row.content.trim().length > 0 &&
            !store.isDeleted(row.id) &&
            !this.isDeleting(row.id) &&
            !sqlSeenIds.has(row.id)
          ) {
            sqlSeenIds.add(row.id);
            const sqlCreatedAt =
              typeof row.created_at === 'number'
                ? row.created_at
                : typeof row.created_at === 'string' && row.created_at.trim() !== ''
                  ? Number(row.created_at)
                  : Number.NaN;
            const cached = hasGetTrace ? store.getTrace(row.id) : undefined;
            const unchangedInScope =
              entry.ingestedContent.get(row.id) === row.content &&
              Number.isFinite(sqlCreatedAt) &&
              cached !== undefined &&
              cached.isActive &&
              !isQuarantinedFromSemanticPromotion(cached) &&
              cached.scope === scope &&
              cached.scopeId === scopeId &&
              cached.content === row.content;
            if (unchangedInScope) {
              verifiedUnchanged.push({ id: row.id, content: row.content, createdAt: sqlCreatedAt });
            } else {
              idsNeedingLoad.add(row.id);
            }
            if (verifiedUnchanged.length + idsNeedingLoad.size >= MAX_TRACES_PER_SCOPE) break;
          }
        }
        if (verifiedUnchanged.length + idsNeedingLoad.size >= MAX_TRACES_PER_SCOPE || rows.length < MAX_TRACES_PER_SCOPE) {
          break;
        }
        offset += rows.length;
      }

      const liveTraces: Array<{ id: string; content: string; createdAt: number }> = [...verifiedUnchanged];
      const appendVerifiedLoaded = async (idsToLoad: string[]): Promise<void> => {
        if (idsToLoad.length === 0) return;
        if (signal.aborted || entry.detached || this.disposed) {
          throw new Error('ScopedGraphRagManager scope detached');
        }
        const loaded = await store.loadTracesForRecall(idsToLoad);
        if (loaded.unread > 0) {
          throw new Error(`Durable scope trace load incomplete (${loaded.unread} unread)`);
        }
        for (const t of loaded.traces.values()) {
          if (
            t.isActive &&
            !isQuarantinedFromSemanticPromotion(t) &&
            !store.isDeleted(t.id) &&
            !this.isDeleting(t.id) &&
            t.scope === scope &&
            t.scopeId === scopeId &&
            t.content.trim().length > 0
          ) {
            liveTraces.push({ id: t.id, content: t.content, createdAt: t.createdAt ?? 0 });
          }
        }
      };

      // Resolve any new/edited/uncached SQL rows first so we know the exact authoritative cutoff
      // before checking locally cached traces outside the SQL window.
      await appendVerifiedLoaded([...idsNeedingLoad]);

      let cutoffCreatedAt: number | null = null;
      let cutoffId: string | null = null;
      if (liveTraces.length >= MAX_TRACES_PER_SCOPE) {
        liveTraces.sort(
          (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
        const cutoff = liveTraces[MAX_TRACES_PER_SCOPE - 1];
        cutoffCreatedAt = cutoff.createdAt ?? 0;
        cutoffId = cutoff.id;
      }

      const extraCachedIds: string[] = [];
      for (const cached of store.listTraces({ activeOnly: true, scope, scopeId })) {
        if (
          isQuarantinedFromSemanticPromotion(cached) ||
          sqlSeenIds.has(cached.id) ||
          store.isDeleted(cached.id) ||
          this.isDeleting(cached.id) ||
          cached.content.trim().length === 0
        ) {
          continue;
        }
        if (cutoffCreatedAt !== null && cutoffId !== null) {
          const cachedCreatedAt =
            typeof cached.createdAt === 'number' && Number.isFinite(cached.createdAt)
              ? cached.createdAt
              : 0;
          if (
            cachedCreatedAt < cutoffCreatedAt ||
            (cachedCreatedAt === cutoffCreatedAt && cached.id > cutoffId)
          ) {
            continue;
          }
        }
        extraCachedIds.push(cached.id);
      }

      await appendVerifiedLoaded(extraCachedIds);

      if (liveTraces.length === 0) return [];

      liveTraces.sort(
        (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
      return liveTraces.slice(0, MAX_TRACES_PER_SCOPE);
    }

    const candidates = await store.getByScope(scope, scopeId);
    const liveTraces = candidates
      .filter(
        (t) =>
          t.isActive &&
          !isQuarantinedFromSemanticPromotion(t) &&
          !store.isDeleted(t.id) &&
          !this.isDeleting(t.id) &&
          t.scope === scope &&
          t.scopeId === scopeId &&
          t.content.trim().length > 0,
      )
      .map((t) => ({ id: t.id, content: t.content, createdAt: t.createdAt ?? 0 }));
    liveTraces.sort(
      (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return liveTraces.slice(0, MAX_TRACES_PER_SCOPE);
  }

  /**
   * Synchronously detaches a timed-out or failed scope entry from the active scope map
   * and aborts its signal so in-flight engine batches halt cleanly before teardown.
   */
  private detachEntry(entry: ScopeEntry): void {
    entry.detached = true;
    entry.abortController.abort();
    entry.readingStore = false;
    entry.deletedWhileReading.clear();
    entry.graphVersion += 1;
    if (this.scopes.get(entry.key) === entry) {
      this.scopes.delete(entry.key);
    }
    entry.pending.clear();
    entry.selectedIds.clear();
    entry.inFlightIds.clear();
    entry.ingestedContent.clear();
    const engine = entry.engine;
    const vectorStore = entry.vectorStore;
    entry.engine = null;
    entry.vectorStore = null;
    entry.initPromise = null;
    const shutdownDetached = async (): Promise<void> => {
      try {
        await engine?.shutdown();
      } catch {
        // Best-effort cleanup.
      }
      if (entry.inFlightOps > 0) {
        try {
          await withDeadline(entry.flushChain, MAX_TEARDOWN_GRACE_MS, 'detached teardown');
        } catch {
          // Hung external callback (e.g. unsettled llmInvoker); proceed to close vector store.
        }
      }
      try {
        await vectorStore?.shutdown();
      } catch {
        // Best-effort cleanup.
      }
    };
    void shutdownDetached();
  }

  private async resetEntryEngines(entry: ScopeEntry): Promise<void> {
    entry.abortController.abort();
    const engine = entry.engine;
    const vectorStore = entry.vectorStore;
    entry.engine = null;
    entry.vectorStore = null;
    entry.initPromise = null;
    entry.graphVersion += 1;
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
    if (!entry.detached && !this.disposed && this.scopes.get(entry.key) === entry) {
      entry.abortController = new AbortController();
    }
  }

  private async teardownEntry(entry: ScopeEntry): Promise<void> {
    const hasInFlight = entry.inFlightOps > 0 || entry.initPromise !== null;
    entry.detached = true;
    entry.abortController.abort();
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
        readingStore: false,
        deletedWhileReading: new Set(),
        selectedIds: new Set(),
        inFlightIds: new Set(),
        ingestedContent: new Map(),
        graphVersion: 0,
        flushChain: Promise.resolve(),
        initPromise: null,
        detached: false,
        inFlightOps: 0,
        abortController: new AbortController(),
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
    if (this.cachedEmbeddingDim !== null) {
      return this.cachedEmbeddingDim;
    }
    try {
      const reported = await this.embeddingManager.getEmbeddingDimension();
      if (typeof reported === 'number' && Number.isInteger(reported) && reported > 0) {
        this.cachedEmbeddingDim = reported;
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
      this.cachedEmbeddingDim = vector.length;
      return vector.length;
    }
    throw new Error('Embedding manager did not return a valid embedding dimension');
  }

  private async ensureEngine(entry: ScopeEntry): Promise<GraphRAGEngine> {
    if (entry.engine) return entry.engine;
    if (entry.initPromise) return entry.initPromise;

    const init = (async (): Promise<GraphRAGEngine> => {
      if (this.disposed || entry.detached || entry.abortController.signal.aborted || this.scopes.get(entry.key) !== entry) {
        throw new Error('ScopedGraphRagManager scope disposed during initialization');
      }
      const dim = await this.probeEmbeddingDimension();
      if (this.disposed || entry.detached || entry.abortController.signal.aborted || this.scopes.get(entry.key) !== entry) {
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
      if (this.disposed || entry.detached || entry.abortController.signal.aborted || this.scopes.get(entry.key) !== entry) {
        await vectorStore.shutdown().catch(() => undefined);
        throw new Error('ScopedGraphRagManager scope disposed during initialization');
      }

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

      if (this.disposed || entry.detached || entry.abortController.signal.aborted || this.scopes.get(entry.key) !== entry) {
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
    store: MemoryStore,
    entry: ScopeEntry,
    remainingMs: () => number,
  ): Promise<GraphRAGEngine | null> {
    const syncLeft = remainingMs();
    if (syncLeft <= 0) {
      throw createTimeoutError('syncScope', this.queryTimeoutMs);
    }
    const taskPromise = this.serialize(entry, async () => {
      if (entry.detached || this.disposed || entry.abortController.signal.aborted || this.scopes.get(entry.key) !== entry) {
        throw new Error('ScopedGraphRagManager scope detached');
      }

      const isTraceStillLive = (id: string): boolean =>
        !this.isDeleting(id) &&
        !store.isDeleted(id) &&
        (typeof store.getTrace !== 'function' || store.getTrace(id)?.isActive !== false);

      // Read the live scope INSIDE the serialized queue so a recall queued behind an
      // earlier ingestion never imports a stale snapshot of traces deleted while waiting.
      // Record any IDs deleted while the read is in flight in `entry.deletedWhileReading`,
      // then hand off surviving IDs to `entry.selectedIds` synchronously before clearing
      // `readingStore`, so `forgetTraces` never misses a trace without blocking on unrelated reads.
      const liveById = new Map<string, { id: string; content: string; createdAt: number }>();
      const toRemove: string[] = [];
      entry.deletedWhileReading.clear();
      entry.readingStore = true;
      try {
        const liveTraces = await this.readLiveScopeTraces(store, entry, remainingMs);
        if (entry.detached || this.disposed || entry.abortController.signal.aborted || this.scopes.get(entry.key) !== entry) {
          throw new Error('ScopedGraphRagManager scope detached');
        }
        for (const trace of liveTraces) {
          if (!entry.deletedWhileReading.has(trace.id) && isTraceStillLive(trace.id)) {
            liveById.set(trace.id, trace);
            entry.selectedIds.add(trace.id);
          }
        }
        for (const id of entry.ingestedContent.keys()) {
          if (!liveById.has(id)) toRemove.push(id);
        }
        for (const id of [...entry.pending.keys()]) {
          if (!liveById.has(id)) entry.pending.delete(id);
        }
        for (const trace of liveById.values()) {
          if (entry.ingestedContent.get(trace.id) !== trace.content) {
            entry.pending.set(trace.id, { id: trace.id, content: trace.content });
          }
        }
      } finally {
        entry.readingStore = false;
        entry.deletedWhileReading.clear();
      }

      try {
        if (liveById.size === 0 && toRemove.length === 0 && entry.ingestedContent.size === 0 && entry.pending.size === 0) {
          return entry.engine;
        }

        let engine = await this.ensureEngine(entry);

        const rebuildEngine = async (): Promise<void> => {
          await this.resetEntryEngines(entry);
          if (entry.detached || this.disposed || entry.abortController.signal.aborted || this.scopes.get(entry.key) !== entry) {
            throw new Error('ScopedGraphRagManager scope detached');
          }
          for (const trace of liveById.values()) {
            if (isTraceStillLive(trace.id)) {
              entry.pending.set(trace.id, { id: trace.id, content: trace.content });
            }
          }
          engine = await this.ensureEngine(entry);
        };

        if (toRemove.length > 0) {
          try {
            const removed = await engine.removeDocuments(toRemove, {
              signal: entry.abortController.signal,
            });
            if (entry.detached || this.disposed || entry.abortController.signal.aborted || this.scopes.get(entry.key) !== entry) {
              throw new Error('ScopedGraphRagManager scope detached');
            }
            if (removed.documentsRemoved !== toRemove.length) {
              contentSafeConsole.warn(
                `[ScopedGraphRagManager] stale cleanup incomplete (${removed.documentsRemoved}/${toRemove.length}); rebuilding scope index.`,
              );
              await rebuildEngine();
            } else {
              for (const id of toRemove) entry.ingestedContent.delete(id);
              entry.graphVersion += 1;
            }
          } catch (error) {
            if (entry.detached || this.disposed || entry.abortController.signal.aborted || this.scopes.get(entry.key) !== entry) {
              throw error;
            }
            contentSafeConsole.warn(
              `[ScopedGraphRagManager] stale cleanup failed (${safeErrorLabel(error)}); rebuilding scope index.`,
            );
            await rebuildEngine();
          }
        }

        if (entry.detached || this.disposed || entry.abortController.signal.aborted || this.scopes.get(entry.key) !== entry) {
          throw new Error('ScopedGraphRagManager scope detached');
        }

        if (entry.pending.size === 0) return engine;
        const batch = [...entry.pending.values()].filter((doc) => isTraceStillLive(doc.id));
        for (const doc of batch) entry.inFlightIds.add(doc.id);
        entry.pending.clear();
        if (batch.length === 0) return engine;

        try {
          await engine.ingestDocuments(batch, { signal: entry.abortController.signal });
          if (entry.detached || this.disposed || entry.abortController.signal.aborted || this.scopes.get(entry.key) !== entry) {
            await engine.shutdown().catch(() => undefined);
            return engine;
          }
          const fencedAfterIngest: string[] = [];
          for (const doc of batch) {
            entry.ingestedContent.set(doc.id, doc.content);
            if (!isTraceStillLive(doc.id)) fencedAfterIngest.push(doc.id);
          }
          entry.graphVersion += 1;
          // If a deletion or soft-delete arrived while ingestDocuments was running, purge those IDs immediately.
          if (fencedAfterIngest.length > 0) {
            try {
              const removed = await engine.removeDocuments(fencedAfterIngest, {
                signal: entry.abortController.signal,
              });
              if (removed.documentsRemoved !== fencedAfterIngest.length) {
                await this.resetEntryEngines(entry);
              } else {
                for (const id of fencedAfterIngest) entry.ingestedContent.delete(id);
                entry.graphVersion += 1;
              }
            } catch {
              await this.resetEntryEngines(entry);
            }
          }
        } catch (error) {
          if (!entry.detached && !this.disposed && this.scopes.get(entry.key) === entry) {
            for (const doc of batch) {
              if (isTraceStillLive(doc.id) && !entry.pending.has(doc.id) && entry.ingestedContent.get(doc.id) !== doc.content) {
                entry.pending.set(doc.id, doc);
              }
            }
          }
          throw error;
        } finally {
          for (const doc of batch) entry.inFlightIds.delete(doc.id);
        }
        return engine;
      } finally {
        entry.selectedIds.clear();
      }
    });

    try {
      return await withDeadline(taskPromise, syncLeft, 'syncScope');
    } catch (error) {
      if (isTimeoutError(error)) {
        this.detachEntry(entry);
      }
      throw error;
    }
  }
}
