/**
 * @fileoverview The dense recall leg: the store's vector query with its cognitive ranking, the trust-policy filter and
 * the memory graph's spreading-activation re-score.
 *
 * @module agentos/cognition/memory/retrieval/recall/legs/dense
 */
import type { MemoryGraphConfig, PADState } from '../../../core/config.js';
import { DEFAULT_SCORING_WEIGHTS, type ScoringWeights } from '../../../core/decay/RetrievalPriorityScorer.js';
import { canUseFor, type CognitiveRetrievalOptions, type PartiallyRetrievedTrace, type ScoredMemoryTrace } from '../../../core/types.js';
import type { IMemoryGraph } from '../../graph/IMemoryGraph.js';
import type { MemoryStore } from '../../store/MemoryStore.js';
import type { LegResult } from './leg.js';

/** What the dense leg reads. */
export interface DenseLegDeps {
  store: MemoryStore;
  /** The manager's memory graph, if it has one. */
  graph: IMemoryGraph | null;
  /** The manager's graph settings. */
  graphConfig?: Partial<MemoryGraphConfig>;
}

/** What the dense leg answers, beside its ranked traces. */
export interface DenseLegResult extends LegResult<ScoredMemoryTrace> {
  /** The store's partially retrieved traces (tip of the tongue). */
  partial: PartiallyRetrievedTrace[];
  /** The store's own timings. */
  storeTimings: { vectorSearchMs: number; scoringMs: number };
  /**
   * Exact baseline dense-leg output at `baselineTopK` (present only when dense recall widened `topK` for a reranker),
   * used if reranking skips or fails so fallback matches ordinary recall bit for bit.
   */
  baseline?: {
    traces: ScoredMemoryTrace[];
    ineligible: number;
    partial: PartiallyRetrievedTrace[];
  };
  /**
   * Present when `internal.deferSideEffects` is true: runs deferred cognitive mechanisms (RIF/FOK) and Hebbian
   * co-activation once after reranking or fallback selects the final dense hits.
   */
  completeSideEffects?: (selectedDense: ScoredMemoryTrace[], usedBaseline: boolean) => Promise<void>;
}

/** Internal options used by {@link RecallPipeline} when widening dense retrieval for a reranker. */
export interface DenseLegInternalOptions {
  /** Un-widened `topK` used to construct the exact baseline fallback slice without a second vector query. */
  baselineTopK?: number;
  /** When true, defer `MemoryStore`'s retrieval-time mechanisms and `graph.recordCoActivation` until final selection. */
  deferSideEffects?: boolean;
}

/** Filters `candidates` by `options.usableFor` at the call's clock and returns survivors with dropped count. */
function applyTrustPolicyFilter(
  candidates: readonly ScoredMemoryTrace[],
  options: CognitiveRetrievalOptions,
): { allowed: ScoredMemoryTrace[]; ineligible: number } {
  if (options.usableFor === undefined) {
    return { allowed: [...candidates], ineligible: 0 };
  }
  const required = Array.isArray(options.usableFor) ? options.usableFor : [options.usableFor];
  // At the call's clock (`options.at`), as the store scored.
  const now = options.at ?? Date.now();
  const allowed = candidates.filter((trace) => required.every((capability) => canUseFor(trace, capability, now)));
  return { allowed, ineligible: candidates.length - allowed.length };
}

/** Applies a spreading-activation result to a fresh copy of `candidates` and returns them sorted by score. */
function applyActivatedScores(
  candidates: readonly ScoredMemoryTrace[],
  activated: ReadonlyArray<{ memoryId: string; activation: number }>,
  w: ScoringWeights,
): ScoredMemoryTrace[] {
  const copy = candidates.map((trace) => ({
    ...trace,
    scoreBreakdown: { ...trace.scoreBreakdown },
  }));
  for (const node of activated) {
    const match = copy.find((s) => s.id === node.memoryId);
    if (match) {
      match.scoreBreakdown.graphActivationScore = node.activation;
      match.retrievalScore = Math.max(
        0,
        Math.min(
          1,
          w.strength * match.scoreBreakdown.strengthScore +
            w.similarity * match.scoreBreakdown.similarityScore +
            w.recency * match.scoreBreakdown.recencyScore +
            w.emotionalCongruence * match.scoreBreakdown.emotionalCongruenceScore +
            w.graphActivation * node.activation +
            w.importance * match.scoreBreakdown.importanceScore,
        ),
      );
    }
  }
  copy.sort((a, b) => b.retrievalScore - a.retrievalScore);
  return copy;
}

/**
 * The dense leg: the store's vector query with its six-signal ranking; the trust-policy filter, which drops a trace
 * whose policy does not allow every `usableFor` capability (counted in `ineligible`); then, with a memory graph, the
 * spreading activation from the five best traces, which re-scores the traces it reaches on the weights the store
 * ranked on (the call's `scoringWeights` over `DEFAULT_SCORING_WEIGHTS`, or the defaults when it passes none) and
 * re-sorts them, and the co-activation it records. `ms` covers the query (its embedding, the vector search, the
 * scoring), the filter and the activation, not the co-activation write.
 *
 * @param deps - The store and the manager's graph.
 * @param query - The text the store embeds: the turn's, or a hypothesis written from it.
 * @param mood - The current mood, for the mood-congruence signal.
 * @param options - The turn's retrieval options, as the store reads them.
 * @param internal - Optional widening/deferral controls for two-stage dense reranking.
 * @returns `ran: false` with `no_embedder` when the embedding manager gave the query no vector.
 * @throws What `MemoryStore.query` throws, the embedder's error among it.
 */
export async function denseLeg(
  deps: DenseLegDeps,
  query: string,
  mood: PADState,
  options: CognitiveRetrievalOptions,
  internal?: DenseLegInternalOptions,
): Promise<DenseLegResult> {
  const started = performance.now();
  const queryResult = internal
    ? await deps.store.query(query, mood, options, {
        baselineTopK: internal.baselineTopK,
        deferMechanisms: internal.deferSideEffects,
      })
    : await deps.store.query(query, mood, options);
  const { partial, timings, emptyQueryVector, baselineScored, baselinePartial, completeRetrieval } = queryResult;

  // The trust-policy filter: post-store rather than pre-store keeps the policy out of the vector layer, at the cost of
  // trimming results after the topK cut.
  const filtered = applyTrustPolicyFilter(queryResult.scored, options);
  let scored = filtered.allowed;
  const ineligible = filtered.ineligible;
  const baselineFiltered =
    baselineScored !== undefined ? applyTrustPolicyFilter(baselineScored, options) : undefined;
  let baselineTraces = baselineFiltered?.allowed;
  let ms = performance.now() - started;

  const { graph, graphConfig } = deps;
  const w: ScoringWeights = options.scoringWeights
    ? { ...DEFAULT_SCORING_WEIGHTS, ...options.scoringWeights }
    : DEFAULT_SCORING_WEIGHTS;
  if (graph && (scored.length > 0 || (baselineTraces && baselineTraces.length > 0))) {
    const graphStartedAt = performance.now();
    const activationOpts = {
      maxDepth: graphConfig?.maxDepth,
      decayPerHop: graphConfig?.decayPerHop,
      activationThreshold: graphConfig?.activationThreshold,
    };
    const widenedSeeds = scored.slice(0, 5).map((t) => t.id);
    let widenedActivated: Array<{ memoryId: string; activation: number }> | undefined;
    if (scored.length > 0) {
      try {
        widenedActivated = await graph.spreadingActivation(widenedSeeds, activationOpts);
        scored = applyActivatedScores(scored, widenedActivated, w);
      } catch {
        // Graph operations are non-critical; keep baseline activation independent when seeds differ.
      }
    }
    if (baselineTraces && baselineTraces.length > 0) {
      const baselineSeeds = baselineTraces.slice(0, 5).map((t) => t.id);
      const sameSeeds =
        baselineSeeds.length === widenedSeeds.length &&
        baselineSeeds.every((id, index) => id === widenedSeeds[index]);
      if (sameSeeds && widenedActivated !== undefined) {
        baselineTraces = applyActivatedScores(baselineTraces, widenedActivated, w);
      } else {
        try {
          const baselineActivated = await graph.spreadingActivation(baselineSeeds, activationOpts);
          baselineTraces = applyActivatedScores(baselineTraces, baselineActivated, w);
        } catch {
          // Graph operations are non-critical.
        }
      }
    }
    const rankedAt = performance.now();
    // Co-activation for Hebbian learning: after the ranking, outside the leg's time.
    // When widening for reranking (`deferSideEffects`), defer until the pipeline chooses the final topK.
    if (!internal?.deferSideEffects && scored.length > 0) {
      try {
        await graph.recordCoActivation(
          scored.slice(0, 5).map((t) => t.id),
          graphConfig?.hebbianLearningRate ?? 0.1,
        );
      } catch {
        // Graph operations are non-critical.
      }
    }
    ms += rankedAt - graphStartedAt;
  }

  const completeSideEffects = internal?.deferSideEffects
    ? async (selectedDense: ScoredMemoryTrace[], usedBaseline: boolean): Promise<void> => {
        completeRetrieval?.(selectedDense, usedBaseline);
        if (graph && selectedDense.length > 0) {
          try {
            await graph.recordCoActivation(
              selectedDense.slice(0, 5).map((t) => t.id),
              graphConfig?.hebbianLearningRate ?? 0.1,
            );
          } catch {
            // Graph operations are non-critical.
          }
        }
      }
    : undefined;

  return {
    leg: 'dense',
    ran: !emptyQueryVector,
    ...(emptyQueryVector ? { reason: 'no_embedder' as const } : {}),
    traces: scored,
    ineligible,
    partial,
    storeTimings: timings,
    ms: Math.round(ms),
    ...(baselineTraces !== undefined && baselineFiltered !== undefined
      ? {
          baseline: {
            traces: baselineTraces,
            ineligible: baselineFiltered.ineligible,
            partial: baselinePartial ?? [],
          },
        }
      : {}),
    ...(completeSideEffects ? { completeSideEffects } : {}),
  };
}
