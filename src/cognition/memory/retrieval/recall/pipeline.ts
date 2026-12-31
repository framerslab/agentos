/**
 * @fileoverview A memory manager's recall pipeline: the legs it runs for a turn, the pool it fuses them into under
 * `retrieval: 'hybrid'`, and what it reports of them.
 *
 * @module agentos/cognition/memory/retrieval/recall/pipeline
 */
import type { ManagerRecallConfig, MemoryGraphConfig, MemoryRecallConfig, PADState } from '../../core/config.js';
import type { ScoringWeights } from '../../core/decay/RetrievalPriorityScorer.js';
import type { CognitiveRetrievalOptions, MemoryTrace, PartiallyRetrievedTrace, ScoredMemoryTrace } from '../../core/types.js';
import { isQuarantinedFromSemanticPromotion } from '../../core/types.js';
import type { IMemoryGraph } from '../graph/IMemoryGraph.js';
import { isQueryEmbeddingFailure, type MemoryStore } from '../store/MemoryStore.js';
import type { MemoryRecallCapture, MemoryRecallReranker, RankedRecallCandidate } from './capture.js';
import { assertNeighborExpansionSetting, rejectRecallOption } from './budget.js';
import { dedupePool, dedupeTokens, nearDuplicate } from './dedupe.js';
import { isEligibleForRecall } from './eligibility.js';
import { fuseLegs, RECALL_CONSTANTS, type PoolEntry, type RecallConstants } from './fuse.js';
import { matchingUtterances, ScopedLexicalIndex } from './lexical.js';
import { denseLeg, type DenseLegResult } from './legs/dense.js';
import {
  eligibleTracesOf, exactWordsLeg, lexicalBackendOf, MAX_GATED_PAGES, PREMISE_LOOKUP_PAGE_SIZE, scopeAndFilterSql,
} from './legs/exactWords.js';
import type { LegQuery } from './legs/leg.js';
import { recencyLeg } from './legs/recency.js';
import { oncePerProcess, recallLog } from './log.js';
import { isMemoryQuestion, reserveFor } from './memoryQuestion.js';
import { isHistoricalPriorQuery } from '../hybrid/HybridRetriever.js';
import { RecallReranker, RERANK_DEFAULTS } from './rerank.js';
import {
  filterVerifiedGraphRagContextItems,
  loadTracesWithinDeadline,
  type GraphRagContextEligibilityQuery,
  type GraphRagContextItem,
  type GraphRagLegResult,
  type ScopedGraphRagManager,
} from './scopedGraphRag.js';
import { admitSupplied } from './supplied.js';
import {
  applyRecallOutputOrdering,
  expandExchangeNeighbors,
} from '../expandNeighborTraces.js';

/** What a pipeline reads, each at every run: a manager's store, graph and settings can change after it is made. */
export interface RecallPipelineDeps {
  store: () => MemoryStore;
  graph: () => IMemoryGraph | null;
  graphConfig: () => Partial<MemoryGraphConfig> | undefined;
  /** Optional Layer 2 per-scope GraphRAG manager stacked alongside Layer 1 MemoryGraph. */
  graphRag?: () => ScopedGraphRagManager | null;
  /**
   * The manager's recall settings (`retrieval`, `order`, `constants`, `rerank`); unset is `retrieval: 'dense'` in the
   * cognitive order with no rerank.
   */
  recall?: () => ManagerRecallConfig | undefined;
}

/** What one recall run returns. */
export interface RecallRun {
  /**
   * The recalled traces, best first (or ordered chronologically when `orderOutput: 'chronological'` was requested):
   * under `hybrid`, the deduped pool cut at `topK`, then the candidates a memory question reserved room for (`reserve.ids`).
   * A rerank that answered has reordered the candidates it scored.
   */
  scored: ScoredMemoryTrace[];
  /**
   * Relevance-ordered traces preserved before any `orderOutput: 'chronological'` sort so confidence checks,
   * spaced-repetition access recording, and working-memory focus always select the same top traces as relevance mode.
   */
  relevanceScored?: ScoredMemoryTrace[];
  /**
   * Unexpanded true relevance winners (non-neighbor seeds first in fused/reranked relevance order, followed by
   * expanded neighbors by descending score) used for top-5 access reinforcement, typed-memory scope selection,
   * and Layer 1 graph spreading-activation seeds.
   */
  seedRelevanceScored?: ScoredMemoryTrace[];
  /** Under `dense`: the ids of the dense leg's traces in its own order, before any rerank. */
  denseOrder?: string[];
  /** The reranker that scored the candidates, or `none` with the reason (`none_configured` with no `recall.rerank`). */
  reranker: MemoryRecallReranker;
  /** Each candidate the reranker scored, with the score it gave before the blend; absent when no rerank answered. */
  rerankScores?: Record<string, number>;
  /** Milliseconds the rerank took, whether it answered or not; 0 with no reranker. */
  rerankMs: number;
  /** The store's partially retrieved traces. */
  partial: PartiallyRetrievedTrace[];
  /** The store's own timings. */
  storeTimings: { vectorSearchMs: number; scoringMs: number };
  /** Each leg the run ran or could not run, as the recall capture reports it. */
  legs: MemoryRecallCapture['legs'];
  /** Which recall ran. */
  retrieval: 'dense' | 'hybrid';
  /**
   * Under `hybrid`: the whole pool in fused order, a candidate the dedupe dropped with `duplicateOf`. A rerank that
   * answered lists the cut's candidates in the order it gave them, in the places the cut holds in that list.
   */
  ranked?: RankedRecallCandidate[];
  /** Under `hybrid`: the full-text backend the exact-words leg read, `none` when it did not run. */
  lexicalBackend?: MemoryRecallCapture['lexicalBackend'];
  /** Under `hybrid`: milliseconds of the legs (run together), the fusion and the dedupe. */
  timings?: { legsMs: number; fuseMs: number; dedupeMs: number };
  /** Whether the turn was a memory question, and the ids `scored` holds past the cut for it, in reserve order. */
  reserve: { fired: boolean; ids: string[] };
  /** The ids in `scored` of supplied candidates (`CognitiveRetrievalOptions.supplied`): written nowhere. */
  suppliedIds: string[];
  /** Counts of the call's supplied candidates that were refused, set only when one was. */
  suppliedRejected?: { outOfScope: number; ineligible: number };
  /** Compact, scope-isolated GraphRAG entity/relationship/community summary lines when Layer 2 GraphRAG ran. */
  graphRagContext?: string[];
  /** Structured GraphRAG context items retaining source IDs, scopes, and indexed content snapshots for downstream rechecks. */
  graphRagContextItems?: GraphRagContextItem[];
  /** Eligibility query captured from the recall so downstream assembly and budget rerenders re-verify GraphRAG items. */
  graphRagEligibility?: GraphRagContextEligibilityQuery;
}

/** Writes the line for refused supplied candidates: counts, never an id. */
function logSuppliedRejected(outOfScope: number, ineligible: number): void {
  if (outOfScope + ineligible > 0) recallLog.warn('memory.recall.supplied_rejected', { out_of_scope: outOfScope, ineligible });
}

/** The weights the dense leg ranks and cuts on under `recall.order: 'relevance'`: similarity alone. */
const RELEVANCE_WEIGHTS: Readonly<ScoringWeights> = Object.freeze({
  strength: 0,
  similarity: 1,
  recency: 0,
  emotionalCongruence: 0,
  graphActivation: 0,
  importance: 0,
});

/**
 * The retrieval options the dense leg reads under `order`. Under `'relevance'` they are the call's with
 * {@link RELEVANCE_WEIGHTS} as `scoringWeights` and `neutralMood: true`, each only where the call sets none of its own;
 * otherwise they are the call's, as given.
 */
function denseOptionsFor(options: CognitiveRetrievalOptions, order: MemoryRecallConfig['order']): CognitiveRetrievalOptions {
  if (order !== 'relevance') return options;
  return {
    ...options,
    scoringWeights: options.scoringWeights ?? { ...RELEVANCE_WEIGHTS },
    neutralMood: options.neutralMood ?? true,
  };
}

/** False for a memory deleted while recall ran (this process's soft delete, or a tombstone). */
function isLive(store: MemoryStore, id: string): boolean {
  if (typeof store.isDeleted === 'function' && store.isDeleted(id)) return false;
  if (typeof store.getTrace === 'function' && store.getTrace(id)?.isActive === false) return false;
  return true;
}

/**
 * Authoritatively verifies GraphRAG context items and recall candidates after reranking settles.
 * Keeps the extra durable verification read off the baseline path when GraphRAG is inactive so a
 * secondary verification outage never turns successful baseline legs into empty recall results,
 * while verifying candidate content, scope, liveness, and eligibility whenever GraphRAG is active
 * (and dropping unverified GraphRAG summaries/additions on verification outage).
 */
async function verifyRecallOutputs(
  store: MemoryStore,
  graphRag: ScopedGraphRagManager | null,
  candidateIds: readonly string[],
  graphRagOnlyIds: ReadonlySet<string>,
  contextItems: readonly GraphRagContextItem[] | undefined,
  eligibility: GraphRagContextEligibilityQuery,
): Promise<{
  graphRagItems: GraphRagContextItem[];
  isCandidateValid: (trace: MemoryTrace) => boolean;
}> {
  const brain = typeof store.getBrain === 'function' ? store.getBrain() : null;
  const allowedScopeKeys =
    eligibility.scopes.length > 0
      ? new Set(eligibility.scopes.map((s) => `${s.scope}:${s.scopeId}`))
      : null;
  const contextIds = (contextItems ?? []).flatMap((item) => item.sourceTraceIds);
  const hasGraphRagActivity = contextIds.length > 0 || graphRagOnlyIds.size > 0;
  // Never run a secondary durable read on the baseline path when GraphRAG did not contribute context or candidates.
  const candidateIdsToLoad = brain && allowedScopeKeys && hasGraphRagActivity ? candidateIds : [];
  const idsToLoad = [...new Set([...contextIds, ...candidateIdsToLoad])];

  let loadedById: Map<string, MemoryTrace> | null = null;
  let loadFailed = false;
  if (idsToLoad.length > 0 && typeof store.loadTracesForRecall === 'function') {
    const loaded = await loadTracesWithinDeadline(
      store,
      idsToLoad,
      graphRag?.queryTimeoutMs,
      'recall verification',
    );
    if (!loaded || (loaded.unread > 0 && loaded.traces.size === 0)) {
      loadFailed = true;
    } else {
      loadedById = loaded.traces;
    }
  }

  const graphRagItems =
    contextItems && contextItems.length > 0
      ? loadFailed
        ? []
        : filterVerifiedGraphRagContextItems(store, graphRag, contextItems, eligibility, loadedById)
      : [];

  const matchesScoredVersionAndEligibility = (trace: MemoryTrace, current: MemoryTrace): boolean => {
    if (!current.isActive) return false;
    if (current.content !== trace.content) return false;
    if (current.scope !== trace.scope || current.scopeId !== trace.scopeId) return false;
    if (allowedScopeKeys && !allowedScopeKeys.has(`${current.scope}:${current.scopeId}`)) return false;
    const effectiveEligibility: GraphRagContextEligibilityQuery =
      eligibility.scopes.length > 0
        ? eligibility
        : { ...eligibility, scopes: [{ scope: current.scope, scopeId: current.scopeId }] };
    return isEligibleForRecall(current, effectiveEligibility);
  };

  const isCandidateValid = (trace: MemoryTrace): boolean => {
    if (!isLive(store, trace.id)) return false;
    if (brain && allowedScopeKeys && hasGraphRagActivity) {
      if (loadFailed) {
        // On a verification outage, drop unverified GraphRAG-only additions without wiping baseline hits.
        if (graphRagOnlyIds.has(trace.id)) return false;
      } else {
        const current = loadedById?.get(trace.id);
        if (!current) return false;
        return matchesScoredVersionAndEligibility(trace, current);
      }
    }
    const current = typeof store.getTrace === 'function' ? store.getTrace(trace.id) : undefined;
    if (current) {
      if (!brain) {
        return matchesScoredVersionAndEligibility(trace, current);
      }
      // On Brain-backed baseline paths without a secondary durable read, `traceCache` may lag behind
      // row-level word edits returned by `loadTracesForRecall`, so only enforce liveness and scope here.
      if (!current.isActive) return false;
      if (!eligibility.includeSuperseded && Boolean(current.supersededBy)) return false;
      if (allowedScopeKeys && !allowedScopeKeys.has(`${current.scope}:${current.scopeId}`)) return false;
      return true;
    }
    if (allowedScopeKeys && !allowedScopeKeys.has(`${trace.scope}:${trace.scopeId}`)) return false;
    return true;
  };

  return { graphRagItems, isCandidateValid };
}

/**
 * Reserves slots for GraphRAG-only hits inside `window` (either the reranker's `maxCandidates`
 * window or `denseTopK`), without displacing the sole dense hit when `window <= 1`.
 */
function placeGraphExtrasInWindow(
  denseHits: readonly ScoredMemoryTrace[],
  extras: readonly ScoredMemoryTrace[],
  window: number,
): ScoredMemoryTrace[] {
  if (extras.length === 0) return [...denseHits];
  if (window <= 1) return [...denseHits, ...extras];
  const maxGraphSlots = Math.min(
    extras.length,
    Math.min(window - 1, Math.max(2, Math.floor(window / 4))),
  );
  const denseKeep = Math.max(0, window - maxGraphSlots);
  return denseHits.length > denseKeep
    ? [
        ...denseHits.slice(0, denseKeep),
        ...extras.slice(0, maxGraphSlots),
        ...denseHits.slice(denseKeep),
        ...extras.slice(maxGraphSlots),
      ]
    : [...denseHits, ...extras];
}

/** The defined values of a manager's `recall.constants`, over the starting ones. */
function constantsOf(settings: ManagerRecallConfig | undefined): RecallConstants {
  const c: RecallConstants = { ...RECALL_CONSTANTS };
  for (const [name, value] of Object.entries(settings?.constants ?? {})) {
    if (typeof value === 'number' && name in c) c[name as keyof RecallConstants] = value;
  }
  return c;
}

/** The capture's entry for a leg. */
function legEntry(leg: { leg: MemoryRecallCapture['legs'][number]['leg']; ran: boolean; reason?: MemoryRecallCapture['legs'][number]['reason']; traces: readonly unknown[]; ineligible: number; ms: number }): MemoryRecallCapture['legs'][number] {
  return { leg: leg.leg, ran: leg.ran, ...(leg.reason ? { reason: leg.reason } : {}), candidates: leg.traces.length, ineligible: leg.ineligible, ms: leg.ms };
}

/**
 * One memory manager's recall.
 *
 * Under `retrieval: 'dense'` (the default) it runs the dense leg: the store's vector query, the trust-policy filter
 * and the memory graph's activation, and the dense leg's failure fails the recall, as `retrieve()` did before the
 * pipeline. Under `'hybrid'` it runs the dense leg on `topK × overFetch`, the exact-words leg on as many and the
 * recency leg on `recentTopK` together, scores the traces only the other two legs found
 * ({@link MemoryStore.scoreForRecall}), fuses the three by reciprocal rank ({@link fuseLegs}), drops near-duplicate
 * memories ({@link dedupePool}) and cuts the pool at `topK`. A leg that fails under `'hybrid'` is absent for the turn
 * and the others go on. A leg that could not run writes one `memory.recall.leg_absent` line per process for its
 * reason.
 *
 * `recall.order` sets the order the dense leg ranks and cuts its candidates in, under either retrieval: `'cognitive'`
 * (the default) on the call's options as given; `'relevance'` on similarity alone with a neutral mood, each only where
 * the call sets no `scoringWeights` or `neutralMood` of its own. Under `'hybrid'` it orders the dense leg's list alone:
 * the other legs, the fusion, the reserve and the scores of what only the other legs found are as under `'cognitive'`.
 *
 * With a `recall.rerank` that names a provider ({@link RecallReranker}), the best candidates are scored against the
 * turn's own text and reordered by the blend of the score each holds and its rerank score
 * (`0.7 × score + 0.3 × rerank score`); the candidates the reranker was not sent keep their order after them. When
 * `maxCandidates` exceeds `topK`, `'dense'` widens retrieval (when the reranker can run, up to
 * `min(maxCandidates, topK × overFetch)`) and `'hybrid'` keeps per-source fetch limits at `topK × overFetch` while
 * drawing up to `maxCandidates` candidates from the existing deduplicated pool (which can hold candidates across
 * multiple legs) before slicing to `topK`, falling back bit for bit to the ordinary top `topK` hits when the rerank
 * does not answer. Under `'dense'` the score is the trace's retrieval score, which the blend replaces. Under `'hybrid'`
 * it is the fused score over the best positive recalled fused score in the rerank window, clamped to 0–1 (supplied
 * scores, on the caller's scale, do not set the denominator when the window holds a positive recalled score; when only
 * supplied entries have positive scores, the highest positive score in the window sets it, and if none is positive
 * every entry gets 0), so both terms run from 0 to 1 as under `'dense'`; the fused scores and each trace's retrieval
 * score stay, a memory question's reserved candidate promoted into the final `topK` is not repeated (and carries no
 * `reserve` flag), and any remaining reserved candidate follows the cut (carrying its `rerankScore` when it fell
 * inside the scored window, or none when it sat past it). A rerank that does not answer leaves the order as it was.
 * The reranker is built by {@link RecallPipeline.configureRerank}, never by a run.
 */
export class RecallPipeline {
  /** The in-process exact-words index of a store with no Brain, and the store it follows. */
  private lexical: { store: MemoryStore; index: ScopedLexicalIndex } | null = null;
  /** The reranker `recall.rerank` named when {@link configureRerank} last ran; null for `'none'`. */
  private reranker: RecallReranker | null = null;

  constructor(private readonly deps: RecallPipelineDeps) {}

  /**
   * Builds the reranker the settings' `rerank` names and starts its load, in place of the one built before, whose
   * late answers are dropped. The manager calls it when it initialises and when `applyRecallConfig()` changes the
   * setting; a turn never does, so a value written to the configuration is not read until then.
   */
  configureRerank(): void {
    const previous = this.reranker;
    const setting = this.deps.recall?.()?.rerank;
    this.reranker = setting != null && typeof setting === 'object' ? new RecallReranker(setting) : null;
    this.reranker?.start();
    void previous?.dispose();
  }

  /** Resolves when the current reranker's load settles or it is stopped. Resolves at once with no reranker. */
  ready(): Promise<void> {
    return this.reranker?.ready() ?? Promise.resolve();
  }

  /** Resolves once all workers in a multi-worker local reranker pool settle startup. */
  allReady(): Promise<void> {
    return this.reranker?.allReady() ?? Promise.resolve();
  }

  /**
   * Reorders the head of `cut`, the candidates the reranker scored, by the blend of each one's score and its rerank
   * score; the rest keep their order after it. With no reranker, or one that did not answer, `cut` is returned as it
   * was, with the reason. Either way, a candidate whose memory was deleted while the reranker ran is left out.
   *
   * @param query - The turn's own text.
   * @param cut - The candidates, best first.
   * @param scoreOf - The score a candidate holds, on a 0 to 1 scale.
   * @param apply - Told each scored candidate's blended score.
   */
  private async rerankCut<E extends { id: string; trace: ScoredMemoryTrace }>(
    query: string,
    cut: E[],
    scoreOf: (entry: E) => number,
    apply: (entry: E, blended: number) => void,
  ): Promise<{ cut: E[]; record: MemoryRecallReranker; scores: Map<string, number>; ms: number }> {
    if (!this.reranker) {
      const store = this.deps.store();
      return {
        cut: cut.filter((entry) => isLive(store, entry.id)),
        record: { provider: 'none', reason: 'none_configured' },
        scores: new Map(),
        ms: 0,
      };
    }
    const started = performance.now();
    const { record, scores } = await this.reranker.rerank(
      query,
      cut.map((entry) => ({ id: entry.id, content: entry.trace.content, score: scoreOf(entry) })),
    );
    // The reranker's own time when it answered; the time the attempt took when it did not.
    const ms = record.ms ?? Math.round(performance.now() - started);
    // A memory deleted while the reranker ran leaves the recall, as one deleted while the legs ran does.
    const store = this.deps.store();
    const live = cut.filter((entry) => isLive(store, entry.id));
    if (scores.size === 0) return { cut: live, record, scores, ms };
    const head = live.filter((entry) => scores.has(entry.id));
    const blended = new Map(head.map((entry) => [entry.id, RERANK_DEFAULTS.blendScore * scoreOf(entry) + RERANK_DEFAULTS.blendRerank * scores.get(entry.id)!]));
    for (const entry of head) apply(entry, blended.get(entry.id)!);
    // Stable: equal blends keep the order the candidates came in.
    head.sort((a, b) => blended.get(b.id)! - blended.get(a.id)!);
    return { cut: [...head, ...live.filter((entry) => !scores.has(entry.id))], record, scores, ms };
  }

  /**
   * Runs the turn's recall.
   *
   * @param input.denseQuery - The text the dense leg embeds: the turn's, or a hypothesis written from it.
   * @param input.query - The turn's text, which the exact-words leg reads (default `denseQuery`).
   * @param input.mood - The current mood.
   * @param input.options - The turn's retrieval options.
   * @throws Under `'dense'`, what the dense leg throws.
   */
  async run(input: { denseQuery: string; query?: string; mood: PADState; options: CognitiveRetrievalOptions }): Promise<RecallRun> {
    if (input.options.neighborExpansion !== undefined) {
      assertNeighborExpansionSetting(input.options.neighborExpansion, 'RecallPipeline');
    }
    if (
      input.options.orderOutput !== undefined &&
      input.options.orderOutput !== 'relevance' &&
      input.options.orderOutput !== 'chronological'
    ) {
      rejectRecallOption(
        'orderOutput',
        'invalid_value',
        "RecallPipeline: orderOutput must be 'relevance' or 'chronological'.",
      );
    }
    const settings = this.deps.recall?.();
    if (settings?.retrieval === 'hybrid') return this.runHybrid(input, constantsOf(settings), settings);
    const store = this.deps.store();
    const graphRag = this.deps.graphRag?.() ?? null;
    const denseQueryText = input.query ?? input.denseQuery;
    const denseTopK = input.options.topK ?? RECALL_CONSTANTS.topK;
    const safeDenseTopK = Math.max(0, denseTopK);
    // Bound dense widening to `topK × overFetch` and skip widening whenever the reranker cannot attempt a pass
    // (loading, unavailable, disposed, or in backoff), so oversized `maxCandidates` cannot stall a turn.
    const maxWidenedDenseTopK = Math.max(safeDenseTopK, safeDenseTopK * RECALL_CONSTANTS.overFetch);
    const denseWidenForRerank =
      this.reranker !== null &&
      safeDenseTopK > 0 &&
      this.reranker.canAttemptRerank() &&
      this.reranker.maxCandidates > safeDenseTopK;
    const denseFetchTopK = denseWidenForRerank
      ? Math.min(this.reranker!.maxCandidates, maxWidenedDenseTopK)
      : safeDenseTopK;
    const denseNow = input.options.at ?? Date.now();
    const includeSuperseded =
      input.options.includeSuperseded ?? isHistoricalPriorQuery(denseQueryText);
    const effectiveOptions: CognitiveRetrievalOptions = {
      ...input.options,
      includeSuperseded,
    };
    const denseGraphRagQuery: LegQuery = {
      query: denseQueryText,
      scopes: effectiveOptions.scopes ?? [],
      types: effectiveOptions.types,
      minConfidence: effectiveOptions.minConfidence,
      after: effectiveOptions.timeRange?.after,
      before: effectiveOptions.timeRange?.before,
      // Over-fetch so 1-hop GraphRAG discoveries are not crowded out by direct hits already found by denseLeg.
      limit: Math.max(denseFetchTopK, safeDenseTopK * RECALL_CONSTANTS.overFetch),
      now: denseNow,
      includeSuperseded,
      usableFor:
        effectiveOptions.usableFor === undefined
          ? undefined
          : Array.isArray(effectiveOptions.usableFor)
            ? effectiveOptions.usableFor
            : [effectiveOptions.usableFor],
    };
    const graphRagPromise: Promise<GraphRagLegResult | null> = graphRag
      ? graphRag
          .query(store, denseGraphRagQuery)
          .catch(
            (): GraphRagLegResult => ({
              leg: 'graph_rag',
              ran: false,
              reason: 'query_error',
              traces: [],
              ineligible: 0,
              ms: 0,
              contextLines: [],
              contextItems: [],
            }),
          )
      : Promise.resolve(null);

    const effectiveNeighborCfg =
      input.options.neighborExpansion !== undefined
        ? input.options.neighborExpansion
        : settings?.neighborExpansion;
    const denseOpts = denseOptionsFor(effectiveOptions, settings?.order);
    const denseWidened = denseFetchTopK > safeDenseTopK;
    const deferDenseSideEffects = denseWidened || Boolean(effectiveNeighborCfg);
    const denseLegOpts =
      denseWidened || denseFetchTopK > denseTopK ? { ...denseOpts, topK: denseFetchTopK } : denseOpts;
    const [dense, graphRagRes] = await Promise.all([
      denseLeg(
        { store, graph: this.deps.graph(), graphConfig: this.deps.graphConfig() },
        input.denseQuery,
        input.mood,
        denseLegOpts,
        deferDenseSideEffects
          ? {
              ...(denseWidened ? { baselineTopK: safeDenseTopK } : {}),
              deferSideEffects: true,
            }
          : undefined,
      ),
      graphRagPromise,
    ]);
    if (!dense.ran && dense.reason) {
      const reason = dense.reason;
      oncePerProcess(`dense:${reason}`, () => recallLog.warn('memory.recall.leg_absent', { leg: 'dense', reason }));
    }
    if (graphRagRes && !graphRagRes.ran && graphRagRes.reason) {
      const reason = graphRagRes.reason;
      oncePerProcess(`graph_rag:${reason}`, () => recallLog.warn('memory.recall.leg_absent', { leg: 'graph_rag', reason }));
    }
    // Dense recall has no pool: supplied candidates are not read, and are counted so the call is never silent.
    const supplied = Array.isArray(input.options.supplied) ? input.options.supplied.length : 0;
    logSuppliedRejected(0, supplied);

    // Recheck liveness after concurrent retrieval legs settle so soft-deleted traces cannot reach the return path.
    const liveDense = dense.traces.filter((trace) => isLive(store, trace.id));

    // When Layer 2 GraphRAG is active under dense retrieval, score unique live GraphRAG-only traces with the same
    // options as dense recall. Build both:
    // - `fallbackOrder`: uses `dense.baseline` (exact un-widened vector prefix + trust filter + graph activation)
    //   and reserves GraphRAG slots inside `safeDenseTopK` (used when no reranker is configured or reranking skips),
    // - `rerankPool`: holds the full widened `liveDense` pool and reserves GraphRAG slots inside the reranker's
    //   `maxCandidates` window (independent of `safeDenseTopK`).
    const denseBase = dense.baseline
      ? dense.baseline.traces.filter((trace) => isLive(store, trace.id))
      : liveDense.slice(0, safeDenseTopK);
    let fallbackOrder: ScoredMemoryTrace[] = [...denseBase];
    let rerankPool: ScoredMemoryTrace[] = this.reranker ? [...liveDense] : fallbackOrder;
    // Track GraphRAG-only IDs separately for the reranked and fallback orders: a trace admitted into `fallbackOrder`
    // via GraphRAG that only appeared past `denseBase` in the widened dense list is NOT baseline-verified on fallback,
    // so it must still trigger durable revalidation (and be dropped on verification outage) if fallback is selected.
    const rerankGraphRagOnlyIds = new Set<string>();
    const fallbackGraphRagOnlyIds = new Set<string>();
    if (graphRagRes && graphRagRes.ran && graphRagRes.traces.length > 0) {
      const seenInDense = new Set(liveDense.map((t) => t.id));
      const rerankExtras = graphRagRes.traces.filter((t) => !seenInDense.has(t.id) && isLive(store, t.id));
      for (const extra of rerankExtras) rerankGraphRagOnlyIds.add(extra.id);

      // Reuse `rerankExtras` only when `denseBase` holds the exact same trace set as `liveDense`; otherwise re-filter
      // against `denseBase` so GraphRAG hits absent from the un-widened baseline still enter `fallbackOrder` and are
      // marked GraphRAG-only for fallback verification.
      const sameDenseSet =
        denseBase.length === liveDense.length &&
        denseBase.every((trace, index) => trace.id === liveDense[index].id);
      const seenInBase = new Set(denseBase.map((t) => t.id));
      const fallbackExtras = sameDenseSet
        ? rerankExtras
        : graphRagRes.traces.filter((t) => !seenInBase.has(t.id) && isLive(store, t.id));
      for (const extra of fallbackExtras) fallbackGraphRagOnlyIds.add(extra.id);

      const uniqueExtras = new Map<string, MemoryTrace>();
      for (const extra of [...rerankExtras, ...fallbackExtras]) uniqueExtras.set(extra.id, extra);
      if (uniqueExtras.size > 0) {
        const scoredById = new Map(
          store
            .scoreForRecall([...uniqueExtras.values()], input.mood, {
              neutralMood: denseOpts.neutralMood,
              scoringWeights: denseOpts.scoringWeights,
              now: denseNow,
            })
            .map((trace) => [trace.id, trace]),
        );
        const scoredFallbackExtras = fallbackExtras.flatMap((t) => {
          const scored = scoredById.get(t.id);
          return scored ? [scored] : [];
        });
        const scoredRerankExtras = sameDenseSet
          ? scoredFallbackExtras
          : rerankExtras.flatMap((t) => {
              const scored = scoredById.get(t.id);
              return scored ? [scored] : [];
            });
        if (scoredFallbackExtras.length > 0) {
          fallbackOrder = placeGraphExtrasInWindow(denseBase, scoredFallbackExtras, safeDenseTopK);
        }
        rerankPool = this.reranker
          ? scoredRerankExtras.length > 0
            ? placeGraphExtrasInWindow(liveDense, scoredRerankExtras, this.reranker.maxCandidates)
            : [...liveDense]
          : fallbackOrder;
      }
    }

    // The rerank blends each scored trace's retrieval score with its rerank score, and the blend orders them.
    const reranked = await this.rerankCut(
      denseQueryText,
      rerankPool.map((trace) => ({ id: trace.id, trace })),
      (entry) => entry.trace.retrievalScore,
      (entry, blended) => {
        entry.trace.retrievalScore = blended;
      },
    );
    const denseEligibility: GraphRagContextEligibilityQuery = {
      scopes: denseGraphRagQuery.scopes,
      types: denseGraphRagQuery.types,
      minConfidence: denseGraphRagQuery.minConfidence,
      after: denseGraphRagQuery.after,
      before: denseGraphRagQuery.before,
      now: denseGraphRagQuery.now,
      usableFor: denseGraphRagQuery.usableFor,
      includeSuperseded,
    };
    // Use reranked order when the provider scored; otherwise fall back to `fallbackOrder` so skipped reranks keep
    // exact baseline dense hits and GraphRAG slots within `safeDenseTopK`. Revalidate liveness, content version, scope,
    // and eligibility after reranking and context verification settle, then cap at `safeDenseTopK`.
    const rerankApplied = reranked.scores.size > 0;
    const orderedTraces = rerankApplied
      ? reranked.cut.map((entry) => entry.trace)
      : fallbackOrder;
    const activeGraphRagOnlyIds = rerankApplied
      ? rerankGraphRagOnlyIds
      : fallbackGraphRagOnlyIds;
    const { graphRagItems, isCandidateValid } = await verifyRecallOutputs(
      store,
      graphRag,
      orderedTraces.map((trace) => trace.id),
      activeGraphRagOnlyIds,
      graphRagRes?.contextItems,
      denseEligibility,
    );
    const graphRagContext = graphRagItems.map((item) => item.text);
    const finalScored = orderedTraces
      .filter(isCandidateValid)
      .slice(0, safeDenseTopK);

    // Dense leg's own order (never includes graph-only additions so recall capture denseRanks stay accurate).
    // On fallback from a widened query, report the baseline leg's order, counts, and partials.
    const denseLegForReport =
      !rerankApplied && dense.baseline
        ? { ...dense, traces: dense.baseline.traces, ineligible: dense.baseline.ineligible }
        : dense;
    const denseOrder = (!rerankApplied && dense.baseline ? denseBase : liveDense).map((trace) => trace.id);
    const finalPartial = !rerankApplied && dense.baseline ? dense.baseline.partial : dense.partial;

    const liveFinalScored = finalScored.filter(
      (trace) =>
        isLive(store, trace.id) &&
        (includeSuperseded ||
          !((typeof store.getTrace === 'function' ? store.getTrace(trace.id)?.supersededBy : undefined) ??
            trace.supersededBy)),
    );

    let expandedDense = liveFinalScored;
    if (effectiveNeighborCfg && safeDenseTopK > 0) {
      const knownDenseById = new Map(liveDense.map((t) => [t.id, t]));
      const expanded = await expandExchangeNeighbors(
        liveFinalScored,
        safeDenseTopK,
        effectiveNeighborCfg,
        store,
        input.mood,
        {
          scopes: denseGraphRagQuery.scopes,
          includeSuperseded,
          types: denseGraphRagQuery.types,
          minConfidence: denseGraphRagQuery.minConfidence,
          after: denseGraphRagQuery.after,
          before: denseGraphRagQuery.before,
          usableFor: denseGraphRagQuery.usableFor,
          now: denseNow,
          neutralMood: denseOpts.neutralMood,
          scoringWeights: denseOpts.scoringWeights,
        },
        knownDenseById,
      );
      expandedDense = expanded.traces;
      const postExpandVerify = await verifyRecallOutputs(
        store,
        graphRag,
        expandedDense.map((trace) => trace.id),
        activeGraphRagOnlyIds,
        graphRagRes?.contextItems,
        denseEligibility,
      );
      expandedDense = expandedDense.filter(postExpandVerify.isCandidateValid);
    }

    // Run deferred retrieval-time mechanisms (RIF/FOK) and Hebbian co-activation once AFTER neighbor
    // expansion/eviction and durable eligibility verification finish so evicted or invalidated traces
    // never create graph co-activation links.
    const finalDenseSelected = expandedDense.filter(
      (trace) => !activeGraphRagOnlyIds.has(trace.id),
    );
    await dense.completeSideEffects?.(finalDenseSelected, !rerankApplied && denseWidened);
    expandedDense = expandedDense.filter(
      (trace) =>
        isLive(store, trace.id) &&
        (includeSuperseded ||
          !((typeof store.getTrace === 'function' ? store.getTrace(trace.id)?.supersededBy : undefined) ??
            trace.supersededBy)),
    );

    const seedRelevanceDense = buildSeedRelevanceOrder(expandedDense);
    const orderedOutputDense = applyRecallOutputOrdering(
      expandedDense,
      input.options.orderOutput,
    );

    return {
      scored: orderedOutputDense,
      relevanceScored: expandedDense,
      seedRelevanceScored: seedRelevanceDense,
      denseOrder,
      partial: finalPartial,
      storeTimings: dense.storeTimings,
      legs: [legEntry(denseLegForReport), ...(graphRagRes ? [legEntry(graphRagRes)] : [])],
      retrieval: 'dense',
      reranker: reranked.record,
      ...(rerankApplied ? { rerankScores: Object.fromEntries(reranked.scores) } : {}),
      rerankMs: reranked.ms,
      reserve: { fired: false, ids: [] },
      suppliedIds: [],
      ...(supplied > 0 ? { suppliedRejected: { outOfScope: 0, ineligible: supplied } } : {}),
      ...(graphRagContext.length > 0
        ? { graphRagContext, graphRagContextItems: graphRagItems, graphRagEligibility: denseEligibility }
        : {}),
    };
  }

  /** Stops the in-process exact-words index following its store, and the reranker. */
  dispose(): void {
    this.lexical?.index.dispose();
    this.lexical = null;
    void this.reranker?.dispose();
    this.reranker = null;
  }

  /**
   * Read-only evidence lookup. It never embeds the query, focuses a trace or records an
   * access. Assistant callbacks get an independent window so six user hits cannot hide a reply.
   * Rejects an unavailable search so the guard can distinguish it from a completed miss.
   */
  async searchExactWords(
    query: string,
    scopes: LegQuery['scopes'],
    opts: Partial<Omit<LegQuery, 'query' | 'scopes'>> & { assistantOnly?: boolean } = {},
  ): Promise<MemoryTrace[]> {
    if (!scopes.length || !query.trim()) return [];
    const store = this.deps.store();
    const q: LegQuery = {
      ...opts, query, scopes, premiseEvidence: true, limit: Math.min(opts.limit ?? 6, 6), now: opts.now ?? Date.now(),
    };
    if (q.limit <= 0) return [];
    if (!opts.assistantOnly) {
      const result = await exactWordsLeg({ store, lexical: this.lexicalIndex(store) }, q);
      if (!result.ran) throw new Error(`Exact-words lookup failed (${result.reason})`);
      return result.traces;
    }

    const limit = Math.min(q.limit, 4);
    const isReply = (trace: MemoryTrace) =>
      trace.provenance?.sourceType === 'agent_inference' && trace.tags.includes('assistant') && !store.isDeleted(trace.id);
    const brain = store.getBrain();
    if (!brain) {
      const groups = await Promise.all(scopes.map(({ scope, scopeId }) =>
        store.readVectorScopeForGuardrail(scope, scopeId, {
          maxPages: MAX_GATED_PAGES, maxDocuments: MAX_GATED_PAGES * PREMISE_LOOKUP_PAGE_SIZE,
        }),
      ));
      const candidates = groups.flat().filter((trace) =>
        isReply(trace) && !isQuarantinedFromSemanticPromotion(trace) && isEligibleForRecall(trace, q),
      ).sort((a, b) => b.createdAt - a.createdAt);
      return matchingUtterances(query, candidates).slice(0, limit);
    }

    // Read one extra ID to distinguish exhaustion from a bounded scan. Held rows take no reply slots.
    const filter = scopeAndFilterSql(q, store);
    const pageSize = PREMISE_LOOKUP_PAGE_SIZE;
    let matches: MemoryTrace[] = [];
    type AssistantRow = { id: string; created_at: number | string };
    let cursor: AssistantRow | undefined;
    for (let page = 0; page < MAX_GATED_PAGES; page++) {
      const after = cursor ? 'AND (mt.created_at < ? OR (mt.created_at = ? AND mt.id > ?))' : '';
      const rows: AssistantRow[] = await brain.all<AssistantRow>(
        `SELECT mt.id, mt.created_at FROM ${brain.tables.memory_traces} mt
          WHERE mt.brain_id = ? AND mt.deleted = 0 AND ${filter.sql} AND mt.tags LIKE ? ${after}
          ORDER BY mt.created_at DESC, mt.id ASC LIMIT ?`,
        [brain.brainId, ...filter.params, '%"assistant"%',
          ...(cursor ? [cursor.created_at, cursor.created_at, cursor.id] : []), pageSize + 1],
      );
      const loaded = await eligibleTracesOf(store, rows.slice(0, pageSize).map(({ id }) => id), q);
      if (loaded === 'query_error') throw new Error('Assistant lookup failed (query_error)');
      matches = matchingUtterances(query, [...matches, ...loaded.traces.filter(isReply)]).slice(0, limit);
      if (matches.length === limit || rows.length <= pageSize) return matches;
      cursor = rows[pageSize - 1];
    }
    throw new Error('Assistant lookup incomplete (page limit)');
  }

  /** One lazy lexical index per store, shared by hybrid recall and dense-mode guard lookups. */
  private lexicalIndex(store: MemoryStore): ScopedLexicalIndex | null {
    if (store.getBrain()) return null;
    if (this.lexical?.store !== store) {
      this.lexical?.index.dispose();
      this.lexical = { store, index: new ScopedLexicalIndex(store) };
    }
    return this.lexical.index;
  }

  private async runHybrid(
    input: { denseQuery: string; query?: string; mood: PADState; options: CognitiveRetrievalOptions },
    c: RecallConstants,
    settings: ManagerRecallConfig,
  ): Promise<RecallRun> {
    const { options } = input;
    if (options.neighborExpansion !== undefined) {
      assertNeighborExpansionSetting(options.neighborExpansion, 'RecallPipeline');
    }
    const store = this.deps.store();
    // The call's clock (`options.at`, which the manager checks): the legs' trust-policy check and the scores of what
    // only the other legs found, as the dense leg's store reads it.
    const now = options.at ?? Date.now();
    const topK = options.topK ?? c.topK;
    const safeTopK = Math.max(0, topK);
    // Keep leg fetch and supplied admission strictly bounded by `safeTopK * c.overFetch` so fusion, dedupe, reserve,
    // and skipped-rerank fallback stay bit-for-bit identical to baseline recall even when `maxCandidates` is large.
    const fetch = safeTopK * c.overFetch;
    const queryText = input.query ?? input.denseQuery;
    const includeSuperseded =
      options.includeSuperseded ?? isHistoricalPriorQuery(queryText);
    const effectiveOptions: CognitiveRetrievalOptions = {
      ...options,
      includeSuperseded,
    };
    const legQuery: LegQuery = {
      query: queryText,
      scopes: effectiveOptions.scopes ?? [],
      types: effectiveOptions.types,
      minConfidence: effectiveOptions.minConfidence,
      after: effectiveOptions.timeRange?.after,
      before: effectiveOptions.timeRange?.before,
      limit: fetch,
      now,
      includeSuperseded,
      usableFor:
        effectiveOptions.usableFor === undefined
          ? undefined
          : Array.isArray(effectiveOptions.usableFor)
            ? effectiveOptions.usableFor
            : [effectiveOptions.usableFor],
    };
    const lexical = this.lexicalIndex(store);
    const graphRag = this.deps.graphRag?.() ?? null;
    const legsStarted = performance.now();
    const [dense, words, recent, graphRagRes] = await Promise.all([
      // The order sets the dense leg's list alone: the other legs, the fusion and the scores of what only they found read
      // the call's options as given.
      denseLeg({ store, graph: this.deps.graph(), graphConfig: this.deps.graphConfig() }, input.denseQuery, input.mood, {
        ...denseOptionsFor(effectiveOptions, settings.order),
        topK: fetch,
      }).catch(
        (error: unknown): DenseLegResult => ({
          leg: 'dense',
          ran: false,
          reason: isQueryEmbeddingFailure(error) ? 'no_embedder' : 'query_error',
          traces: [],
          ineligible: 0,
          partial: [],
          storeTimings: { vectorSearchMs: 0, scoringMs: 0 },
          ms: Math.round(performance.now() - legsStarted),
        }),
      ),
      exactWordsLeg({ store, lexical }, legQuery),
      recencyLeg({ store }, { ...legQuery, limit: c.recentTopK }),
      graphRag
        ? graphRag.query(store, legQuery).catch(
            (): GraphRagLegResult => ({
              leg: 'graph_rag',
              ran: false,
              reason: 'query_error',
              traces: [],
              ineligible: 0,
              ms: Math.round(performance.now() - legsStarted),
              contextLines: [],
              contextItems: [],
            }),
          )
        : Promise.resolve(null),
    ]);
    const legsMs = Math.round(performance.now() - legsStarted);
    for (const leg of [dense, words, recent, ...(graphRagRes ? [graphRagRes] : [])]) {
      if (leg.ran || !leg.reason) continue;
      const { leg: name, reason } = leg;
      oncePerProcess(`${name}:${reason}`, () => recallLog.warn('memory.recall.leg_absent', { leg: name, reason }));
    }

    const fuseStarted = performance.now();
    // A trace the dense leg returned keeps its cognitive score; one only the other legs found is scored by the store
    // with similarity 0, so its retrievalScore is a cognitive score and never a rank-fusion score.
    const byDense = new Map(dense.traces.map((trace) => [trace.id, trace]));
    const others = new Map<string, MemoryTrace>();
    for (const trace of [...words.traces, ...recent.traces, ...(graphRagRes?.traces ?? [])]) {
      if (!byDense.has(trace.id)) others.set(trace.id, trace);
    }
    const scoredOthers = new Map(
      store
        .scoreForRecall([...others.values()], input.mood, {
          neutralMood: options.neutralMood,
          scoringWeights: options.scoringWeights,
          relationshipSalience: options.relationshipSalience,
          now,
        })
        .map((trace) => [trace.id, trace]),
    );
    const asScored = (traces: readonly MemoryTrace[]): ScoredMemoryTrace[] =>
      traces.flatMap((trace) => {
        const scored = byDense.get(trace.id) ?? scoredOthers.get(trace.id);
        return scored ? [scored] : [];
      });
    // A trace deleted while the legs ran (this process's soft delete, or a tombstone) leaves the pool.
    const live = (trace: MemoryTrace): boolean => isLive(store, trace.id);
    const pool: Array<PoolEntry<ScoredMemoryTrace> & { undated?: boolean }> = fuseLegs(
      {
        dense: dense.traces.filter(live),
        exactWords: asScored(words.traces).filter(live),
        recency: asScored(recent.traces).filter(live),
        ...(graphRagRes && graphRagRes.traces.length > 0 ? { graphRag: asScored(graphRagRes.traces).filter(live) } : {}),
      },
      { ...c, ...(graphRag ? { graphRagWeight: graphRag.weight } : {}) },
    );
    // Supplied candidates join the pool before the dedupe and the cut, each at its own score or the pool's lowest. One
    // whose id names a memory the pool or the store holds is that memory, and is not added: it would otherwise share
    // the id of a stored trace, and hide that trace's graph association. One the pool holds is shown as that memory;
    // one only the store holds is counted as ineligible. At most `topK × overFetch` are added, as many as a leg
    // returns, the best-scored first (an unscored one after every scored one); the rest count as ineligible.
    const supplied = Array.isArray(options.supplied) && options.supplied.length > 0 ? admitSupplied(options, now) : null;
    const suppliedIds: string[] = [];
    if (supplied) {
      const held = new Set(pool.map((entry) => entry.id));
      const floor = pool.reduce((low, entry) => Math.min(low, entry.fusedScore), pool.length > 0 ? Number.POSITIVE_INFINITY : 0);
      const notHeld = supplied.kept.filter(({ trace }) => !held.has(trace.id));
      const fresh = notHeld
        .filter(({ trace }) => (typeof store.getTrace === 'function' ? store.getTrace(trace.id) : undefined) === undefined)
        .sort((a, b) => (b.score ?? Number.NEGATIVE_INFINITY) - (a.score ?? Number.NEGATIVE_INFINITY) || 0);
      const admitted = fresh.slice(0, fetch);
      supplied.ineligible += notHeld.length - admitted.length;
      for (const { trace, score, undated } of admitted) {
        suppliedIds.push(trace.id);
        pool.push({ id: trace.id, trace, ranks: { supplied: suppliedIds.length }, fusedScore: score ?? floor, ...(undated ? { undated: true } : {}) });
      }
      // Stable: equal scores keep the fused order, the supplied ones after it.
      pool.sort((a, b) => b.fusedScore - a.fusedScore);
      logSuppliedRejected(supplied.outOfScope, supplied.ineligible);
    }
    const fuseMs = Math.round(performance.now() - fuseStarted);

    const dedupeStarted = performance.now();
    const { kept, dropped } = dedupePool(pool, c.nearDuplicate);
    const dedupeMs = Math.round(performance.now() - dedupeStarted);
    const duplicateOf = new Map(dropped.map((d) => [d.entry.id, d.duplicateOf]));
    // A newer text that took an older one's place carries that one's fused score.
    const keptScore = new Map(kept.map((entry) => [entry.id, entry.fusedScore]));

    // A memory question reserves room for the exact-words hits the cut left out. A predicate that throws is a no, and
    // so is one that returns a promise, whose rejection is handled here.
    let asked = false;
    try {
      const answer: unknown = (settings.memoryQuestion ?? isMemoryQuestion)(legQuery.query);
      if (answer !== null && typeof answer === 'object' && typeof (answer as { then?: unknown }).then === 'function') {
        Promise.resolve(answer).catch(() => undefined);
      }
      asked = answer === true;
    } catch {
      asked = false;
    }
    const reserved = asked ? reserveFor(kept, safeTopK) : [];
    const rejected = supplied && supplied.outOfScope + supplied.ineligible > 0 ? { outOfScope: supplied.outOfScope, ineligible: supplied.ineligible } : null;
    const shownSupplied = new Set(suppliedIds);

    // The rerank orders the broad candidate window inside the already-bounded deduped pool (`max(topK, min(maxCandidates, kept.length))`)
    // before slicing to `topK`, with any remaining reserved candidates after it. A fused score is at most
    // `1 / (rrfK + 1)`, so it is blended as its share of the best fused score among the window's recalled candidates:
    // both terms then run from 0 to 1, as under dense. A supplied candidate's score is on the caller's own scale, so
    // it is not read as the best (it would shrink every recalled share), and its own share is at most 1. Each fused
    // score and each trace's retrieval score stay as they were; only the order changes.
    const rerankLimit =
      this.reranker && safeTopK > 0 && this.reranker.canAttemptRerank()
        ? Math.max(safeTopK, Math.min(this.reranker.maxCandidates, kept.length))
        : safeTopK;
    const rerankWindow = kept.slice(0, rerankLimit);
    const bestOf = (entries: typeof rerankWindow): number => entries.reduce((best, entry) => Math.max(best, entry.fusedScore), 0);
    const bestFused = bestOf(rerankWindow.filter((entry) => entry.ranks.supplied === undefined)) || bestOf(rerankWindow);
    const reranked = await this.rerankCut(
      legQuery.query,
      rerankWindow,
      (entry) => (bestFused > 0 ? Math.max(0, Math.min(1, entry.fusedScore / bestFused)) : 0),
      () => undefined,
    );

    const hybridEligibility: GraphRagContextEligibilityQuery = {
      scopes: legQuery.scopes,
      types: legQuery.types,
      minConfidence: legQuery.minConfidence,
      after: legQuery.after,
      before: legQuery.before,
      now: legQuery.now,
      usableFor: legQuery.usableFor,
      includeSuperseded,
    };
    const storedPoolIds = pool.filter((entry) => !shownSupplied.has(entry.id)).map((entry) => entry.id);
    const baselineHybridIds = new Set<string>([
      ...dense.traces.map((trace) => trace.id),
      ...words.traces.map((trace) => trace.id),
      ...recent.traces.map((trace) => trace.id),
    ]);
    const hybridGraphRagOnlyIds = new Set<string>(
      (graphRagRes?.traces ?? []).filter((trace) => !baselineHybridIds.has(trace.id)).map((trace) => trace.id),
    );
    const { graphRagItems, isCandidateValid } = await verifyRecallOutputs(
      store,
      graphRag,
      storedPoolIds,
      hybridGraphRagOnlyIds,
      graphRagRes?.contextItems,
      hybridEligibility,
    );
    const graphRagContext = graphRagItems.map((item) => item.text);

    // A memory deleted, edited, or moved out of the recall's allowed scopes while the reranker or verification ran
    // is in neither the result nor the record; caller-supplied candidates stay intact.
    const entryValid = (entry: { id: string; trace: MemoryTrace }): boolean =>
      shownSupplied.has(entry.id) || isCandidateValid(entry.trace);
    const shownCut =
      reranked.scores.size > 0
        ? reranked.cut.filter(entryValid).slice(0, safeTopK)
        : kept.slice(0, safeTopK).filter(entryValid);
    const shownCutIds = new Set(shownCut.map((entry) => entry.id));
    const shownReserved = reserved.filter((entry) => entryValid(entry) && !shownCutIds.has(entry.id));
    const shownReservedIds = new Set(shownReserved.map((entry) => entry.id));
    const validPool = pool.filter(entryValid);
    const buildRankedPool = (
      activePool: readonly PoolEntry[],
      activeShownCut: readonly PoolEntry[],
      activeShownReservedIds: ReadonlySet<string>,
    ): RankedRecallCandidate[] => {
      const activePoolIds = new Set(activePool.map((entry) => entry.id));
      const activeShownCutIds = new Set(activeShownCut.map((entry) => entry.id));
      const activeByFused: RankedRecallCandidate[] = activePool
        .map(({ id, ranks, fusedScore }) => {
          const dupTarget = duplicateOf.get(id);
          return {
            id,
            ranks,
            fusedScore: keptScore.get(id) ?? fusedScore,
            ...(reranked.scores.has(id) ? { rerankScore: reranked.scores.get(id)! } : {}),
            ...(dupTarget !== undefined && activePoolIds.has(dupTarget) ? { duplicateOf: dupTarget } : {}),
            ...(activeShownReservedIds.has(id) ? { reserve: true } : {}),
          };
        })
        .sort((a, b) => b.fusedScore - a.fusedScore);
      if (reranked.scores.size === 0) {
        return activeByFused;
      }
      const keptIds = new Set(kept.map((entry) => entry.id));
      const entryOf = new Map(activeByFused.map((candidate) => [candidate.id, candidate]));
      const order = activeShownCut
        .map((entry) => entryOf.get(entry.id))
        .filter((candidate): candidate is RankedRecallCandidate => candidate !== undefined);
      const restKept = activeByFused.filter((candidate) => keptIds.has(candidate.id) && !activeShownCutIds.has(candidate.id));
      const orderedKept = [...order, ...restKept];
      let next = 0;
      return activeByFused.map((candidate) => (keptIds.has(candidate.id) && next < orderedKept.length ? orderedKept[next++] : candidate));
    };

    let activeShownReserved = shownReserved;
    let ranked = buildRankedPool(validPool, shownCut, shownReservedIds);

    let finalHybridScored = [...shownCut, ...shownReserved].map((entry) => entry.trace);
    const effectiveNeighborCfg =
      options.neighborExpansion !== undefined
        ? options.neighborExpansion
        : settings.neighborExpansion;
    if (effectiveNeighborCfg && safeTopK > 0) {
      const knownPoolById = new Map<string, ScoredMemoryTrace>();
      for (const entry of validPool) {
        if (!shownSupplied.has(entry.id)) {
          knownPoolById.set(entry.id, entry.trace);
        }
      }
      const maxExpandedCap = Math.max(safeTopK, finalHybridScored.length);
      const expanded = await expandExchangeNeighbors(
        finalHybridScored,
        maxExpandedCap,
        effectiveNeighborCfg,
        store,
        input.mood,
        {
          scopes: legQuery.scopes,
          includeSuperseded,
          types: legQuery.types,
          minConfidence: legQuery.minConfidence,
          after: legQuery.after,
          before: legQuery.before,
          usableFor: legQuery.usableFor,
          now,
          neutralMood: options.neutralMood,
          scoringWeights: options.scoringWeights,
          relationshipSalience: options.relationshipSalience,
          excludeSeedIds: shownSupplied,
          protectedIds: shownReservedIds,
          isDuplicateOrExcluded: (neighbor, currentWorking) => {
            if (duplicateOf.has(neighbor.id)) return true;
            const neighborTokens = dedupeTokens(neighbor.content);
            return currentWorking.some((existing) =>
              nearDuplicate(neighborTokens, dedupeTokens(existing.content), c.nearDuplicate),
            );
          },
        },
        knownPoolById,
      );

      // Revalidate retained store-backed seeds, expanded neighbors, ranked pool, duplicateOf, and reserve IDs
      // after neighbor loading completes so concurrent deletions, edits, supersessions, or scope moves never leak.
      const postExpandIds = new Set<string>(storedPoolIds);
      for (const trace of expanded.traces) {
        if (!shownSupplied.has(trace.id)) {
          postExpandIds.add(trace.id);
        }
      }
      const postVerify = await verifyRecallOutputs(
        store,
        graphRag,
        [...postExpandIds],
        hybridGraphRagOnlyIds,
        graphRagRes?.contextItems,
        hybridEligibility,
      );
      const postEntryValid = (entry: { id: string; trace: MemoryTrace }): boolean =>
        shownSupplied.has(entry.id) || postVerify.isCandidateValid(entry.trace);

      finalHybridScored = expanded.traces.filter(
        (trace) => shownSupplied.has(trace.id) || postVerify.isCandidateValid(trace),
      );
      const finalHybridIds = new Set(finalHybridScored.map((trace) => trace.id));
      const postShownCut = shownCut.filter(postEntryValid);
      const postShownCutIds = new Set(postShownCut.map((entry) => entry.id));
      activeShownReserved = shownReserved.filter(
        (entry) =>
          postEntryValid(entry) &&
          !postShownCutIds.has(entry.id) &&
          finalHybridIds.has(entry.id),
      );
      const postShownReservedIds = new Set(activeShownReserved.map((entry) => entry.id));
      const postValidPool = pool.filter(postEntryValid);
      ranked = buildRankedPool(postValidPool, postShownCut, postShownReservedIds);
    }
    const seedRelevanceHybrid = buildSeedRelevanceOrder(finalHybridScored);
    const orderedOutputHybrid = applyRecallOutputOrdering(
      finalHybridScored,
      options.orderOutput,
    );

    return {
      scored: orderedOutputHybrid,
      relevanceScored: finalHybridScored,
      seedRelevanceScored: seedRelevanceHybrid,
      reranker: reranked.record,
      ...(reranked.scores.size > 0 ? { rerankScores: Object.fromEntries(reranked.scores) } : {}),
      rerankMs: reranked.ms,
      partial: dense.partial,
      storeTimings: dense.storeTimings,
      legs: [
        legEntry(dense),
        legEntry(words),
        legEntry(recent),
        ...(graphRagRes ? [legEntry(graphRagRes)] : []),
        ...(supplied ? [{ leg: 'supplied' as const, ran: true, candidates: suppliedIds.length, ineligible: supplied.ineligible, ms: 0 }] : []),
      ],
      retrieval: 'hybrid',
      ranked,
      lexicalBackend: words.ran ? lexicalBackendOf(store, lexical) : 'none',
      timings: { legsMs, fuseMs, dedupeMs },
      reserve: { fired: asked, ids: activeShownReserved.map((entry) => entry.id) },
      // The supplied candidates the call shows or may show: those the dedupe kept.
      suppliedIds: kept.filter((entry) => shownSupplied.has(entry.id)).map((entry) => entry.id),
      ...(rejected ? { suppliedRejected: rejected } : {}),
      ...(graphRagContext.length > 0
        ? { graphRagContext, graphRagContextItems: graphRagItems, graphRagEligibility: hybridEligibility }
        : {}),
    };
  }
}

function buildSeedRelevanceOrder(expanded: readonly ScoredMemoryTrace[]): ScoredMemoryTrace[] {
  const seeds: ScoredMemoryTrace[] = [];
  const neighbors: ScoredMemoryTrace[] = [];
  for (const trace of expanded) {
    if (trace.expandedFrom) neighbors.push(trace);
    else seeds.push(trace);
  }
  if (neighbors.length === 0) return [...expanded];
  neighbors.sort((a, b) => b.retrievalScore - a.retrievalScore);
  return [...seeds, ...neighbors];
}
