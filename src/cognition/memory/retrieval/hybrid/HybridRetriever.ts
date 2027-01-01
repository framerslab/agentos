/**
 * @file HybridRetriever.ts
 * @description Hybrid BM25 + dense retrieval for memory-domain traces.
 * Dense side uses {@link MemoryStore} (preserves 6-signal cognitive
 * scoring). Sparse side uses a per-instance {@link BM25Index} over the raw
 * query with scope eligibility applied before the lexical top-K cutoff. RRF
 * merges by rank, sparse-only BM25 candidates are hydrated via a dedicated
 * quota and guaranteed reserve slots in the bounded rerank window, and
 * optional tiered reranking runs a pinned local cross-encoder first with
 * margin/question-gated escalation to HyDE, LLM rerank, and split refinement.
 *
 * @module agentos/memory/retrieval/hybrid/HybridRetriever
 */

import {
  BM25Index,
  type BM25Config,
  type BM25Result,
} from '../../../rag/search/BM25Index.js';
import {
  fuseRankedLists,
  reciprocalRankFusion,
  type RankedDoc,
} from './reciprocalRankFusion.js';
import type { MemoryStore } from '../store/MemoryStore.js';
import type { RerankerService } from '../../../rag/reranking/RerankerService.js';
import type { HydeRetriever } from '../../../rag/HydeRetriever.js';
import type {
  CognitiveRetrievalOptions,
  CognitiveRetrievalResult,
  MemoryScope,
  MemoryTrace,
  NeighborExpansionConfig,
  RecallOutputOrdering,
  ScoredMemoryTrace,
} from '../../core/types.js';
import type { PADState } from '../../core/config.js';
import type { ScoringWeights } from '../../core/decay/RetrievalPriorityScorer.js';
import { syntheticFactRetrievalId, type FactStore } from '../fact-graph/FactStore.js';
import type { Fact } from '../fact-graph/types.js';
import { PREDICATE_SCHEMA } from '../fact-graph/canonicalization.js';
import {
  RecallReranker,
  RERANK_DEFAULTS,
  type RecallRerankerDeps,
  type RerankSetting,
} from '../recall/rerank.js';
import {
  assertNeighborExpansionSetting,
  assertRecallConfig,
  rejectRecallOption,
} from '../recall/budget.js';
import { isMemoryQuestion } from '../recall/memoryQuestion.js';
import {
  applyRecallOutputOrdering,
  expandExchangeNeighbors,
  type NeighborExpansionDiagnostics,
} from '../expandNeighborTraces.js';

/**
 * Canonical pinned local cross-encoder preset for {@link HybridRetriever.createTiered}.
 * Uses the repository-wide pinned 40-char Hugging Face commit SHA for
 * `cross-encoder/ms-marco-MiniLM-L6-v2` with bounded candidate and latency caps.
 */
export const DEFAULT_LOCAL_RERANK_SETTING = Object.freeze({
  kind: 'local' as const,
  model: 'cross-encoder/ms-marco-MiniLM-L6-v2',
  revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a',
  timeoutMs: RERANK_DEFAULTS.localTimeoutMs,
  maxCandidates: RERANK_DEFAULTS.maxCandidates,
  maxSequenceLength: RERANK_DEFAULTS.localMaxSequenceLength,
});

/**
 * Gating, timeout caps, and candidate bounds for tiered hybrid retrieval.
 */
export interface HybridEscalationConfig {
  /**
   * Escalation mode:
   * - `'gated'`: Run raw dense + raw BM25 + local cross-encoder first; invoke
   *   HyDE, LLM rerank, and `refineAmbiguous` only on low top-5 RRF margin or
   *   memory-question match.
   * - `'always'`: Unconditional execution of attached HyDE, reranker, and
   *   split-on-ambiguous passes (legacy ablation mode).
   * - `'never'`: Fast path only; never invoke HyDE, LLM rerank, or split refinement.
   *
   * Default rule:
   * - `new HybridRetriever(opts)` with `opts.escalation === undefined` -> `'always'`
   * - `new HybridRetriever({ ..., escalation: { ... } })` -> `opts.escalation.mode ?? 'gated'`
   * - `HybridRetriever.createTiered(opts)` -> `opts.escalation?.mode ?? 'gated'`
   */
  mode?: 'gated' | 'always' | 'never';
  /** Normalized `(rrf[0] - rrf[min(4, len-1)]) / rrf[0]` below which top-5 is ambiguous. @default 0.15 */
  rrfTop5MarginThreshold?: number;
  /** Whether `isMemoryQuestion(query)` triggers gated escalation. @default true */
  escalateOnMemoryQuestion?: boolean;
  /** Optional custom memory-question predicate (defaults to `isMemoryQuestion`). */
  memoryQuestionPredicate?: (query: string) => boolean;
  /** Local cross-encoder confidence floor below which gated mode escalates to LLM rerank. @default 0.35 */
  localConfidenceFloor?: number;
  /** Hard timeout cap for HyDE hypothesis generation (ms). @default 3000 */
  hydeTimeoutMs?: number;
  /** Hard timeout cap for local cross-encoder rerank (ms). @default 1500 */
  localRerankTimeoutMs?: number;
  /** Hard timeout cap for LLM rerank escalation (ms). @default 10000 */
  llmRerankTimeoutMs?: number;
  /** Max candidates sent to any reranker pass. @default 20 */
  maxRerankCandidates?: number;
  /** Max bottom-fraction traces split in `refineAmbiguous`. @default 5 */
  maxSplitCandidates?: number;
}

/** Whether local cross-encoder reranking runs unconditionally or uses two-stage selective gating. */
export type HybridLocalRerankMode = 'always' | 'selective';

/** Thresholds for `localRerankMode: 'selective'` (zero-ONNX fast bypass + two-stage neural probe). */
export interface HybridSelectiveRerankConfig {
  /** Number of top `rerankWindow` candidates scored in the Stage-1 cross-encoder probe. @default 6 */
  probeTopN?: number;
  /** Minimum Stage-1 probe cross-encoder score required to stop without scoring remaining tail candidates. @default 0.92 */
  probeHighConfidence?: number;
  /** Minimum Stage-1 probe margin (`bestProbe - secondBestProbe`) required for early probe acceptance. @default 0.15 */
  probeMinMargin?: number;
  /** Minimum dense similarity drop `1 - sim(K) / sim(1)` required for zero-ONNX fast bypass. @default 0.28 */
  minSimilarityDrop?: number;
  /** Minimum top dense raw `similarityScore` required for zero-ONNX fast bypass. @default 0.72 */
  minTopSimilarity?: number;
  /** Skip ONNX when `rerankWindow.length <= recallTopK` (reranking only reorders within `topK`). @default false */
  skipWhenWindowFitsTopK?: boolean;
}

/**
 * Options for constructing a {@link HybridRetriever}.
 */
export interface HybridRetrieverOptions {
  memoryStore: MemoryStore;
  /** BM25 config (k1, b, optional tokenizer). Defaults match BM25Index. */
  bm25Config?: BM25Config;
  /**
   * Optional neural or LLM reranker service. Under `escalation.mode === 'always'`
   * runs unconditionally over the rerank window; under `'gated'` acts as the
   * escalated reranker when `llmRerankerService` is not separately supplied.
   */
  rerankerService?: RerankerService;
  /**
   * Optional HyDE retriever for dense query expansion. Generates a hypothetical
   * answer for dense vector lookup while BM25 and reranking always score against
   * the raw user query. Errors or timeouts fall back to raw retrieval.
   */
  hydeRetriever?: HydeRetriever;
  /**
   * Enable split-on-ambiguous rerank refinement. When set to a value in `(0, 1]`,
   * the bottom fraction of scored traces in the rerank window (capped by
   * `maxSplitCandidates` and half the rerank pass budget) are split at midpoint
   * sentence boundaries, rescored under the active scoring policy, and replaced
   * monotonically only when a half outscores the full trace.
   */
  splitAmbiguousThreshold?: number;
  /** Default dense weight in RRF. @default 0.7 */
  defaultDenseWeight?: number;
  /** Default sparse weight in RRF. @default 0.3 */
  defaultSparseWeight?: number;
  /** Default RRF constant. @default 60 */
  defaultRrfK?: number;
  /**
   * Optional {@link FactStore} of `(subject, predicate) -> Fact[]` tuples
   * extracted at ingest time. Matching facts are prepended as synthetic
   * `fact_graph` traces (`baseScore = 1.0`) ahead of reranking.
   */
  factStore?: FactStore;
  /**
   * Optional query classifier for {@link factStore}. Defaults to
   * {@link defaultKeywordFactGraphClassifier}.
   */
  factGraphQueryClassifier?: FactGraphQueryClassifier;
  /**
   * Hydrate sparse-only BM25 hits absent from the dense pool via dedicated
   * `sparseHydrateQuota` + `MemoryStore.loadTracesForRecall()` / `getTrace()` +
   * `scoreForRecall()`, reserving dedicated slots in the rerank window.
   * @default true
   */
  hydrateSparseOnly?: boolean;
  /**
   * Primary local cross-encoder reranker (`RecallReranker`).
   * - `false` / `undefined` (default on `new HybridRetriever(opts)`): spawns no ONNX worker.
   * - `{ kind: 'local', model, revision, ... }`: explicit pinned 40/64-char lowercase hex commit SHA.
   * - `RecallReranker`: pre-built caller-owned instance (not disposed by `HybridRetriever.dispose()`).
   */
  localRerank?: false | Extract<RerankSetting, { kind: 'local' }> | RecallReranker;
  /** Optional dependency overrides (`cacheDir`, `localFilesOnly`, or test `createProvider`) for owned `localRerank`. */
  localRerankDeps?: RecallRerankerDeps;
  /** Optional dedicated escalation LLM reranker (distinct from primary `localRerank`). */
  llmRerankerService?: RerankerService;
  /** Gating, timeout caps, and candidate bounds for fast vs. escalated stages. */
  escalation?: HybridEscalationConfig;
  /**
   * Base score used when blending reranker output (`(1 - rerankWeight) * baseScore + rerankWeight * neural`).
   * Defaults to `'cognitive'` when effective `escalation.mode === 'always'`,
   * and `'rrf-normalized'` when effective `escalation.mode === 'gated' | 'never'`.
   */
  rerankBlendBase?: 'rrf-normalized' | 'cognitive';
  /**
   * Weight in `[0, 1]` given to the neural/LLM reranker score when blending `(1 - w) * baseScore + w * neural`.
   * @default 0.3
   */
  rerankWeight?: number;
  /**
   * Local cross-encoder execution policy (`'always'` scores the full rerank window; `'selective'`
   * applies zero-ONNX similarity-drop bypass and a two-stage `probeTopN` cross-encoder probe).
   * @default 'always'
   */
  localRerankMode?: HybridLocalRerankMode;
  /** Tuning parameters for `localRerankMode: 'selective'`. */
  selectiveRerank?: HybridSelectiveRerankConfig;
  /**
   * Optional post-rerank adjacent exchange neighbor expansion (`prevTraceId` / `nextTraceId`).
   * Off when omitted or `false`.
   */
  neighborExpansion?: false | NeighborExpansionConfig;
  /** Default output ordering applied to the final `recallTopK` set. @default 'relevance' */
  orderOutput?: RecallOutputOrdering;
}

/** Options accepted by {@link HybridRetriever.createTiered}. */
export type HybridCreateTieredOptions = Omit<
  HybridRetrieverOptions,
  'localRerank' | 'escalation'
> & {
  localRerank?: HybridRetrieverOptions['localRerank'];
  escalation?: HybridEscalationConfig;
};

/** Return type of a fact-graph query classifier. */
export interface FactGraphClassification {
  isTemporalQuestion: boolean;
  extractedSubjectPredicates: Array<{ subject: string; predicate: string }>;
}

export type FactGraphQueryClassifier = (query: string) => FactGraphClassification;

/**
 * Per-call options for {@link HybridRetriever.retrieve}.
 */
export interface HybridRetrieveOptions {
  /** Final truncation after merge + rerank. @default 10 */
  recallTopK?: number;
  /** Over-fetch multiplier for each side before merge. @default 3 */
  overFetchMultiplier?: number;
  denseWeight?: number;
  sparseWeight?: number;
  rrfK?: number;
  /** Clock timestamp (Unix ms) forwarded to cognitive scoring (`scoreForRecall`) and dense `query`. */
  at?: number;
  /**
   * Include traces stamped with `supersededBy`. When omitted, automatically
   * resolves to `isHistoricalPriorQuery(query)`.
   */
  includeSuperseded?: boolean;
  /** Optional 6-signal retrieval weight overrides forwarded to dense `query` and sparse `scoreForRecall`. */
  scoringWeights?: Partial<ScoringWeights>;
  /**
   * Disable emotional congruence bias during cognitive scoring. When omitted,
   * defaults to `true` when `mood.valence === 0 && mood.arousal === 0 && mood.dominance === 0`.
   */
  neutralMood?: boolean;
  /**
   * Normalize unreranked `retrievalScore` values against the highest-ranked returned
   * RRF candidate in `[0, 1]` (monotonically non-increasing) so sparse-only BM25 hits
   * are not starved by `vectorSimilarity = 0` downstream score floors.
   * When `false` (default), `retrievalScore` preserves each trace's 6-signal cognitive
   * score untouched while `rrfScore` records the normalized `[0, 1]` RRF score.
   * @default false
   */
  normalizeUnrerankedScores?: boolean;
  /** Per-call override in `[0, 1]` for neural reranker blend weight (`(1 - w) * baseScore + w * neural`). */
  rerankWeight?: number;
  /** Per-call override for local cross-encoder mode (`'always' | 'selective'`). */
  localRerankMode?: HybridLocalRerankMode;
  /** Per-call override for two-stage selective rerank thresholds. */
  selectiveRerank?: HybridSelectiveRerankConfig;
  /** Per-call override for post-rerank adjacent exchange neighbor expansion (`false` disables). */
  neighborExpansion?: false | NeighborExpansionConfig;
  /**
   * Ordering applied to the final `recallTopK` traces (`'relevance'` or `'chronological'`).
   * @default 'relevance'
   */
  orderOutput?: RecallOutputOrdering;
  /** Optional speaker identifier used to resolve speaker-namespaced fact-graph subjects (`user:<turnUserId>`). */
  turnUserId?: string;
  /** Optional filing subject used to resolve filing-namespaced fact-graph subjects (`filing:<kind>:<id>`). */
  filing?: {
    subject: {
      kind: string;
      id: string;
    };
  };
}

/** Diagnostics reported for sparse-only BM25 hydration and reserve placement. */
export interface HybridSparseHydrationDiagnostics {
  sparseOnlyCount: number;
  hydratedCount: number;
  skippedCount: number;
  reservedInRerank: number;
  hydrationMs: number;
}

/** Outcome status of the primary local cross-encoder pass on a query. */
export type HybridLocalRerankStatus =
  | 'applied'
  | 'skipped-selective'
  | 'loading'
  | 'unavailable'
  | 'timeout'
  | 'backoff'
  | 'error'
  | 'none';

/** Diagnostics reported for tiered gating and stage escalation. */
export interface HybridEscalationDiagnostics {
  mode: 'gated' | 'always' | 'never';
  top5RrfMargin: number;
  memoryQuestion: boolean;
  hydeFired: boolean;
  localRerankStatus: HybridLocalRerankStatus;
  localRerankMode?: HybridLocalRerankMode;
  localRerankProbeAccepted?: boolean;
  localRerankCandidatesScored?: number;
  llmRerankFired: boolean;
  splitFired: boolean;
}

/** Diagnostics reported for local cross-encoder execution and worker pool stage telemetry. */
export interface HybridLocalRerankDiagnostics {
  status: HybridLocalRerankStatus;
  mode: HybridLocalRerankMode;
  candidatesScored: number;
  probeScored?: number;
  providerMetrics?: Record<string, unknown>;
  queueMs?: number;
  tokenizeMs?: number;
  inferenceMs?: number;
  ipcMs?: number;
  forwardPasses?: number;
  pairsScored?: number;
  workerRssBytes?: number;
}

/** Named alias for base cognitive retrieval diagnostics so interfaces can extend it cleanly. */
export type BaseCognitiveRetrievalDiagnostics = NonNullable<
  CognitiveRetrievalResult['diagnostics']
>;

/** Extended diagnostics emitted by {@link HybridRetriever.retrieve}. */
export interface HybridRetrievalDiagnostics extends BaseCognitiveRetrievalDiagnostics {
  sparseHydration?: HybridSparseHydrationDiagnostics;
  escalation?: HybridEscalationDiagnostics;
  localRerank?: HybridLocalRerankDiagnostics;
  neighborExpansion?: NeighborExpansionDiagnostics;
}

/** Retrieval result returned by {@link HybridRetriever.retrieve}, assignable to {@link CognitiveRetrievalResult}. */
export interface HybridRetrievalResult extends CognitiveRetrievalResult {
  diagnostics: HybridRetrievalDiagnostics;
}

interface ResolvedEscalationConfig {
  mode: 'gated' | 'always' | 'never';
  rrfTop5MarginThreshold: number;
  escalateOnMemoryQuestion: boolean;
  memoryQuestionPredicate: (query: string) => boolean;
  localConfidenceFloor: number;
  hydeTimeoutMs: number;
  localRerankTimeoutMs: number;
  llmRerankTimeoutMs: number;
  maxRerankCandidates: number;
  maxSplitCandidates: number;
}

interface StoreLookupAccess {
  loadTracesForRecall?: (
    ids: readonly string[],
  ) => Promise<{ traces: Map<string, MemoryTrace>; unread: number }>;
  getTrace?: (id: string) => MemoryTrace | undefined;
  isDeleted?: (id: string) => boolean;
  scoreForRecall?: (
    traces: readonly MemoryTrace[],
    currentMood: PADState,
    opts?: {
      now?: number;
      neutralMood?: boolean;
      scoringWeights?: Partial<ScoringWeights>;
    },
  ) => ScoredMemoryTrace[];
}

interface BoundedServiceRerankResult {
  scores: Map<string, number>;
  providerId?: string;
}

/**
 * Normalized relative margin between rank 1 and rank `min(5, len)` in an RRF list:
 * `(rrf[0] - rrf[min(4, len - 1)]) / rrf[0]`. Returns `0` when fewer than 2 items exist.
 */
export function computeTop5RrfMargin(
  merged: ReadonlyArray<{ score: number }>,
): number {
  if (merged.length < 2) return 0;
  const top = merged[0].score;
  if (!(top > 0)) return 0;
  const anchor = merged[Math.min(4, merged.length - 1)].score;
  return Math.max(0, (top - anchor) / top);
}

const CURRENT_STATE_SINGLE_WORDS = new Set(['latest', 'currently', 'nowadays']);
const HISTORICAL_PRIOR_SINGLE_WORDS = new Set([
  'previously',
  'formerly',
  'originally',
  'initially',
]);
const HISTORICAL_EARLIER_VERBS = new Set([
  'did',
  'was',
  'were',
  'lived',
  'worked',
  'preferred',
]);
const BEFORE_PRIOR_STATE_CUES = new Set([
  'did',
  'was',
  'were',
  'had',
  'used',
  'lived',
  'worked',
  'studied',
  'moved',
  'stayed',
  'married',
  'called',
  'named',
  'preferred',
  'liked',
  'owned',
  'drove',
  'believed',
  'decided',
  'prior',
  'previous',
  'previously',
  'formerly',
  'originally',
  'initially',
  'earlier',
  'first',
  'former',
  'old',
]);

/** Extract lowercase ASCII alphanumeric word tokens in linear O(n) time without regular expressions. */
function extractLowerWords(text: string): string[] {
  const words: string[] = [];
  if (!text) return words;
  const lower = text.toLowerCase();
  let start = -1;
  for (let i = 0; i < lower.length; i++) {
    const code = lower.charCodeAt(i);
    const isWordChar =
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 95;
    if (isWordChar) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      words.push(lower.slice(start, i));
      start = -1;
    }
  }
  if (start !== -1) {
    words.push(lower.slice(start));
  }
  return words;
}

/**
 * Deterministic linear-time `O(n)` check for historical prior-state questions that
 * need superseded traces included (`includeSuperseded: true`), excluding current-state phrasings.
 */
export function isHistoricalPriorQuery(query: string): boolean {
  const words = extractLowerWords(query);
  const len = words.length;
  if (len === 0) return false;

  for (let i = 0; i < len; i++) {
    const w = words[i];
    if (CURRENT_STATE_SINGLE_WORDS.has(w)) return false;
    if (i + 1 < len) {
      const next = words[i + 1];
      if ((w === 'most' && next === 'recent') || (w === 'right' && next === 'now')) {
        return false;
      }
    }
  }

  let hasPriorStateCue = false;
  for (let i = 0; i < len; i++) {
    if (BEFORE_PRIOR_STATE_CUES.has(words[i])) {
      hasPriorStateCue = true;
      break;
    }
  }

  for (let i = 0; i < len; i++) {
    const w = words[i];
    if (HISTORICAL_PRIOR_SINGLE_WORDS.has(w)) return true;
    if (w === 'before' && hasPriorStateCue) return true;
    if (i + 1 < len) {
      const next = words[i + 1];
      if (
        (w === 'used' && next === 'to') ||
        (w === 'changed' && next === 'from') ||
        (w === 'history' && next === 'of') ||
        (w === 'prior' && next === 'to') ||
        (w === 'earlier' && HISTORICAL_EARLIER_VERBS.has(next))
      ) {
        return true;
      }
    }
    if (
      i + 3 < len &&
      w === 'what' &&
      words[i + 1] === 'was' &&
      words[i + 2] === 'my' &&
      words[i + 3] === 'first'
    ) {
      return true;
    }
    if (i + 3 < len && w === 'where' && words[i + 1] === 'did' && words[i + 2] === 'i') {
      if (words.indexOf('first', i + 3) !== -1) {
        return true;
      }
    }
  }
  return false;
}

function isTraceSuperseded(trace: MemoryTrace): boolean {
  const supersededBy = (trace as MemoryTrace & { supersededBy?: unknown }).supersededBy;
  return typeof supersededBy === 'string' && supersededBy.length > 0;
}

function isEligibleTraceForScope(
  trace: MemoryTrace,
  scope: { scope: MemoryScope; scopeId: string },
  includeSuperseded: boolean,
): boolean {
  return (
    Boolean(trace.isActive) &&
    trace.scope === scope.scope &&
    trace.scopeId === scope.scopeId &&
    (includeSuperseded || !isTraceSuperseded(trace))
  );
}

function isSupportedRerankScore(score: unknown): score is number {
  return typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1;
}

function assertValidRerankWeight(weight: number | undefined, where: string): void {
  if (weight === undefined) return;
  if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) {
    rejectRecallOption(
      'rerankWeight',
      'invalid_value',
      `${where}: rerankWeight must be a finite number in [0, 1].`,
    );
  }
}

function assertValidLocalRerankMode(mode: unknown, where: string): void {
  if (mode === undefined) return;
  if (mode !== 'always' && mode !== 'selective') {
    rejectRecallOption(
      'localRerankMode',
      'invalid_value',
      `${where}: localRerankMode must be 'always' or 'selective'.`,
    );
  }
}

const SUMMED_PROVIDER_METRIC_KEYS = [
  'queueMs',
  'tokenizeMs',
  'inferenceMs',
  'ipcMs',
  'forwardPasses',
  'pairsScored',
] as const;

function mergeLocalProviderMetrics(
  first?: Record<string, unknown>,
  second?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!first && !second) return undefined;
  if (!first) return { ...second };
  if (!second) return { ...first };
  const merged: Record<string, unknown> = { ...first, ...second };
  for (const key of SUMMED_PROVIDER_METRIC_KEYS) {
    const a = first[key];
    const b = second[key];
    if (typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b)) {
      merged[key] = Math.round((a + b) * 100) / 100;
    } else if (typeof a === 'number' && Number.isFinite(a)) {
      merged[key] = a;
    }
  }
  const rssA = first.workerRssBytes;
  const rssB = second.workerRssBytes;
  if (
    typeof rssA === 'number' &&
    Number.isFinite(rssA) &&
    typeof rssB === 'number' &&
    Number.isFinite(rssB)
  ) {
    merged.workerRssBytes = Math.max(rssA, rssB);
  } else if (typeof rssA === 'number' && Number.isFinite(rssA)) {
    merged.workerRssBytes = rssA;
  }
  return merged;
}

function extractNumericMetricFields(
  metrics?: Record<string, unknown>,
): Partial<
  Pick<
    HybridLocalRerankDiagnostics,
    | 'queueMs'
    | 'tokenizeMs'
    | 'inferenceMs'
    | 'ipcMs'
    | 'forwardPasses'
    | 'pairsScored'
    | 'workerRssBytes'
  >
> {
  if (!metrics) return {};
  const out: Record<string, number> = {};
  for (const key of [...SUMMED_PROVIDER_METRIC_KEYS, 'workerRssBytes'] as const) {
    const v = metrics[key];
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[key] = v;
    }
  }
  return out;
}

function collectValidRerankScores(
  entries: Iterable<readonly [string, unknown]>,
  submittedIds: ReadonlySet<string>,
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const [id, rawScore] of entries) {
    if (!submittedIds.has(id)) continue;
    if (!isSupportedRerankScore(rawScore)) continue;
    scores.set(id, rawScore);
  }
  return scores;
}

function cloneScoredTrace(trace: ScoredMemoryTrace): ScoredMemoryTrace {
  return {
    ...trace,
    ...(trace.rrfScore !== undefined ? { rrfScore: trace.rrfScore } : {}),
    scoreBreakdown: { ...trace.scoreBreakdown },
  };
}

function synthesizeScoredTrace(trace: MemoryTrace, fallbackScore: number): ScoredMemoryTrace {
  const existing = trace as Partial<ScoredMemoryTrace>;
  const score =
    typeof existing.retrievalScore === 'number' && Number.isFinite(existing.retrievalScore)
      ? existing.retrievalScore
      : fallbackScore;
  return {
    ...trace,
    retrievalScore: score,
    scoreBreakdown: existing.scoreBreakdown
      ? { ...existing.scoreBreakdown }
      : {
          strengthScore: 0,
          similarityScore: score,
          recencyScore: 0,
          emotionalCongruenceScore: 0,
          graphActivationScore: 0,
          importanceScore: 0,
        },
  };
}

async function raceWithTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => undefined);
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`HybridRetriever: stage timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Hybrid BM25 + dense retriever with sparse-only hydration and optional tiered
 * local cross-encoder + gated LLM escalation.
 */
export class HybridRetriever {
  readonly bm25: BM25Index;

  private readonly memoryStore: MemoryStore;
  private readonly rerankerService?: RerankerService;
  private readonly llmRerankerService?: RerankerService;
  private readonly localReranker?: RecallReranker;
  private readonly ownsLocalReranker: boolean;
  private readonly hydeRetriever?: HydeRetriever;
  private readonly splitAmbiguousThreshold?: number;
  private readonly defaultDenseWeight: number;
  private readonly defaultSparseWeight: number;
  private readonly defaultRrfK: number;
  private readonly factStore?: FactStore;
  private readonly factGraphQueryClassifier: FactGraphQueryClassifier;
  private readonly hydrateSparseOnly: boolean;
  private readonly escalation: ResolvedEscalationConfig;
  private readonly rerankBlendBase: 'rrf-normalized' | 'cognitive';
  private readonly defaultRerankWeight: number;
  private readonly defaultLocalRerankMode: HybridLocalRerankMode;
  private readonly defaultSelectiveRerank?: HybridSelectiveRerankConfig;
  private readonly defaultNeighborExpansion?: false | NeighborExpansionConfig;
  private readonly defaultOrderOutput: RecallOutputOrdering;

  /**
   * Construct a tiered {@link HybridRetriever} wired with the pinned local
   * `cross-encoder/ms-marco-MiniLM-L6-v2` cross-encoder, `escalation.mode: 'gated'`,
   * `rerankBlendBase: 'rrf-normalized'`, and automatic background model warm-up (`start()`).
   */
  static createTiered(opts: HybridCreateTieredOptions): HybridRetriever {
    const defaultLocalSetting: Extract<RerankSetting, { kind: 'local' }> = {
      ...DEFAULT_LOCAL_RERANK_SETTING,
      ...(opts.escalation?.localRerankTimeoutMs !== undefined
        ? { timeoutMs: opts.escalation.localRerankTimeoutMs }
        : {}),
      ...(opts.escalation?.maxRerankCandidates !== undefined
        ? { maxCandidates: opts.escalation.maxRerankCandidates }
        : {}),
    };
    const retriever = new HybridRetriever({
      ...opts,
      localRerank: opts.localRerank === undefined ? defaultLocalSetting : opts.localRerank,
      escalation: {
        ...opts.escalation,
        mode: opts.escalation?.mode ?? 'gated',
      },
    });
    retriever.start();
    return retriever;
  }

  constructor(opts: HybridRetrieverOptions) {
    this.memoryStore = opts.memoryStore;
    this.bm25 = new BM25Index(opts.bm25Config);
    this.rerankerService = opts.rerankerService;
    this.llmRerankerService = opts.llmRerankerService;
    this.hydeRetriever = opts.hydeRetriever;
    this.splitAmbiguousThreshold = opts.splitAmbiguousThreshold;
    this.defaultDenseWeight = opts.defaultDenseWeight ?? 0.7;
    this.defaultSparseWeight = opts.defaultSparseWeight ?? 0.3;
    this.defaultRrfK = opts.defaultRrfK ?? 60;
    this.factStore = opts.factStore;
    this.factGraphQueryClassifier =
      opts.factGraphQueryClassifier ?? defaultKeywordFactGraphClassifier;
    this.hydrateSparseOnly = opts.hydrateSparseOnly ?? true;

    const effectiveMode: 'gated' | 'always' | 'never' =
      opts.escalation === undefined ? 'always' : (opts.escalation.mode ?? 'gated');

    this.escalation = {
      mode: effectiveMode,
      rrfTop5MarginThreshold: opts.escalation?.rrfTop5MarginThreshold ?? 0.15,
      escalateOnMemoryQuestion: opts.escalation?.escalateOnMemoryQuestion ?? true,
      memoryQuestionPredicate: opts.escalation?.memoryQuestionPredicate ?? isMemoryQuestion,
      localConfidenceFloor: opts.escalation?.localConfidenceFloor ?? 0.35,
      hydeTimeoutMs: opts.escalation?.hydeTimeoutMs ?? 3000,
      localRerankTimeoutMs:
        opts.escalation?.localRerankTimeoutMs ?? RERANK_DEFAULTS.localTimeoutMs,
      llmRerankTimeoutMs:
        opts.escalation?.llmRerankTimeoutMs ?? RERANK_DEFAULTS.llmTimeoutMs,
      maxRerankCandidates:
        opts.escalation?.maxRerankCandidates ?? RERANK_DEFAULTS.maxCandidates,
      maxSplitCandidates: opts.escalation?.maxSplitCandidates ?? 5,
    };

    this.rerankBlendBase =
      opts.rerankBlendBase ?? (effectiveMode === 'always' ? 'cognitive' : 'rrf-normalized');
    assertValidRerankWeight(opts.rerankWeight, 'HybridRetriever');
    assertValidLocalRerankMode(opts.localRerankMode, 'HybridRetriever');
    assertNeighborExpansionSetting(opts.neighborExpansion, 'HybridRetriever');
    this.defaultRerankWeight = opts.rerankWeight ?? RERANK_DEFAULTS.blendRerank;
    this.defaultLocalRerankMode = opts.localRerankMode ?? 'always';
    this.defaultSelectiveRerank = opts.selectiveRerank;
    this.defaultNeighborExpansion = opts.neighborExpansion;
    this.defaultOrderOutput = opts.orderOutput ?? 'relevance';

    if (opts.localRerank === undefined || opts.localRerank === false) {
      this.localReranker = undefined;
      this.ownsLocalReranker = false;
    } else if (opts.localRerank instanceof RecallReranker) {
      if (opts.localRerank.kind !== 'local') {
        rejectRecallOption(
          'rerank',
          'invalid_value',
          "HybridRetriever: localRerank RecallReranker instance must have kind 'local'; pass LLM rerankers via llmRerankerService or rerankerService.",
        );
      }
      this.localReranker = opts.localRerank;
      this.ownsLocalReranker = false;
    } else {
      const rawLocal = opts.localRerank as unknown as Record<string, unknown>;
      if (
        typeof rawLocal !== 'object' ||
        rawLocal === null ||
        Array.isArray(rawLocal) ||
        rawLocal.kind !== 'local'
      ) {
        rejectRecallOption(
          'rerank',
          'invalid_value',
          "HybridRetriever: localRerank must be false, a RecallReranker instance, or { kind: 'local', model, revision }.",
        );
      }
      // Validate caller-supplied fields first so invalid values (such as timeoutMs <= 0) throw immediately.
      assertRecallConfig({ rerank: opts.localRerank }, 'HybridRetriever');
      const resolvedLocal: Extract<RerankSetting, { kind: 'local' }> = {
        ...opts.localRerank,
        timeoutMs:
          opts.localRerank.timeoutMs !== undefined
            ? Math.min(opts.localRerank.timeoutMs, this.escalation.localRerankTimeoutMs)
            : this.escalation.localRerankTimeoutMs,
        maxCandidates:
          opts.localRerank.maxCandidates !== undefined
            ? Math.min(opts.localRerank.maxCandidates, this.escalation.maxRerankCandidates)
            : this.escalation.maxRerankCandidates,
      };
      assertRecallConfig({ rerank: resolvedLocal }, 'HybridRetriever');
      this.localReranker = new RecallReranker(resolvedLocal, opts.localRerankDeps);
      this.ownsLocalReranker = true;
    }
  }

  /** Begin background warm-up of the local cross-encoder if configured (idempotent). */
  start(): void {
    this.localReranker?.start();
  }

  /** Resolves once any configured local cross-encoder warm-up settles (first worker ready). */
  ready(): Promise<void> {
    return this.localReranker?.ready() ?? Promise.resolve();
  }

  /** Resolves once every worker in a configured multi-worker local cross-encoder pool settles. */
  allReady(): Promise<void> {
    return this.localReranker?.allReady() ?? Promise.resolve();
  }

  /** Dispose any local cross-encoder worker owned by this retriever (never disposes caller-injected instances). */
  async dispose(): Promise<void> {
    if (this.ownsLocalReranker && this.localReranker) {
      await this.localReranker.dispose();
    }
  }

  async retrieve(
    query: string,
    mood: PADState,
    scope: { scope: MemoryScope; scopeId: string },
    options: HybridRetrieveOptions = {},
  ): Promise<HybridRetrievalResult> {
    const startTime = Date.now();
    assertValidRerankWeight(options.rerankWeight, 'HybridRetriever.retrieve');
    assertValidLocalRerankMode(options.localRerankMode, 'HybridRetriever.retrieve');
    if (options.neighborExpansion !== undefined) {
      assertNeighborExpansionSetting(options.neighborExpansion, 'HybridRetriever.retrieve');
    }
    const recallTopK = options.recallTopK ?? 10;
    const overFetchMultiplier = options.overFetchMultiplier ?? 3;
    const overFetchTopK = recallTopK * overFetchMultiplier;
    const wDense = options.denseWeight ?? this.defaultDenseWeight;
    const wSparse = options.sparseWeight ?? this.defaultSparseWeight;
    const rrfK = options.rrfK ?? this.defaultRrfK;
    const wRerank = options.rerankWeight ?? this.defaultRerankWeight;
    const wBase = 1 - wRerank;
    const effectiveLocalMode: HybridLocalRerankMode =
      options.localRerankMode ?? this.defaultLocalRerankMode;
    const selectiveCfg: HybridSelectiveRerankConfig = {
      ...(this.defaultSelectiveRerank ?? {}),
      ...(options.selectiveRerank ?? {}),
    };
    const effectiveNeighborExpansion =
      options.neighborExpansion !== undefined
        ? options.neighborExpansion
        : this.defaultNeighborExpansion;
    const effectiveOrderOutput: RecallOutputOrdering =
      options.orderOutput ?? this.defaultOrderOutput;
    const includeSuperseded = options.includeSuperseded ?? isHistoricalPriorQuery(query);
    const effectiveMode = this.escalation.mode;

    const stageIds: {
      dense: string[];
      sparse: string[];
      merged: string[];
      reranked: string[];
      final: string[];
    } = { dense: [], sparse: [], merged: [], reranked: [], final: [] };

    const escalations: string[] = [];

    // Step 1: Raw fast retrieval (0 LLM calls). BM25 always runs on the raw query.
    const factGraphTraces = this.factStore
      ? this.buildFactGraphTraces(query, scope, options)
      : [];

    const resolvedNeutralMood =
      options.neutralMood ??
      (mood.valence === 0 && mood.arousal === 0 && mood.dominance === 0);

    const denseQueryOpts: CognitiveRetrievalOptions & { includeSuperseded?: boolean } = {
      topK: overFetchTopK,
      scopes: [scope],
      neutralMood: resolvedNeutralMood,
      ...(options.scoringWeights !== undefined
        ? { scoringWeights: options.scoringWeights }
        : {}),
      ...(options.at !== undefined ? { at: options.at } : {}),
      ...(options.includeSuperseded !== undefined || includeSuperseded
        ? { includeSuperseded }
        : {}),
    };

    const rawDenseResult = await this.memoryStore.query(
      query,
      mood,
      denseQueryOpts,
      { deferMechanisms: true },
    );
    const { scored: rawDenseFetched, timings: denseTimings } = rawDenseResult;
    const completeRawRetrieval = rawDenseResult.completeRetrieval;
    const rawDenseScored = rawDenseFetched.filter(
      (t) => includeSuperseded || !isTraceSuperseded(t),
    );
    let totalVectorSearchMs = denseTimings.vectorSearchMs;
    let totalScoringMs = denseTimings.scoringMs;

    stageIds.dense = rawDenseScored.map((t) => t.id);

    const denseById = new Map<string, ScoredMemoryTrace>(
      rawDenseScored.map((t) => [t.id, cloneScoredTrace(t)]),
    );

    // Filter BM25 results by scope/liveness eligibility BEFORE applying `overFetchTopK` cutoff
    // so wrong-scope lexical matches cannot crowd out in-scope hits at rank > overFetchTopK.
    const sparseResults = await this.searchScopedBm25(
      query,
      overFetchTopK,
      scope,
      includeSuperseded,
      denseById,
    );
    stageIds.sparse = sparseResults.map((r) => r.id);
    const isSparseEmpty = sparseResults.length === 0;
    if (isSparseEmpty) {
      escalations.push('hybrid-retriever:sparse-empty');
    }

    const denseRankedRaw: RankedDoc[] = rawDenseScored.map((t, i) => ({ id: t.id, rank: i + 1 }));
    const sparseRanked: RankedDoc[] = sparseResults.map((r, i) => ({ id: r.id, rank: i + 1 }));
    const sparseRankById = new Map<string, number>();
    for (let i = 0; i < sparseResults.length; i++) {
      const id = sparseResults[i].id;
      if (!sparseRankById.has(id)) {
        sparseRankById.set(id, i + 1);
      }
    }

    let merged: Array<{ id: string; score: number }> = isSparseEmpty
      ? fuseRankedLists([{ ranked: denseRankedRaw, weight: wDense }], { k: rrfK })
      : reciprocalRankFusion(denseRankedRaw, sparseRanked, {
          denseWeight: wDense,
          sparseWeight: wSparse,
          k: rrfK,
        });

    const top5RrfMargin = computeTop5RrfMargin(merged);
    let memoryQ = false;
    try {
      memoryQ = Boolean(this.escalation.memoryQuestionPredicate(query));
    } catch {
      memoryQ = false;
    }
    const lowMargin =
      merged.length < 2 || top5RrfMargin < this.escalation.rrfTop5MarginThreshold;
    const memoryQuestionTriggered = this.escalation.escalateOnMemoryQuestion && memoryQ;
    const gateFired = lowMargin || memoryQuestionTriggered;

    // Step 2: Gated HyDE dense expansion BEFORE sparse hydration and rerank window selection.
    let hypothesisDiagnostic: string | undefined;
    let hydeFired = false;
    let hydeScoredCount = 0;
    if (
      this.hydeRetriever &&
      (effectiveMode === 'always' || (effectiveMode === 'gated' && gateFired))
    ) {
      try {
        const hypo = await raceWithTimeout(
          this.hydeRetriever.generateHypothesis(query),
          this.escalation.hydeTimeoutMs,
        );
        const trimmed = hypo?.hypothesis?.trim();
        if (trimmed && trimmed.length > 0) {
          hydeFired = true;
          hypothesisDiagnostic = hypo.hypothesis.slice(0, 120);
          const { scored: hydeFetched, timings: hydeTimings } = await this.memoryStore.query(
            hypo.hypothesis,
            mood,
            denseQueryOpts,
            { deferMechanisms: true },
          );
          totalVectorSearchMs += hydeTimings.vectorSearchMs;
          totalScoringMs += hydeTimings.scoringMs;
          const hydeDenseScored = hydeFetched.filter(
            (t) => includeSuperseded || !isTraceSuperseded(t),
          );
          hydeScoredCount = hydeDenseScored.length;
          const seenDenseStage = new Set(stageIds.dense);
          for (const t of hydeDenseScored) {
            const existing = denseById.get(t.id);
            if (!existing || t.retrievalScore > existing.retrievalScore) {
              denseById.set(t.id, cloneScoredTrace(t));
            }
            if (!seenDenseStage.has(t.id)) {
              seenDenseStage.add(t.id);
              stageIds.dense.push(t.id);
            }
          }
          if (hydeDenseScored.length > 0) {
            const denseRankedHyde: RankedDoc[] = hydeDenseScored.map((t, i) => ({
              id: t.id,
              rank: i + 1,
            }));
            // Preserve caller's resolved wDense : wSparse ratio across raw dense, HyDE dense, and BM25.
            merged = isSparseEmpty
              ? fuseRankedLists(
                  [
                    { ranked: denseRankedRaw, weight: wDense * 0.6 },
                    { ranked: denseRankedHyde, weight: wDense * 0.4 },
                  ],
                  { k: rrfK },
                )
              : fuseRankedLists(
                  [
                    { ranked: denseRankedRaw, weight: wDense * 0.625 },
                    { ranked: denseRankedHyde, weight: wDense * 0.375 },
                    { ranked: sparseRanked, weight: wSparse },
                  ],
                  { k: rrfK },
                );
          }
        }
      } catch {
        // HyDE timeout or generation failure is non-critical: keep raw retrieval fusion.
      }
    }
    stageIds.merged = merged.map((m) => m.id);

    // Step 3: Dedicated sparse-only hydration directly from `sparseResults` + bounded rerank window.
    const maxRerankCandidates = this.escalation.maxRerankCandidates;
    const effectiveMaxRerank = this.localReranker
      ? Math.min(maxRerankCandidates, this.localReranker.maxCandidates)
      : maxRerankCandidates;
    const sparseHydrateQuota = Math.min(
      overFetchTopK,
      Math.max(recallTopK, maxRerankCandidates),
    );

    const allSparseOnlyIds: string[] = [];
    const seenSparseOnly = new Set<string>();
    for (const r of sparseResults) {
      if (!denseById.has(r.id) && !seenSparseOnly.has(r.id)) {
        seenSparseOnly.add(r.id);
        allSparseOnlyIds.push(r.id);
      }
    }

    const rrfById = new Map<string, number>(merged.map((m) => [m.id, m.score]));

    // Apply `sparseHydrateQuota` to ELIGIBLE sparse-only candidates so cold ineligible IDs
    // at the front of `allSparseOnlyIds` cannot exhaust the quota ahead of valid matches.
    const hydrationStart = Date.now();
    const hydratedSparseById = new Map<string, ScoredMemoryTrace>();
    const orderedHydratedSparseOnly: ScoredMemoryTrace[] = [];
    if (this.hydrateSparseOnly && sparseHydrateQuota > 0 && allSparseOnlyIds.length > 0) {
      const storeAccess = this.memoryStore as unknown as StoreLookupAccess;
      const hasLoadTraces = typeof storeAccess.loadTracesForRecall === 'function';
      const hasGetTrace = typeof storeAccess.getTrace === 'function';
      const hasIsDeleted = typeof storeAccess.isDeleted === 'function';
      const eligibleRaw: MemoryTrace[] = [];

      if (hasLoadTraces) {
        let cursor = 0;
        while (cursor < allSparseOnlyIds.length && eligibleRaw.length < sparseHydrateQuota) {
          const needed = sparseHydrateQuota - eligibleRaw.length;
          const batchIds = allSparseOnlyIds.slice(cursor, cursor + needed);
          cursor += batchIds.length;
          try {
            const { traces } = await storeAccess.loadTracesForRecall!.call(
              this.memoryStore,
              batchIds,
            );
            for (const id of batchIds) {
              const loaded = traces.get(id);
              if (loaded && isEligibleTraceForScope(loaded, scope, includeSuperseded)) {
                eligibleRaw.push(loaded);
                if (eligibleRaw.length >= sparseHydrateQuota) break;
              }
            }
          } catch {
            break;
          }
        }
      } else if (hasGetTrace) {
        for (const id of allSparseOnlyIds) {
          if (eligibleRaw.length >= sparseHydrateQuota) break;
          if (hasIsDeleted && storeAccess.isDeleted!.call(this.memoryStore, id)) {
            continue;
          }
          const loaded = storeAccess.getTrace!.call(this.memoryStore, id);
          if (loaded && isEligibleTraceForScope(loaded, scope, includeSuperseded)) {
            eligibleRaw.push(loaded);
          }
        }
      }

      if (eligibleRaw.length > 0) {
        if (typeof storeAccess.scoreForRecall === 'function') {
          const scored = storeAccess.scoreForRecall.call(
            this.memoryStore,
            eligibleRaw,
            mood,
            {
              neutralMood: resolvedNeutralMood,
              ...(options.scoringWeights !== undefined
                ? { scoringWeights: options.scoringWeights }
                : {}),
              ...(options.at !== undefined ? { now: options.at } : {}),
            },
          );
          const scoredById = new Map(scored.map((s) => [s.id, cloneScoredTrace(s)]));
          for (const raw of eligibleRaw) {
            const s = scoredById.get(raw.id);
            if (s) {
              hydratedSparseById.set(s.id, s);
              orderedHydratedSparseOnly.push(s);
            }
          }
        } else {
          const eligibleRawIds = new Set(eligibleRaw.map((t) => t.id));
          const retainedFallbackBestRrf =
            merged.find((m) => denseById.has(m.id) || eligibleRawIds.has(m.id))?.score ?? 0;
          for (const t of eligibleRaw) {
            const fallbackNormRrf =
              retainedFallbackBestRrf > 0
                ? Math.min(1, (rrfById.get(t.id) ?? 0) / retainedFallbackBestRrf)
                : 0;
            const synth = synthesizeScoredTrace(t, fallbackNormRrf);
            hydratedSparseById.set(t.id, synth);
            orderedHydratedSparseOnly.push(synth);
          }
        }
      }
    }
    const hydrationMs = Date.now() - hydrationStart;

    const candidateById = new Map<string, ScoredMemoryTrace>(denseById);
    for (const [id, trace] of hydratedSparseById) {
      candidateById.set(id, trace);
    }

    // Derive `bestRrf` from the highest-ranked retained (hydrated & eligible) non-fact candidate
    // so a rejected cold/superseded BM25 hit at `merged[0]` never deflates the top returned hit below 1.0.
    const factGraphSeedIdSet = new Set(factGraphTraces.map((fg) => fg.id));
    const bestRrf =
      merged.find((m) => !factGraphSeedIdSet.has(m.id) && candidateById.has(m.id))?.score ?? 0;

    const maxSparseReserve =
      wSparse > 0 && sparseRankById.size > 0
        ? Math.min(5, Math.ceil(effectiveMaxRerank * 0.25))
        : 0;
    const actualSparseReserve = Math.min(orderedHydratedSparseOnly.length, maxSparseReserve);

    const windowIds = new Set<string>();
    const factGraphIds = new Set<string>();
    const reservedSparseIds = new Set<string>();
    const rerankWindow: ScoredMemoryTrace[] = [];

    // 1. Prepend synthetic fact-graph traces (capped so dense + sparseReserve slots fit).
    const nonSparseWindowCap = Math.max(0, effectiveMaxRerank - actualSparseReserve);
    for (const fg of factGraphTraces) {
      if (rerankWindow.length >= nonSparseWindowCap) break;
      if (!windowIds.has(fg.id)) {
        const cloned = cloneScoredTrace(fg);
        windowIds.add(cloned.id);
        factGraphIds.add(cloned.id);
        rerankWindow.push(cloned);
      }
    }

    // 2. Top dense / dual-leg candidates from `merged` up to `effectiveMaxRerank - actualSparseReserve`.
    for (const m of merged) {
      if (rerankWindow.length >= nonSparseWindowCap) break;
      if (windowIds.has(m.id)) continue;
      if (hydratedSparseById.has(m.id) && !denseById.has(m.id)) continue;
      const trace = candidateById.get(m.id);
      if (trace) {
        windowIds.add(trace.id);
        rerankWindow.push(trace);
      }
    }

    // 3. Dedicated sparseReserve slots for top hydrated sparse-only BM25 candidates.
    let reservedInRerank = 0;
    for (const trace of orderedHydratedSparseOnly) {
      if (reservedInRerank >= actualSparseReserve || rerankWindow.length >= effectiveMaxRerank) {
        break;
      }
      if (!windowIds.has(trace.id)) {
        windowIds.add(trace.id);
        reservedSparseIds.add(trace.id);
        rerankWindow.push(trace);
        reservedInRerank += 1;
      }
    }

    // 4. Fill any remaining headroom in `rerankWindow` from `merged` in RRF order.
    for (const m of merged) {
      if (rerankWindow.length >= effectiveMaxRerank) break;
      if (windowIds.has(m.id)) continue;
      const trace = candidateById.get(m.id);
      if (trace) {
        windowIds.add(trace.id);
        if (wSparse > 0 && hydratedSparseById.has(trace.id) && !denseById.has(trace.id)) {
          reservedSparseIds.add(trace.id);
          reservedInRerank += 1;
        }
        rerankWindow.push(trace);
      }
    }

    // Remaining candidates stay in `unrerankedTail` in deterministic order, never scale-mixed.
    const unrerankedTail: ScoredMemoryTrace[] = [];
    for (const fg of factGraphTraces) {
      if (!windowIds.has(fg.id)) {
        const cloned = cloneScoredTrace(fg);
        windowIds.add(cloned.id);
        factGraphIds.add(cloned.id);
        unrerankedTail.push(cloned);
      }
    }
    for (const m of merged) {
      if (windowIds.has(m.id)) continue;
      const trace = candidateById.get(m.id);
      if (trace) {
        windowIds.add(trace.id);
        unrerankedTail.push(trace);
      }
    }

    // Snapshot immutable `baseScore` once across `rerankWindow`.
    const baseScore = new Map<string, number>();
    let topDenseWindowBase = 0;
    for (const trace of rerankWindow) {
      if (factGraphIds.has(trace.id)) {
        baseScore.set(trace.id, 1.0);
        continue;
      }
      const rawBase =
        this.rerankBlendBase === 'rrf-normalized'
          ? bestRrf > 0
            ? Math.min(1, (rrfById.get(trace.id) ?? 0) / bestRrf)
            : 0
          : trace.retrievalScore;
      baseScore.set(trace.id, rawBase);
      if (!reservedSparseIds.has(trace.id) && rawBase > topDenseWindowBase) {
        topDenseWindowBase = rawBase;
      }
    }
    // Calibrate sparseReserve baseScore against within-leg reciprocal rank when sparseWeight > 0
    // so a genuine cross-encoder exact-token promotion can reach #1 without letting ties displace top-10 dense hits.
    if (wSparse > 0 && topDenseWindowBase > 0) {
      for (const id of reservedSparseIds) {
        const sRank = sparseRankById.get(id) ?? 1;
        const sparseLegNorm = (rrfK + 1) / (rrfK + sRank);
        const reserveFloor = 0.85 * topDenseWindowBase * sparseLegNorm;
        const currentBase = baseScore.get(id) ?? 0;
        if (reserveFloor > currentBase) {
          baseScore.set(id, Math.min(1, reserveFloor));
        }
      }
    }

    // Step 4: Primary local cross-encoder rerank (always vs two-stage selective mode).
    let localRerankStatus: HybridLocalRerankStatus = this.localReranker
      ? rerankWindow.length === 0
        ? this.localReranker.canAttemptRerank()
          ? 'applied'
          : 'unavailable'
        : 'unavailable'
      : 'none';
    let activeNeuralScores = new Map<string, number>();
    let activeRerankerKind: 'local' | 'llm' | 'none' = 'none';
    let activeLlmProviderId: string | undefined;
    let topLocalScore = 0;
    let localRerankProbeAccepted = false;
    let localRerankCandidatesScored = 0;
    let localProbeScoredCount: number | undefined;
    let localProbedIds = new Set<string>();
    let localProviderMetrics: Record<string, unknown> | undefined;

    if (this.localReranker && rerankWindow.length > 0) {
      const windowDocs = rerankWindow.map((t) => ({
        id: t.id,
        content: t.content,
        score: baseScore.get(t.id) ?? t.retrievalScore,
      }));

      if (effectiveLocalMode === 'selective') {
        if (!this.localReranker.canAttemptRerank()) {
          // Truthfully report loading / unavailable / backoff state without claiming a selective skip.
          const stateStarted = Date.now();
          const stateOutcome = await this.runBoundedLocalRerank(query, windowDocs.slice(0, 1));
          localRerankStatus = stateOutcome.status;
          localProviderMetrics = stateOutcome.providerMetrics;
          if (stateOutcome.scores.size > 0) {
            localRerankCandidatesScored = 1;
            if (windowDocs.length === 1) {
              activeNeuralScores = stateOutcome.scores;
              activeRerankerKind = 'local';
              topLocalScore = Math.max(...stateOutcome.scores.values());
            } else {
              const elapsedStateMs = Math.max(0, Date.now() - stateStarted);
              const remainingStateMs = Math.max(
                1,
                this.escalation.localRerankTimeoutMs - elapsedStateMs,
              );
              const restOutcome = await this.runBoundedLocalRerank(
                query,
                windowDocs.slice(1),
                remainingStateMs,
              );
              localRerankStatus = restOutcome.status;
              localProviderMetrics = mergeLocalProviderMetrics(
                stateOutcome.providerMetrics,
                restOutcome.providerMetrics,
              );
              if (restOutcome.status === 'applied' && restOutcome.scores.size > 0) {
                const mergedStateScores = new Map<string, number>(stateOutcome.scores);
                for (const [id, score] of restOutcome.scores) {
                  mergedStateScores.set(id, score);
                }
                activeNeuralScores = mergedStateScores;
                activeRerankerKind = 'local';
                topLocalScore = Math.max(...mergedStateScores.values());
                localRerankCandidatesScored = windowDocs.length;
              }
            }
          }
        } else {
          // Fast zero-ONNX bypass gates:
          const skipFitsTopK =
            selectiveCfg.skipWhenWindowFitsTopK === true &&
            rerankWindow.length <= recallTopK;
          const fusedMatchesDenseRank1 =
            rawDenseScored.length >= 2 &&
            merged.length > 0 &&
            merged[0].id === rawDenseScored[0].id &&
            reservedSparseIds.size === 0 &&
            sparseResults[0]?.id === rawDenseScored[0].id;
          const sim0 = rawDenseScored[0]?.scoreBreakdown?.similarityScore ?? 0;
          const kIdx = Math.min(Math.max(1, recallTopK), rawDenseScored.length) - 1;
          const simK = kIdx > 0 ? (rawDenseScored[kIdx]?.scoreBreakdown?.similarityScore ?? 0) : 0;
          const simDrop = sim0 > 0 && kIdx > 0 ? 1 - simK / sim0 : 0;
          const minTopSim = selectiveCfg.minTopSimilarity ?? 0.72;
          const minSimDrop = selectiveCfg.minSimilarityDrop ?? 0.28;
          const highConfidenceBypass =
            fusedMatchesDenseRank1 && sim0 >= minTopSim && simDrop >= minSimDrop;

          if (rerankWindow.length <= 1 || skipFitsTopK || highConfidenceBypass) {
            localRerankStatus = 'skipped-selective';
            localRerankCandidatesScored = 0;
          } else {
            // Two-stage neural probe (`probeTopN`, default 6) + any `reservedSparseIds` in `rerankWindow`
            // so exact lexical BM25-only identifiers are cross-encoder scored before evaluating early stop.
            const probeTopN = Math.max(1, Math.floor(selectiveCfg.probeTopN ?? 6));
            const probeDocs = windowDocs.slice(0, probeTopN);
            const probedIdSet = new Set(probeDocs.map((d) => d.id));
            for (let idx = probeTopN; idx < windowDocs.length; idx++) {
              const doc = windowDocs[idx];
              if (reservedSparseIds.has(doc.id) && !probedIdSet.has(doc.id)) {
                probedIdSet.add(doc.id);
                probeDocs.push(doc);
              }
            }

            if (probeDocs.length >= windowDocs.length) {
              const fullProbe = await this.runBoundedLocalRerank(query, windowDocs);
              localRerankStatus = fullProbe.status;
              localProviderMetrics = fullProbe.providerMetrics;
              if (fullProbe.scores.size > 0) {
                activeNeuralScores = fullProbe.scores;
                activeRerankerKind = 'local';
                topLocalScore = Math.max(...fullProbe.scores.values());
                localRerankCandidatesScored = windowDocs.length;
                localProbeScoredCount = windowDocs.length;
              }
            } else {
              const probeStarted = Date.now();
              const probeOutcome = await this.runBoundedLocalRerank(query, probeDocs);
              localProviderMetrics = probeOutcome.providerMetrics;
              if (probeOutcome.status !== 'applied' || probeOutcome.scores.size === 0) {
                localRerankStatus = probeOutcome.status;
              } else {
                localProbeScoredCount = probeDocs.length;
                localRerankCandidatesScored = probeDocs.length;
                let maxProbeScore = Number.NEGATIVE_INFINITY;
                let secondBestProbeScore = Number.NEGATIVE_INFINITY;
                let winnerIdx = -1;
                for (let idx = 0; idx < probeDocs.length; idx++) {
                  const s = probeOutcome.scores.get(probeDocs[idx].id);
                  if (s === undefined) continue;
                  if (s > maxProbeScore) {
                    secondBestProbeScore = maxProbeScore;
                    maxProbeScore = s;
                    winnerIdx = idx;
                  } else if (s > secondBestProbeScore) {
                    secondBestProbeScore = s;
                  }
                }
                if (!Number.isFinite(secondBestProbeScore)) secondBestProbeScore = 0;

                const winnerDocId = winnerIdx >= 0 ? probeDocs[winnerIdx]?.id : undefined;
                const probeHighConfidence = selectiveCfg.probeHighConfidence ?? 0.92;
                const probeMinMargin = selectiveCfg.probeMinMargin ?? 0.15;
                const acceptProbeEarly =
                  maxProbeScore >= probeHighConfidence &&
                  (winnerIdx === 0 ||
                    winnerIdx === 1 ||
                    (winnerDocId !== undefined && reservedSparseIds.has(winnerDocId))) &&
                  maxProbeScore - secondBestProbeScore >= probeMinMargin;

                if (acceptProbeEarly) {
                  localRerankStatus = 'applied';
                  localRerankProbeAccepted = true;
                  localProbedIds = probedIdSet;
                  localRerankCandidatesScored = probeDocs.length;
                  activeNeuralScores = probeOutcome.scores;
                  activeRerankerKind = 'local';
                  topLocalScore = maxProbeScore;
                } else {
                  const elapsedProbeMs = Math.max(0, Date.now() - probeStarted);
                  const remainingMs = Math.max(
                    1,
                    this.escalation.localRerankTimeoutMs - elapsedProbeMs,
                  );
                  const tailDocs = windowDocs.filter((d) => !probedIdSet.has(d.id));
                  const tailOutcome = await this.runBoundedLocalRerank(
                    query,
                    tailDocs,
                    remainingMs,
                  );
                  localProviderMetrics = mergeLocalProviderMetrics(
                    probeOutcome.providerMetrics,
                    tailOutcome.providerMetrics,
                  );
                  if (tailOutcome.status === 'applied' && tailOutcome.scores.size > 0) {
                    const mergedScores = new Map<string, number>(probeOutcome.scores);
                    for (const [id, score] of tailOutcome.scores) {
                      mergedScores.set(id, score);
                    }
                    localRerankStatus = 'applied';
                    localRerankCandidatesScored = windowDocs.length;
                    activeNeuralScores = mergedScores;
                    activeRerankerKind = 'local';
                    topLocalScore = Math.max(...mergedScores.values());
                  } else {
                    localRerankStatus = tailOutcome.status;
                  }
                }
              }
            }
          }
        }
      } else {
        const localOutcome = await this.runBoundedLocalRerank(query, windowDocs);
        localRerankStatus = localOutcome.status;
        localProviderMetrics = localOutcome.providerMetrics;
        if (localOutcome.scores.size > 0) {
          activeNeuralScores = localOutcome.scores;
          activeRerankerKind = 'local';
          topLocalScore = Math.max(...localOutcome.scores.values());
          localRerankCandidatesScored = windowDocs.length;
        }
      }
    }

    // Step 5: Gated LLM rerank escalation (<= 10_000ms, AbortSignal-wired).
    // Explicit guards: neither `'loading'` nor `'skipped-selective'` (nor an accepted high-confidence selective probe)
    // triggers gated paid LLM rerank escalation.
    const llmTarget = this.llmRerankerService ?? this.rerankerService;
    const localIsLoading = localRerankStatus === 'loading';
    const localSelectiveSatisfied =
      localRerankStatus === 'skipped-selective' || localRerankProbeAccepted;
    const localFailedNonLoading =
      localRerankStatus === 'timeout' ||
      localRerankStatus === 'error' ||
      localRerankStatus === 'backoff' ||
      localRerankStatus === 'unavailable';

    const shouldRunLlmRerank =
      Boolean(llmTarget) &&
      rerankWindow.length > 0 &&
      !localIsLoading &&
      (effectiveMode === 'always' ||
        (effectiveMode === 'gated' &&
          !localSelectiveSatisfied &&
          (gateFired ||
            (localRerankStatus === 'applied' &&
              topLocalScore < this.escalation.localConfidenceFloor) ||
            (localFailedNonLoading && memoryQuestionTriggered))));

    let llmRerankFired = false;
    if (shouldRunLlmRerank && llmTarget) {
      llmRerankFired = true;
      const llmOutcome = await this.runBoundedServiceRerank(
        llmTarget,
        query,
        rerankWindow.map((t) => ({
          id: t.id,
          content: t.content,
          originalScore: baseScore.get(t.id) ?? t.retrievalScore,
        })),
        this.escalation.llmRerankTimeoutMs,
      );
      if (llmOutcome && llmOutcome.scores.size > 0) {
        // Replace local scores cleanly (zero double-blending).
        activeNeuralScores = llmOutcome.scores;
        activeRerankerKind = 'llm';
        activeLlmProviderId = llmOutcome.providerId;
      }
    }

    // Step 6: Immutable baseScore blending, gated refineAmbiguous, and window-only reordering.
    let splitDiagnostic:
      | { threshold: number; candidateCount: number; replacedIds: string[] }
      | undefined;
    let orderedAll: ScoredMemoryTrace[];

    if (activeNeuralScores.size > 0) {
      if (
        localRerankProbeAccepted &&
        activeRerankerKind === 'local' &&
        localProbedIds.size > 0
      ) {
        const probedHead = rerankWindow.filter((t) => localProbedIds.has(t.id));
        const unprobedRemainder = rerankWindow.filter((t) => !localProbedIds.has(t.id));
        for (const trace of probedHead) {
          const base = baseScore.get(trace.id) ?? trace.retrievalScore;
          const neural = activeNeuralScores.get(trace.id);
          trace.retrievalScore =
            neural !== undefined
              ? Math.max(0, Math.min(1, wBase * base + wRerank * neural))
              : base;
        }

        const sortedProbedScores = probedHead
          .map((t) => t.retrievalScore)
          .sort((a, b) => b - a);
        const top5ProbedSpread =
          sortedProbedScores.length < 2
            ? 0
            : sortedProbedScores[0] -
              sortedProbedScores[Math.min(4, sortedProbedScores.length - 1)];
        const threshold = this.splitAmbiguousThreshold;
        const shouldRunSplit =
          threshold !== undefined &&
          threshold > 0 &&
          probedHead.length > 0 &&
          (effectiveMode === 'always' ||
            (effectiveMode === 'gated' && gateFired && top5ProbedSpread < 0.15));

        if (shouldRunSplit && threshold !== undefined) {
          splitDiagnostic = await this.refineAmbiguous(
            probedHead,
            baseScore,
            activeNeuralScores,
            activeRerankerKind,
            activeLlmProviderId,
            llmTarget,
            query,
            threshold,
            wBase,
            wRerank,
          );
        }

        probedHead.sort((a, b) => b.retrievalScore - a.retrievalScore);

        const headFloorScore =
          probedHead.length > 0 ? probedHead[probedHead.length - 1].retrievalScore : 1;
        const unprobedSlice = this.orderWindowByCalibratedBase(
          unprobedRemainder,
          factGraphIds,
          reservedSparseIds,
          merged,
          rrfById,
          sparseRankById,
          bestRrf,
          rrfK,
          wSparse,
          Math.max(1, recallTopK - probedHead.length),
          true,
          headFloorScore,
        );
        const stampedTail = this.stampNormalizedTailScores(
          unrerankedTail,
          factGraphIds,
          rrfById,
          bestRrf,
          unprobedSlice.length > 0
            ? unprobedSlice[unprobedSlice.length - 1].retrievalScore
            : headFloorScore,
        );
        orderedAll = [...probedHead, ...unprobedSlice, ...stampedTail];
        stageIds.reranked = orderedAll.map((t) => t.id);
      } else {
        for (const trace of rerankWindow) {
          const base = baseScore.get(trace.id) ?? trace.retrievalScore;
          const neural = activeNeuralScores.get(trace.id);
          trace.retrievalScore =
            neural !== undefined
              ? Math.max(0, Math.min(1, wBase * base + wRerank * neural))
              : base;
        }

        const sortedWindowScores = rerankWindow
          .map((t) => t.retrievalScore)
          .sort((a, b) => b - a);
        const top5BlendedSpread =
          sortedWindowScores.length < 2
            ? 0
            : sortedWindowScores[0] -
              sortedWindowScores[Math.min(4, sortedWindowScores.length - 1)];

        const threshold = this.splitAmbiguousThreshold;
        const shouldRunSplit =
          threshold !== undefined &&
          threshold > 0 &&
          rerankWindow.length > 0 &&
          (effectiveMode === 'always' ||
            (effectiveMode === 'gated' && gateFired && top5BlendedSpread < 0.15));

        if (shouldRunSplit && threshold !== undefined) {
          splitDiagnostic = await this.refineAmbiguous(
            rerankWindow,
            baseScore,
            activeNeuralScores,
            activeRerankerKind,
            activeLlmProviderId,
            llmTarget,
            query,
            threshold,
            wBase,
            wRerank,
          );
        }

        // Reorder ONLY `rerankWindow`; append `unrerankedTail` untouched so scales never mix.
        rerankWindow.sort((a, b) => b.retrievalScore - a.retrievalScore);
        orderedAll = [...rerankWindow, ...unrerankedTail];
        stageIds.reranked = orderedAll.map((t) => t.id);
      }
    }

    // Post-rerank deletion & liveness check predicate (evaluated before fallback RRF normalization
    // so a candidate deleted during reranking never deflates the highest-ranked surviving RRF hit).
    const storeCheck = this.memoryStore as unknown as StoreLookupAccess;
    const hasStoreIsDeleted = typeof storeCheck.isDeleted === 'function';
    const hasStoreGetTrace = typeof storeCheck.getTrace === 'function';
    const isStillLive = (trace: ScoredMemoryTrace): boolean => {
      if (!trace.isActive) return false;
      if (factGraphIds.has(trace.id)) return true;
      if (hasStoreIsDeleted && storeCheck.isDeleted!.call(this.memoryStore, trace.id)) {
        return false;
      }
      if (hasStoreGetTrace) {
        const current = storeCheck.getTrace!.call(this.memoryStore, trace.id);
        if (current !== undefined) {
          if (!current.isActive) return false;
          if (current.scope !== scope.scope || current.scopeId !== scope.scopeId) return false;
          if (!includeSuperseded && isTraceSuperseded(current)) return false;
        }
      }
      return true;
    };

    if (!(activeNeuralScores && activeNeuralScores.size > 0)) {
      const liveBestRrf =
        merged.find((m) => {
          if (factGraphSeedIdSet.has(m.id)) return false;
          const cand = candidateById.get(m.id);
          return cand !== undefined && isStillLive(cand);
        })?.score ?? 0;

      if (reservedSparseIds.size > 0 || localRerankStatus === 'skipped-selective') {
        // Preserve reserved sparse-only BM25 hits inside `rerankWindow` on any skip/timeout/unreranked fallback.
        // Normalize `'skipped-selective'` scores to `[0, 1]` for scale parity with selective-applied queries unless
        // the caller explicitly passed `normalizeUnrerankedScores: false` to preserve raw cognitive scores.
        const stampNormalizedScores =
          options.normalizeUnrerankedScores === true ||
          (localRerankStatus === 'skipped-selective' &&
            options.normalizeUnrerankedScores !== false);
        const orderedWindow = this.orderWindowByCalibratedBase(
          rerankWindow,
          factGraphIds,
          reservedSparseIds,
          merged,
          rrfById,
          sparseRankById,
          liveBestRrf,
          rrfK,
          wSparse,
          recallTopK,
          stampNormalizedScores,
        );
        const effectiveTail = stampNormalizedScores
          ? this.stampNormalizedTailScores(
              unrerankedTail,
              factGraphIds,
              rrfById,
              liveBestRrf,
              orderedWindow.length > 0
                ? orderedWindow[orderedWindow.length - 1].retrievalScore
                : 1,
            )
          : unrerankedTail;
        orderedAll = [...orderedWindow, ...effectiveTail];
      } else {
        orderedAll = this.buildUnrerankedOrder(
          factGraphTraces,
          merged,
          candidateById,
          options.normalizeUnrerankedScores === true,
          isStillLive,
        );
      }
    }

    // Step 7: Apply liveness filter, optional adjacent exchange expansion, and output ordering.
    const liveOrderedAll = orderedAll!.filter(isStillLive);
    let truncated = liveOrderedAll.slice(0, recallTopK);
    let neighborDiagnostics: NeighborExpansionDiagnostics | undefined;

    if (effectiveNeighborExpansion && recallTopK > 0 && truncated.length > 0) {
      const expanded = await expandExchangeNeighbors(
        truncated,
        recallTopK,
        effectiveNeighborExpansion,
        this.memoryStore,
        mood,
        {
          scopes: [scope],
          includeSuperseded,
          now: options.at,
          neutralMood: resolvedNeutralMood,
          scoringWeights: options.scoringWeights,
        },
        candidateById,
      );
      truncated = expanded.traces.filter(isStillLive);
      neighborDiagnostics = expanded.diagnostics;
    }

    completeRawRetrieval?.(truncated);
    truncated = applyRecallOutputOrdering(truncated, effectiveOrderOutput);
    stageIds.final = truncated.map((t) => t.id);

    const candidatesScanned =
      isSparseEmpty && !hydeFired
        ? factGraphTraces.length + rawDenseScored.length
        : rawDenseScored.length + hydeScoredCount + sparseResults.length;

    return this.buildResult(truncated, {
      ...(escalations.length > 0 ? { escalations } : {}),
      candidatesScanned,
      vectorSearchMs: totalVectorSearchMs,
      scoringMs: totalScoringMs,
      totalMs: Date.now() - startTime,
      hypothesis: hypothesisDiagnostic,
      splitOnAmbiguous: splitDiagnostic,
      stageIds,
      sparseHydration: {
        sparseOnlyCount: allSparseOnlyIds.length,
        hydratedCount: hydratedSparseById.size,
        skippedCount: Math.max(0, allSparseOnlyIds.length - hydratedSparseById.size),
        reservedInRerank,
        hydrationMs,
      },
      escalation: {
        mode: effectiveMode,
        top5RrfMargin,
        memoryQuestion: memoryQ,
        hydeFired,
        localRerankStatus,
        localRerankMode: effectiveLocalMode,
        localRerankProbeAccepted,
        localRerankCandidatesScored,
        llmRerankFired,
        splitFired: splitDiagnostic !== undefined,
      },
      localRerank: {
        status: localRerankStatus,
        mode: effectiveLocalMode,
        candidatesScored: localRerankCandidatesScored,
        ...(localProbeScoredCount !== undefined
          ? { probeScored: localProbeScoredCount }
          : {}),
        ...(localProviderMetrics ? { providerMetrics: localProviderMetrics } : {}),
        ...extractNumericMetricFields(localProviderMetrics),
      },
      ...(neighborDiagnostics ? { neighborExpansion: neighborDiagnostics } : {}),
    });
  }

  /**
   * Search BM25 and filter results by scope, deletion, activity, and supersession
   * BEFORE applying the `overFetchTopK` cutoff so wrong-scope matches never crowd
   * out in-scope hits. Step 3 hydration re-checks durable eligibility against stale entries.
   */
  private async searchScopedBm25(
    query: string,
    overFetchTopK: number,
    scope: { scope: MemoryScope; scopeId: string },
    includeSuperseded: boolean,
    denseById: ReadonlyMap<string, ScoredMemoryTrace>,
  ): Promise<BM25Result[]> {
    if (overFetchTopK <= 0) return [];
    const totalDocs =
      typeof this.bm25.getStats === 'function' ? this.bm25.getStats().documentCount : 0;
    const rawMatches = this.bm25.search(query, Math.max(overFetchTopK, totalDocs));
    if (rawMatches.length === 0) return [];

    const storeAccess = this.memoryStore as unknown as StoreLookupAccess;
    const hasGetTrace = typeof storeAccess.getTrace === 'function';
    const hasIsDeleted = typeof storeAccess.isDeleted === 'function';
    const hasLoadTraces = typeof storeAccess.loadTracesForRecall === 'function';

    const matchesMetadataScope = (meta?: Record<string, unknown>): boolean => {
      if (!meta) return true;
      if (typeof meta.scope === 'string' && meta.scope !== scope.scope) return false;
      if (typeof meta.scopeId === 'string' && meta.scopeId !== scope.scopeId) return false;
      return true;
    };

    // Minimal mock store with no per-ID lookup methods: filter only by explicit BM25 doc metadata.
    if (!hasGetTrace && !hasLoadTraces) {
      const out: BM25Result[] = [];
      for (const r of rawMatches) {
        if (!matchesMetadataScope(r.metadata)) continue;
        out.push(r);
        if (out.length >= overFetchTopK) break;
      }
      return out;
    }

    const accepted: BM25Result[] = [];
    const windowSize = Math.max(overFetchTopK, 32);
    // Cold async SQL probes are only needed in Step 1 when more matches exist than `overFetchTopK`
    // (otherwise nothing can be crowded out by the cutoff, and Step 3 hydration checks eligibility).
    const needColdScopeProbe = hasLoadTraces && rawMatches.length > overFetchTopK;

    for (
      let offset = 0;
      offset < rawMatches.length && accepted.length < overFetchTopK;
      offset += windowSize
    ) {
      const slice = rawMatches.slice(offset, offset + windowSize);
      const syncDecision = new Map<string, boolean>();
      const coldProbeIds: string[] = [];

      for (const r of slice) {
        if (syncDecision.has(r.id)) continue;
        if (!matchesMetadataScope(r.metadata)) {
          syncDecision.set(r.id, false);
          continue;
        }
        if (denseById.has(r.id)) {
          syncDecision.set(r.id, true);
          continue;
        }
        if (hasIsDeleted && storeAccess.isDeleted!.call(this.memoryStore, r.id)) {
          syncDecision.set(r.id, false);
          continue;
        }
        if (hasGetTrace) {
          const cached = storeAccess.getTrace!.call(this.memoryStore, r.id);
          if (cached !== undefined) {
            syncDecision.set(
              r.id,
              isEligibleTraceForScope(cached, scope, includeSuperseded),
            );
            continue;
          }
          if (!hasLoadTraces) {
            syncDecision.set(r.id, false);
            continue;
          }
        }
        if (needColdScopeProbe) {
          coldProbeIds.push(r.id);
        } else {
          // Defer uncached cold-row check to Step 3 hydration since no candidate can be crowded out.
          syncDecision.set(r.id, true);
        }
      }

      if (coldProbeIds.length > 0 && hasLoadTraces) {
        try {
          const { traces } = await storeAccess.loadTracesForRecall!.call(
            this.memoryStore,
            coldProbeIds,
          );
          for (const id of coldProbeIds) {
            const loaded = traces.get(id);
            syncDecision.set(
              id,
              loaded !== undefined &&
                isEligibleTraceForScope(loaded, scope, includeSuperseded),
            );
          }
        } catch {
          for (const id of coldProbeIds) {
            syncDecision.set(id, false);
          }
        }
      }

      for (const r of slice) {
        if (syncDecision.get(r.id) === true) {
          accepted.push(r);
          if (accepted.length >= overFetchTopK) break;
        }
      }
    }

    return accepted;
  }

  /**
   * Orders a `rerankWindow` (or unprobed suffix) descending by calibrated RRF base score so
   * `factGraphTraces` lead, dual-leg and top dense hits preserve exact RRF order, and reserved
   * sparse-only BM25 hits (`reservedSparseIds`) stay inside `recallTopK` instead of falling behind
   * dense rank 30..80 when reranking is skipped or times out.
   */
  private stampNormalizedTailScores(
    tailSlice: readonly ScoredMemoryTrace[],
    factGraphIds: ReadonlySet<string>,
    rrfById: ReadonlyMap<string, number>,
    bestRrf: number,
    initialPrevScore = 1,
  ): ScoredMemoryTrace[] {
    if (tailSlice.length === 0) return [];
    let prevScore = Math.max(0, Math.min(1, initialPrevScore));
    return tailSlice.map((trace) => {
      const cloned = cloneScoredTrace(trace);
      if (factGraphIds.has(cloned.id)) {
        cloned.retrievalScore = Math.min(
          prevScore,
          Math.max(0, Math.min(1, cloned.retrievalScore ?? 1)),
        );
        prevScore = cloned.retrievalScore;
      } else {
        const normRrf =
          bestRrf > 0 ? Math.max(0, Math.min(1, (rrfById.get(cloned.id) ?? 0) / bestRrf)) : 0;
        cloned.rrfScore = normRrf;
        const rawScore =
          this.rerankBlendBase === 'rrf-normalized'
            ? normRrf
            : Math.max(cloned.retrievalScore ?? 0, normRrf);
        cloned.retrievalScore = Math.min(prevScore, Math.max(0, Math.min(1, rawScore)));
        prevScore = cloned.retrievalScore;
      }
      return cloned;
    });
  }

  private orderWindowByCalibratedBase(
    windowSlice: readonly ScoredMemoryTrace[],
    factGraphIds: ReadonlySet<string>,
    reservedSparseIds: ReadonlySet<string>,
    merged: ReadonlyArray<{ id: string; score: number }>,
    rrfById: ReadonlyMap<string, number>,
    sparseRankById: ReadonlyMap<string, number>,
    bestRrf: number,
    rrfK: number,
    wSparse: number,
    recallTopK: number,
    stampNormalizedScores: boolean,
    initialPrevScore = 1,
  ): ScoredMemoryTrace[] {
    if (windowSlice.length === 0) return [];
    const mergedOrderById = new Map<string, number>();
    for (let i = 0; i < merged.length; i++) {
      if (!mergedOrderById.has(merged[i].id)) {
        mergedOrderById.set(merged[i].id, i);
      }
    }

    let factCount = 0;
    let topDenseNormRrf = 0;
    const denseEntries: Array<{ id: string; norm: number; mergedIdx: number; windowIdx: number }> = [];
    const reservedInSlice: string[] = [];
    for (let windowIdx = 0; windowIdx < windowSlice.length; windowIdx++) {
      const trace = windowSlice[windowIdx];
      if (factGraphIds.has(trace.id)) {
        factCount += 1;
        continue;
      }
      if (reservedSparseIds.has(trace.id)) {
        reservedInSlice.push(trace.id);
        continue;
      }
      const norm =
        bestRrf > 0 ? Math.max(0, Math.min(1, (rrfById.get(trace.id) ?? 0) / bestRrf)) : 0;
      denseEntries.push({
        id: trace.id,
        norm,
        mergedIdx: mergedOrderById.get(trace.id) ?? Number.MAX_SAFE_INTEGER,
        windowIdx,
      });
      if (norm > topDenseNormRrf) topDenseNormRrf = norm;
    }
    if (topDenseNormRrf <= 0 && bestRrf > 0) topDenseNormRrf = 1;
    denseEntries.sort((a, b) => {
      if (b.norm !== a.norm) return b.norm - a.norm;
      if (a.mergedIdx !== b.mergedIdx) return a.mergedIdx - b.mergedIdx;
      return a.windowIdx - b.windowIdx;
    });
    const denseNorms = denseEntries.map((d) => d.norm);

    const safeTopK = Math.max(1, recallTopK);
    const nonFactSlots = Math.max(0, safeTopK - factCount);
    // When `nonFactSlots <= 1`, guarantee 0 sparse-only reserve slots so a single-leg BM25 match
    // never displaces a dual-leg or top-1 dense winner from the sole available slot. When
    // `nonFactSlots >= 2`, guarantee up to `min(reservedInSlice.length, 5, floor(nonFactSlots / 2))`
    // reserved sparse hits behind the top `nonFactSlots - guaranteedCount` dense/dual-leg winners
    // (fitting all 5 reserved sparse hits within `recallTopK >= 10`).
    const guaranteedCount =
      wSparse > 0 && nonFactSlots >= 2 && reservedInSlice.length > 0
        ? Math.min(reservedInSlice.length, 5, Math.floor(nonFactSlots / 2))
        : 0;
    const denseSlotsAbove = Math.max(0, nonFactSlots - guaranteedCount);
    const topDenseSlotById = new Map<string, number>();
    for (let idx = 0; idx < Math.min(denseSlotsAbove, denseEntries.length); idx++) {
      topDenseSlotById.set(denseEntries[idx].id, idx);
    }

    const orderedReservedIds = [...reservedInSlice].sort(
      (a, b) =>
        (sparseRankById.get(a) ?? Number.MAX_SAFE_INTEGER) -
        (sparseRankById.get(b) ?? Number.MAX_SAFE_INTEGER),
    );
    const guaranteedBandFloorById = new Map<string, number>();
    const guaranteedOrderById = new Map<string, number>();
    if (guaranteedCount > 0 && topDenseNormRrf > 0) {
      const lowerBound =
        denseNorms.length > denseSlotsAbove ? denseNorms[denseSlotsAbove] : 0;
      const rawUpper =
        denseSlotsAbove > 0 && denseNorms.length >= denseSlotsAbove
          ? denseNorms[denseSlotsAbove - 1]
          : topDenseNormRrf;
      for (let k = 0; k < guaranteedCount; k++) {
        const id = orderedReservedIds[k];
        guaranteedOrderById.set(id, k);
        if (lowerBound > 0) {
          const bandFloor =
            rawUpper > lowerBound
              ? lowerBound +
                ((rawUpper - lowerBound) * (guaranteedCount - k)) / (guaranteedCount + 1)
              : lowerBound;
          guaranteedBandFloorById.set(id, Math.min(1, bandFloor));
        }
      }
    }

    const entries = windowSlice.map((trace, windowIdx) => {
      const cloned = cloneScoredTrace(trace);
      let calibratedRrf: number;
      if (factGraphIds.has(cloned.id)) {
        calibratedRrf = 1.0;
      } else {
        const rawNorm = bestRrf > 0 ? Math.max(0, Math.min(1, (rrfById.get(cloned.id) ?? 0) / bestRrf)) : 0;
        if (wSparse > 0 && reservedSparseIds.has(cloned.id) && topDenseNormRrf > 0) {
          const sRank = sparseRankById.get(cloned.id) ?? 1;
          const sparseLegNorm = (rrfK + 1) / (rrfK + sRank);
          const naturalFloor = Math.min(1, 0.85 * topDenseNormRrf * sparseLegNorm);
          const bandFloor = guaranteedBandFloorById.get(cloned.id) ?? 0;
          calibratedRrf = Math.max(rawNorm, naturalFloor, bandFloor);
        } else {
          calibratedRrf = rawNorm;
        }
        cloned.rrfScore = calibratedRrf;
      }
      const mergedIdx = mergedOrderById.get(cloned.id) ?? Number.MAX_SAFE_INTEGER;
      const isFactGraph = factGraphIds.has(cloned.id);
      const topDenseSlot = topDenseSlotById.get(cloned.id);
      const guaranteedOrder = guaranteedOrderById.get(cloned.id);
      return {
        trace: cloned,
        isFactGraph,
        calibratedRrf,
        topDenseSlot,
        guaranteedOrder,
        mergedIdx,
        windowIdx,
      };
    });

    entries.sort((a, b) => {
      if (a.isFactGraph !== b.isFactGraph) return a.isFactGraph ? -1 : 1;
      if (b.calibratedRrf !== a.calibratedRrf) return b.calibratedRrf - a.calibratedRrf;
      // On equal calibrated scores, preserve top `denseSlotsAbove` dense/dual-leg winners ahead of
      // guaranteed sparse reserves, and guaranteed sparse reserves ahead of remaining lower dense items.
      const aTier =
        a.topDenseSlot !== undefined ? 0 : a.guaranteedOrder !== undefined ? 1 : 2;
      const bTier =
        b.topDenseSlot !== undefined ? 0 : b.guaranteedOrder !== undefined ? 1 : 2;
      if (aTier !== bTier) return aTier - bTier;
      if (aTier === 0 && a.topDenseSlot !== b.topDenseSlot) {
        return a.topDenseSlot! - b.topDenseSlot!;
      }
      if (aTier === 1 && a.guaranteedOrder !== b.guaranteedOrder) {
        return a.guaranteedOrder! - b.guaranteedOrder!;
      }
      if (a.mergedIdx !== b.mergedIdx) return a.mergedIdx - b.mergedIdx;
      return a.windowIdx - b.windowIdx;
    });

    if (stampNormalizedScores) {
      let prevScore = Math.max(0, Math.min(1, initialPrevScore));
      for (const entry of entries) {
        if (entry.isFactGraph) {
          entry.trace.retrievalScore = Math.min(
            prevScore,
            Math.max(0, Math.min(1, entry.trace.retrievalScore ?? 1)),
          );
          prevScore = entry.trace.retrievalScore;
        } else {
          const rawScore =
            this.rerankBlendBase === 'rrf-normalized'
              ? entry.calibratedRrf
              : Math.max(entry.trace.retrievalScore ?? 0, entry.calibratedRrf);
          entry.trace.retrievalScore = Math.min(
            prevScore,
            Math.max(0, Math.min(1, rawScore)),
          );
          prevScore = entry.trace.retrievalScore;
        }
      }
    }

    return entries.map((e) => e.trace);
  }

  private buildUnrerankedOrder(
    factGraphTraces: readonly ScoredMemoryTrace[],
    merged: ReadonlyArray<{ id: string; score: number }>,
    candidateById: ReadonlyMap<string, ScoredMemoryTrace>,
    normalizeScores = false,
    isLivePredicate?: (trace: ScoredMemoryTrace) => boolean,
  ): ScoredMemoryTrace[] {
    const seen = new Set<string>();
    const out: ScoredMemoryTrace[] = [];
    let prevScore = 1;
    for (const fg of factGraphTraces) {
      if (!seen.has(fg.id)) {
        seen.add(fg.id);
        const cloned = cloneScoredTrace(fg);
        if (normalizeScores) {
          cloned.retrievalScore = Math.max(0, Math.min(1, cloned.retrievalScore ?? 1));
          prevScore = Math.min(prevScore, cloned.retrievalScore);
        }
        out.push(cloned);
      }
    }
    // Derive the normalization denominator from the first `merged` entry that actually
    // exists in `candidateById` and passes `isLivePredicate` (and was not already emitted as a
    // synthetic fact-graph trace), so unhydrated, ineligible, or concurrently deleted head entries
    // in `merged` never understate the best returned candidate below 1.0.
    const bestRrf =
      merged.find((m) => {
        if (seen.has(m.id)) return false;
        const cand = candidateById.get(m.id);
        return cand !== undefined && (!isLivePredicate || isLivePredicate(cand));
      })?.score ?? 0;

    for (const m of merged) {
      if (seen.has(m.id)) continue;
      const trace = candidateById.get(m.id);
      if (trace) {
        seen.add(trace.id);
        const cloned = cloneScoredTrace(trace);
        const normRrf = bestRrf > 0 ? Math.max(0, Math.min(1, m.score / bestRrf)) : 0;
        cloned.rrfScore = normRrf;
        if (normalizeScores) {
          // Opt-in unreranked score normalization prevents hydrated sparse-only BM25 hits
          // (whose cognitive `vectorSimilarity = 0` produces low raw scores) from being
          // filtered out by downstream score floors:
          // - `'rrf-normalized'` stamps pure `normRrf` in [0, 1];
          // - `'cognitive'` lifts via `max(cognitiveScore, normRrf)` and clamps to `prevScore`
          //   so `retrievalScore` remains monotonically non-increasing in [0, 1] along RRF order.
          const rawScore =
            this.rerankBlendBase === 'rrf-normalized'
              ? normRrf
              : Math.max(cloned.retrievalScore ?? 0, normRrf);
          cloned.retrievalScore = Math.min(prevScore, Math.max(0, Math.min(1, rawScore)));
          prevScore = cloned.retrievalScore;
        }
        out.push(cloned);
      }
    }
    return out;
  }

  /**
   * Execute `localReranker.rerank()` under the stricter of `localRerankTimeoutMs`
   * and the `RecallReranker`'s own deadline without mutating caller-owned instances,
   * validating returned scores against submitted IDs and `[0, 1]`.
   */
  private async runBoundedLocalRerank(
    query: string,
    documents: ReadonlyArray<{ id: string; content: string; score: number }>,
    timeoutOverrideMs?: number,
  ): Promise<{
    status: HybridLocalRerankStatus;
    scores: Map<string, number>;
    providerMetrics?: Record<string, unknown>;
  }> {
    if (!this.localReranker || documents.length === 0) {
      return { status: this.localReranker ? 'applied' : 'none', scores: new Map() };
    }
    const timeoutMs = timeoutOverrideMs ?? this.escalation.localRerankTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const call = this.localReranker.rerank(
      query,
      documents,
      timeoutOverrideMs !== undefined ? { timeoutMs: timeoutOverrideMs } : undefined,
    );
    call.catch(() => undefined);
    try {
      const deadline = new Promise<'hybrid_local_timeout'>((resolve) => {
        timer = setTimeout(() => resolve('hybrid_local_timeout'), timeoutMs);
      });
      const outcome = await Promise.race([call, deadline]);
      if (outcome === 'hybrid_local_timeout') {
        return { status: 'timeout', scores: new Map() };
      }
      const submittedIds = new Set(documents.map((d) => d.id));
      const validScores = collectValidRerankScores(outcome.scores, submittedIds);
      if (validScores.size > 0) {
        return {
          status: 'applied',
          scores: validScores,
          ...(outcome.providerMetrics ? { providerMetrics: outcome.providerMetrics } : {}),
        };
      }
      if (outcome.scores.size > 0) {
        return {
          status: 'error',
          scores: new Map(),
          ...(outcome.providerMetrics ? { providerMetrics: outcome.providerMetrics } : {}),
        };
      }
      const skipReason = outcome.record.reason;
      const status: HybridLocalRerankStatus =
        skipReason === 'none_configured' || skipReason === undefined
          ? skipReason === 'none_configured'
            ? 'none'
            : 'unavailable'
          : skipReason;
      return { status, scores: new Map() };
    } catch {
      return { status: 'error', scores: new Map() };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runBoundedServiceRerank(
    service: RerankerService,
    query: string,
    documents: Array<{ id: string; content: string; originalScore?: number }>,
    timeoutMs: number,
  ): Promise<BoundedServiceRerankResult | null> {
    if (documents.length === 0) return { scores: new Map() };
    const abortController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          abortController.abort(
            new Error(`HybridRetriever: rerank timed out after ${timeoutMs}ms`),
          );
          reject(abortController.signal.reason);
        }, timeoutMs);
      });
      const call = service.rerank(
        { query, documents },
        {
          topN: documents.length,
          maxDocuments: documents.length,
          timeoutMs,
          signal: abortController.signal,
          params: { signal: abortController.signal },
        },
      );
      call.catch(() => undefined);
      const output = await Promise.race([call, deadline]);
      if (!Array.isArray(output?.results)) return null;
      const submittedIds = new Set(documents.map((d) => d.id));
      const scores = collectValidRerankScores(
        output.results.map((r) => [r.id, r.relevanceScore] as const),
        submittedIds,
      );
      if (scores.size === 0) return null;
      return {
        scores,
        providerId: output.diagnostics?.providerId,
      };
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Assemble the HybridRetrievalResult shape (structurally compatible with CognitiveRetrievalResult). */
  private buildResult(
    retrieved: ScoredMemoryTrace[],
    d: {
      escalations?: string[];
      candidatesScanned: number;
      vectorSearchMs: number;
      scoringMs: number;
      totalMs: number;
      hypothesis?: string;
      splitOnAmbiguous?: { threshold: number; candidateCount: number; replacedIds: string[] };
      stageIds?: {
        dense: string[];
        sparse: string[];
        merged: string[];
        reranked: string[];
        final: string[];
      };
      sparseHydration?: HybridSparseHydrationDiagnostics;
      escalation?: HybridEscalationDiagnostics;
      localRerank?: HybridLocalRerankDiagnostics;
      neighborExpansion?: NeighborExpansionDiagnostics;
    },
  ): HybridRetrievalResult {
    return {
      retrieved,
      partiallyRetrieved: [],
      diagnostics: {
        candidatesScanned: d.candidatesScanned,
        vectorSearchTimeMs: d.vectorSearchMs,
        scoringTimeMs: d.scoringMs,
        totalTimeMs: d.totalMs,
        ...(d.escalations ? { escalations: d.escalations } : {}),
        ...(d.hypothesis ? { hyde: { hypothesis: d.hypothesis } } : {}),
        ...(d.splitOnAmbiguous ? { splitOnAmbiguous: d.splitOnAmbiguous } : {}),
        ...(d.stageIds ? { stageIds: d.stageIds } : {}),
        ...(d.sparseHydration ? { sparseHydration: d.sparseHydration } : {}),
        ...(d.escalation ? { escalation: d.escalation } : {}),
        ...(d.localRerank ? { localRerank: d.localRerank } : {}),
        ...(d.neighborExpansion ? { neighborExpansion: d.neighborExpansion } : {}),
      },
    };
  }

  /**
   * Split bottom-fraction scored traces in `rerankWindow` (excluding traces without
   * a whole-trace neural score, and capping pairs so submitted documents never exceed
   * the active reranker's pass budget), rescore under the same active scoring policy,
   * and replace a trace's content monotonically only when a half improves on the full trace.
   */
  private async refineAmbiguous(
    rerankWindow: ScoredMemoryTrace[],
    baseScore: ReadonlyMap<string, number>,
    activeNeuralScores: ReadonlyMap<string, number>,
    activeRerankerKind: 'local' | 'llm' | 'none',
    activeLlmProviderId: string | undefined,
    llmTarget: RerankerService | undefined,
    query: string,
    threshold: number,
    wBase: number = RERANK_DEFAULTS.blendScore,
    wRerank: number = RERANK_DEFAULTS.blendRerank,
  ): Promise<{ threshold: number; candidateCount: number; replacedIds: string[] }> {
    const replacedIds: string[] = [];

    if (activeRerankerKind === 'none') {
      return { threshold, candidateCount: 0, replacedIds };
    }

    // Only refine traces that actually received a comparable whole-trace neural score.
    const scoredTraces = rerankWindow.filter((t) => activeNeuralScores.has(t.id));
    if (scoredTraces.length === 0) {
      return { threshold, candidateCount: 0, replacedIds };
    }

    const useLocalForSplit = Boolean(activeRerankerKind === 'local' && this.localReranker);
    const isBatchRelativeLlm =
      activeRerankerKind === 'llm' && activeLlmProviderId === 'llm-judge';
    const docsPerCandidate = isBatchRelativeLlm ? 3 : 2;
    const passBudget =
      useLocalForSplit && this.localReranker
        ? Math.min(this.escalation.maxRerankCandidates, this.localReranker.maxCandidates)
        : this.escalation.maxRerankCandidates;

    const sortedByNeural = scoredTraces
      .map((t) => ({ trace: t, neural: activeNeuralScores.get(t.id)! }))
      .sort((a, b) => a.neural - b.neural);

    const candidateCount = Math.min(
      this.escalation.maxSplitCandidates,
      Math.ceil(scoredTraces.length * threshold),
      Math.floor(passBudget / docsPerCandidate),
    );
    if (candidateCount <= 0) {
      return { threshold, candidateCount: 0, replacedIds };
    }
    const candidates = sortedByNeural.slice(0, candidateCount);

    type Split = {
      traceId: string;
      fullProbeId: string;
      fullContent: string;
      halfAId: string;
      halfBId: string;
      halfA: string;
      halfB: string;
      originalNeural: number;
    };

    const splits: Split[] = [];
    for (const { trace, neural } of candidates) {
      const halves = this.splitAtMidpointSentence(trace.content);
      if (!halves) continue;
      splits.push({
        traceId: trace.id,
        fullProbeId: `${trace.id}::full`,
        fullContent: trace.content,
        halfAId: `${trace.id}::a`,
        halfBId: `${trace.id}::b`,
        halfA: halves[0],
        halfB: halves[1],
        originalNeural: neural,
      });
    }

    if (splits.length === 0) {
      return { threshold, candidateCount, replacedIds };
    }

    const splitDocs = splits.flatMap((s) =>
      isBatchRelativeLlm
        ? [
            { id: s.fullProbeId, content: s.fullContent },
            { id: s.halfAId, content: s.halfA },
            { id: s.halfBId, content: s.halfB },
          ]
        : [
            { id: s.halfAId, content: s.halfA },
            { id: s.halfBId, content: s.halfB },
          ],
    );

    let splitScores: Map<string, number> | null = null;
    if (useLocalForSplit) {
      const localSplit = await this.runBoundedLocalRerank(
        query,
        splitDocs.map((d) => ({ id: d.id, content: d.content, score: 0 })),
      );
      if (localSplit.scores.size > 0) {
        splitScores = localSplit.scores;
      }
    } else if (activeRerankerKind === 'llm' && llmTarget) {
      const llmSplit = await this.runBoundedServiceRerank(
        llmTarget,
        query,
        splitDocs,
        this.escalation.llmRerankTimeoutMs,
      );
      if (llmSplit && llmSplit.scores.size > 0) {
        splitScores = llmSplit.scores;
      }
    }

    if (!splitScores || splitScores.size === 0) {
      return { threshold, candidateCount, replacedIds };
    }

    const traceById = new Map(rerankWindow.map((t) => [t.id, t]));
    for (const s of splits) {
      const a = splitScores.get(s.halfAId) ?? -Infinity;
      const b = splitScores.get(s.halfBId) ?? -Infinity;
      const winningHalfScore = Math.max(a, b);
      if (!Number.isFinite(winningHalfScore)) continue;

      let effectiveNeural: number;
      if (isBatchRelativeLlm) {
        const fullInPassScore = splitScores.get(s.fullProbeId);
        if (fullInPassScore === undefined || winningHalfScore <= fullInPassScore) {
          continue;
        }
        const relativeGain =
          fullInPassScore < 1
            ? (winningHalfScore - fullInPassScore) / (1 - fullInPassScore)
            : 0;
        effectiveNeural = Math.min(
          1,
          s.originalNeural + (1 - s.originalNeural) * relativeGain,
        );
      } else {
        if (winningHalfScore <= s.originalNeural) continue;
        effectiveNeural = winningHalfScore;
      }

      const winningText = a >= b ? s.halfA : s.halfB;
      const trace = traceById.get(s.traceId);
      if (!trace) continue;
      const base = baseScore.get(s.traceId) ?? trace.retrievalScore;
      trace.content = winningText;
      trace.retrievalScore = Math.max(
        0,
        Math.min(1, wBase * base + wRerank * effectiveNeural),
      );
      replacedIds.push(s.traceId);
    }

    return { threshold, candidateCount, replacedIds };
  }

  /**
   * Build synthetic `ScoredMemoryTrace[]` from the fact-graph.
   * For temporal questions, returns all facts for each extracted subject
   * (time-ordered ascending). For non-temporal questions, returns only the
   * latest fact per `(subject, predicate)` pair.
   */
  private buildFactGraphTraces(
    query: string,
    scope: { scope: MemoryScope; scopeId: string },
    options: Pick<HybridRetrieveOptions, 'turnUserId' | 'filing'> = {},
  ): ScoredMemoryTrace[] {
    if (!this.factStore) return [];
    const classification = this.factGraphQueryClassifier(query);
    const out: ScoredMemoryTrace[] = [];
    const seenFactIds = new Set<string>();

    for (const { subject, predicate } of classification.extractedSubjectPredicates) {
      const candidateSubjectSet = new Set<string>();
      if (subject === 'user') {
        if (options.filing?.subject) {
          const base = `filing:${options.filing.subject.kind}:${options.filing.subject.id}`;
          if (options.turnUserId) {
            candidateSubjectSet.add(`${base}:${options.turnUserId}`);
          }
          candidateSubjectSet.add(base);
        }
        if (options.turnUserId) {
          candidateSubjectSet.add(`user:${options.turnUserId}`);
        }
        if (!options.turnUserId && !options.filing?.subject) {
          candidateSubjectSet.add('user');
          if (scope.scopeId) {
            candidateSubjectSet.add(`user:${scope.scopeId}`);
          }
        } else if (
          scope.scope === 'user' &&
          (!options.turnUserId || options.turnUserId === scope.scopeId)
        ) {
          candidateSubjectSet.add('user');
        }
      } else {
        candidateSubjectSet.add(subject);
      }
      const candidateSubjects = [...candidateSubjectSet];
      for (const candidateSubject of candidateSubjects) {
        if (classification.isTemporalQuestion) {
          const all = this.factStore.getAllTimeOrdered(
            scope.scope,
            scope.scopeId,
            candidateSubject,
          );
          for (const fact of all) {
            const id = this.factTraceId(fact);
            if (seenFactIds.has(id)) continue;
            seenFactIds.add(id);
            out.push(this.factToScoredTrace(fact, scope));
          }
        } else {
          const latestFacts =
            typeof this.factStore.getLatestAll === 'function'
              ? this.factStore.getLatestAll(
                  scope.scope,
                  scope.scopeId,
                  candidateSubject,
                  predicate,
                )
              : (() => {
                  const single = this.factStore.getLatest(
                    scope.scope,
                    scope.scopeId,
                    candidateSubject,
                    predicate,
                  );
                  return single ? [single] : [];
                })();
          for (const latest of latestFacts) {
            const id = this.factTraceId(latest);
            if (seenFactIds.has(id)) continue;
            seenFactIds.add(id);
            out.push(this.factToScoredTrace(latest, scope));
          }
        }
      }
    }
    return out;
  }

  private factTraceId(fact: Fact): string {
    return syntheticFactRetrievalId(fact);
  }

  private factToScoredTrace(
    fact: Fact,
    scope: { scope: MemoryScope; scopeId: string },
  ): ScoredMemoryTrace {
    const id = this.factTraceId(fact);
    return {
      id,
      type: 'semantic',
      scope: scope.scope,
      scopeId: scope.scopeId,
      content: `${fact.subject} ${fact.predicate} ${fact.object} (as of ${new Date(fact.timestamp).toISOString()}).`,
      entities: [fact.subject],
      tags: ['fact-graph', `predicate:${fact.predicate}`],
      provenance: {
        sourceType: 'fact_graph',
        ...(fact.sourceTraceIds.length > 0 ? { sourceId: fact.sourceTraceIds[0] } : {}),
        sourceTimestamp: fact.timestamp,
        confidence: 1,
        verificationCount: 0,
      },
      emotionalContext: {
        valence: 0,
        arousal: 0,
        dominance: 0,
        intensity: 0,
        gmiMood: '',
      },
      encodingStrength: 1,
      stability: 1,
      retrievalCount: 0,
      lastAccessedAt: fact.timestamp,
      accessCount: 0,
      reinforcementInterval: 0,
      associatedTraceIds: [],
      createdAt: fact.timestamp,
      updatedAt: fact.timestamp,
      isActive: true,
      retrievalScore: 1,
      scoreBreakdown: {
        strengthScore: 1,
        similarityScore: 1,
        recencyScore: 1,
        emotionalCongruenceScore: 0,
        graphActivationScore: 0,
        importanceScore: 1,
      },
    };
  }

  /**
   * Split a string at the sentence boundary nearest its midpoint.
   * Returns `[firstHalf, secondHalf]` or `null` if the string is too short
   * or no valid boundary is found.
   */
  private splitAtMidpointSentence(text: string): [string, string] | null {
    if (text.length < 50) return null;
    const mid = Math.floor(text.length / 2);
    const window = Math.floor(text.length * 0.4);
    const lo = Math.max(0, mid - window);
    const hi = Math.min(text.length, mid + window);
    for (let offset = 0; offset <= window; offset++) {
      for (const sign of [-1, 1] as const) {
        const i = mid + sign * offset;
        if (i < lo || i > hi) continue;
        if (i > 0 && i < text.length - 1) {
          const punct = text[i];
          const after = text.charCodeAt(i + 1);
          const isSpace =
            after === 32 || after === 9 || after === 10 || after === 13;
          if ((punct === '.' || punct === '!' || punct === '?') && isSpace) {
            return [text.slice(0, i + 1).trim(), text.slice(i + 1).trim()];
          }
        }
      }
    }
    const spaceIdx = text.indexOf(' ', mid);
    if (spaceIdx === -1 || spaceIdx >= text.length - 1) return null;
    return [text.slice(0, spaceIdx).trim(), text.slice(spaceIdx + 1).trim()];
  }
}

// ---------------------------------------------------------------------------
// Default fact-graph query classifier (keyword-based, zero-LLM)
// ---------------------------------------------------------------------------

const TEMPORAL_MARKERS =
  /\b(first|last|when|before|after|most recent|originally|initially|latest)\b/i;
const FIRST_PERSON_IN_QUERY = /\b(i|my|me|user)\b/i;
const PREDICATE_PREPOSITIONS = new Set(['in', 'at', 'to', 'of', 'on', 'as', 'with', 'by', 'for']);

function buildPredicateCueWords(predicate: string): string[] {
  const fullLower = predicate.toLowerCase();
  if (fullLower === 'is') return ['is'];
  const parts = predicate
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[\s_]+/)
    .filter((part) => part.length >= 3 && !PREDICATE_PREPOSITIONS.has(part));

  const cues = new Set<string>([fullLower]);
  for (const part of parts) {
    cues.add(part);
    if (part.endsWith('ies') && part.length > 4) {
      cues.add(`${part.slice(0, -3)}y`);
    } else if (part.endsWith('s') && !part.endsWith('ss') && part.length >= 4) {
      const singular = part.slice(0, -1);
      if (singular.length >= 3) cues.add(singular);
    }
    if (part.endsWith('ed') && part.length >= 5) {
      const base = part.slice(0, -2);
      if (base.length >= 3) cues.add(base);
      const withE = part.slice(0, -1);
      if (withE.length >= 4) cues.add(withE);
    }
  }
  return [...cues];
}

const PREDICATE_CUE_PATTERNS: ReadonlyMap<string, readonly RegExp[]> = new Map(
  [...PREDICATE_SCHEMA].map((predicate) => [
    predicate,
    buildPredicateCueWords(predicate).map(
      (word) => new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'),
    ),
  ]),
);

/**
 * Default keyword-based classifier for fact-graph query expansion.
 */
export function defaultKeywordFactGraphClassifier(
  query: string,
): FactGraphClassification {
  const isTemporalQuestion = TEMPORAL_MARKERS.test(query);
  const extractedSubjectPredicates: Array<{ subject: string; predicate: string }> = [];

  if (!FIRST_PERSON_IN_QUERY.test(query)) {
    return { isTemporalQuestion, extractedSubjectPredicates };
  }
  const lowerQuery = query.toLowerCase();
  for (const predicate of PREDICATE_SCHEMA) {
    const fullStem = predicate.toLowerCase();
    const cueRegexes = PREDICATE_CUE_PATTERNS.get(predicate) ?? [];
    if (
      lowerQuery.includes(fullStem) ||
      cueRegexes.some((re) => re.test(lowerQuery))
    ) {
      extractedSubjectPredicates.push({ subject: 'user', predicate });
    }
  }
  return { isTemporalQuestion, extractedSubjectPredicates };
}
