/**
 * @file expandNeighborTraces.ts
 * @description Shared post-rerank adjacent-exchange neighbor expansion (`prevTraceId` / `nextTraceId`)
 * and deterministic chronological timeline ordering used by both `HybridRetriever` and `RecallPipeline`.
 *
 * Keeps expanded neighbors as distinct `ScoredMemoryTrace` entries (`expandedFrom: seed.id`) rather than
 * concatenating text onto the seed trace, preserving per-trace scope isolation, user/subject attribution,
 * deletion tombstones, quarantine markers, and `MemoryFormatters` supersession masking.
 *
 * @module agentos/memory/retrieval/expandNeighborTraces
 */

import type { PADState } from '../core/config.js';
import type { ScoringWeights } from '../core/decay/RetrievalPriorityScorer.js';
import {
  canUseFor,
  type MemoryExchangeMetadata,
  type MemoryScope,
  type MemoryTrace,
  type MemoryType,
  type NeighborExpansionConfig,
  type RecallOutputOrdering,
  type ScoredMemoryTrace,
  type TrustCapability,
} from '../core/types.js';

/** Minimal store lookup and scoring surface consumed by {@link expandExchangeNeighbors}. */
export interface NeighborStoreLookupAccess {
  /** Batch-loads trace records by ID (including cold durable rows or vector-only records absent from the warm cache). */
  loadTracesForRecall?: (
    ids: readonly string[],
    options?: { scopes?: ReadonlyArray<{ scope: MemoryScope; scopeId: string }> },
  ) => Promise<{ traces: Map<string, MemoryTrace>; unread: number }>;
  /** Synchronous warm-cache lookup for an individual trace ID. */
  getTrace?: (id: string) => MemoryTrace | undefined;
  /** Checks whether a trace ID has been soft-deleted or tombstoned. */
  isDeleted?: (id: string) => boolean;
  /** Scores raw loaded neighbor traces on the store's active cognitive/relevance priority curve. */
  scoreForRecall?: (
    traces: readonly MemoryTrace[],
    currentMood: PADState,
    opts?: {
      now?: number;
      neutralMood?: boolean;
      scoringWeights?: Partial<ScoringWeights>;
      relationshipSalience?: number;
    },
  ) => ScoredMemoryTrace[];
}

/** Scope, supersession, policy, and eviction-protection constraints enforced during neighbor expansion. */
export interface ExpandNeighborEligibility {
  scopes: ReadonlyArray<{ scope: MemoryScope; scopeId: string }>;
  includeSuperseded: boolean;
  types?: readonly MemoryType[];
  minConfidence?: number;
  after?: number;
  before?: number;
  usableFor?: readonly TrustCapability[];
  now?: number;
  neutralMood?: boolean;
  scoringWeights?: Partial<ScoringWeights>;
  relationshipSalience?: number;
  /** IDs excluded from acting as expansion seeds or being evicted (e.g. caller-supplied transient entries). */
  excludeSeedIds?: ReadonlySet<string>;
  /** Additional IDs protected from tail eviction (e.g. reserved exact-words hits). */
  protectedIds?: ReadonlySet<string>;
  /** Optional duplicate/near-duplicate check run before admitting a neighbor or evicting a tail item. */
  isDuplicateOrExcluded?: (
    neighbor: MemoryTrace,
    currentWorking: readonly ScoredMemoryTrace[],
  ) => boolean;
}

/** Summary telemetry describing how many seeds were inspected and which adjacent neighbor traces were inserted. */
export interface NeighborExpansionDiagnostics {
  /** Number of top ranked seed traces carrying valid `prevTraceId` / `nextTraceId` links. */
  seedCount: number;
  /** Number of distinct eligible neighbor traces inserted into the final `topK` list. */
  insertedCount: number;
  /** Ordered IDs of inserted neighbor traces (`expandedFrom` stamped on each). */
  neighborIds: string[];
}

/** Expanded `topK` trace list paired with non-PII neighbor-expansion diagnostics. */
export interface ExpandNeighborResult {
  traces: ScoredMemoryTrace[];
  diagnostics: NeighborExpansionDiagnostics;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Extract validated `MemoryExchangeMetadata` from `trace.structuredData?.exchange` if present. */
export function readTraceExchangeMetadata(
  trace: Pick<MemoryTrace, 'structuredData'>,
): MemoryExchangeMetadata | undefined {
  const raw = trace.structuredData?.exchange;
  if (!isObjectRecord(raw)) return undefined;
  if (typeof raw.episodeGroupId !== 'string' || raw.episodeGroupId.trim().length === 0) {
    return undefined;
  }
  if (
    typeof raw.chunkIndex !== 'number' ||
    !Number.isSafeInteger(raw.chunkIndex) ||
    raw.chunkIndex < 0
  ) {
    return undefined;
  }
  return raw as unknown as MemoryExchangeMetadata;
}

function isSupersededTrace(trace: MemoryTrace): boolean {
  return typeof trace.supersededBy === 'string' && trace.supersededBy.length > 0;
}

function cloneScored(trace: ScoredMemoryTrace): ScoredMemoryTrace {
  return {
    ...trace,
    ...(trace.rrfScore !== undefined ? { rrfScore: trace.rrfScore } : {}),
    ...(trace.expandedFrom !== undefined ? { expandedFrom: trace.expandedFrom } : {}),
    ...(trace.isMostRecentInSet !== undefined
      ? { isMostRecentInSet: trace.isMostRecentInSet }
      : {}),
    scoreBreakdown: { ...trace.scoreBreakdown },
  };
}

function synthesizeNeighborScoredTrace(
  trace: MemoryTrace,
  fallbackScore: number,
): ScoredMemoryTrace {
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
          similarityScore: 0,
          recencyScore: 0,
          emotionalCongruenceScore: 0,
          graphActivationScore: 0,
          importanceScore: 0,
        },
  };
}

function isEligibleNeighborForSeed(
  neighbor: MemoryTrace,
  seed: ScoredMemoryTrace,
  seedExchange: MemoryExchangeMetadata,
  storeAccess: NeighborStoreLookupAccess,
  storeThis: unknown,
  eligibility: ExpandNeighborEligibility,
): boolean {
  if (!neighbor.isActive) return false;
  if (
    typeof storeAccess.isDeleted === 'function' &&
    storeAccess.isDeleted.call(storeThis, neighbor.id)
  ) {
    return false;
  }
  // Never cross scope kinds, and only allow distinct `scopeId`s within the same scope kind
  // when the caller explicitly authorized both `(scope, scopeId)` pairs in `eligibility.scopes`
  // (for example `CognitiveMemoryBridge` filing a turn's user message under `userId` and its
  // reply under `sessionId` within the same `episodeGroupId` and `turnUserId`).
  if (neighbor.scope !== seed.scope) {
    return false;
  }
  if (eligibility.scopes.length > 0) {
    const seedAuthorized = eligibility.scopes.some(
      (s) => s.scope === seed.scope && s.scopeId === seed.scopeId,
    );
    const neighborAuthorized = eligibility.scopes.some(
      (s) => s.scope === neighbor.scope && s.scopeId === neighbor.scopeId,
    );
    if (!seedAuthorized || !neighborAuthorized) {
      return false;
    }
  } else if (neighbor.scopeId !== seed.scopeId) {
    return false;
  }
  if (!eligibility.includeSuperseded && isSupersededTrace(neighbor)) {
    return false;
  }
  // Must belong to the exact same episodeGroupId as the seed trace.
  const neighborExchange = readTraceExchangeMetadata(neighbor);
  if (!neighborExchange || neighborExchange.episodeGroupId !== seedExchange.episodeGroupId) {
    return false;
  }
  // Never cross turnUserId or mind filing.subject boundaries (prevents cross-user / cross-session leakage).
  if ((neighbor.turnUserId ?? null) !== (seed.turnUserId ?? null)) {
    return false;
  }
  if (seed.filing || neighbor.filing) {
    if (
      !seed.filing ||
      !neighbor.filing ||
      seed.filing.subject.kind !== neighbor.filing.subject.kind ||
      seed.filing.subject.id !== neighbor.filing.subject.id
    ) {
      return false;
    }
  }
  // Honor optional call-level type, confidence, after, and trust-policy capability filters.
  if (eligibility.types && eligibility.types.length > 0 && !eligibility.types.includes(neighbor.type)) {
    return false;
  }
  if (
    eligibility.minConfidence != null &&
    !((neighbor.provenance?.confidence ?? 0) >= eligibility.minConfidence)
  ) {
    return false;
  }
  if (eligibility.after != null && !(neighbor.createdAt >= eligibility.after)) {
    return false;
  }
  if (eligibility.before != null && !(neighbor.createdAt <= eligibility.before)) {
    return false;
  }
  if (
    eligibility.usableFor &&
    eligibility.usableFor.length > 0 &&
    !eligibility.usableFor.every((cap) =>
      canUseFor(neighbor, cap, eligibility.now ?? Date.now()),
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Expand the top `maxSeedHits` traces in `rankedTopTraces` with valid adjacent `prevTraceId` /
 * `nextTraceId` exchanges, displacing only unprotected lowest-ranked tail entries so the returned
 * list never exceeds `maxTotalTraces` (`topK`) and never duplicates an ID.
 */
export async function expandExchangeNeighbors(
  rankedTopTraces: readonly ScoredMemoryTrace[],
  maxTotalTraces: number,
  config: NeighborExpansionConfig,
  store: unknown,
  mood: PADState,
  eligibility: ExpandNeighborEligibility,
  knownCandidatesById?: ReadonlyMap<string, ScoredMemoryTrace>,
): Promise<ExpandNeighborResult> {
  const maxSeedHits =
    typeof config.maxSeedHits === 'number' && Number.isFinite(config.maxSeedHits)
      ? Math.max(0, Math.floor(config.maxSeedHits))
      : 4;
  const maxNeighborSlots =
    typeof config.maxNeighborSlots === 'number' && Number.isFinite(config.maxNeighborSlots)
      ? Math.max(0, Math.floor(config.maxNeighborSlots))
      : 4;

  const working: ScoredMemoryTrace[] = rankedTopTraces
    .slice(0, Math.max(0, maxTotalTraces))
    .map(cloneScored);

  if (
    working.length === 0 ||
    maxTotalTraces <= 0 ||
    maxSeedHits <= 0 ||
    maxNeighborSlots <= 0 ||
    (config.window !== undefined && config.window !== 1)
  ) {
    return {
      traces: working,
      diagnostics: { seedCount: 0, insertedCount: 0, neighborIds: [] },
    };
  }

  const storeAccess = store as NeighborStoreLookupAccess;
  const hasLoadTraces = typeof storeAccess.loadTracesForRecall === 'function';
  const hasGetTrace = typeof storeAccess.getTrace === 'function';
  const hasIsDeleted = typeof storeAccess.isDeleted === 'function';

  // Select up to `maxSeedHits` top-ranked seeds that carry valid exchange neighbor pointers.
  const seeds: Array<{
    seed: ScoredMemoryTrace;
    exchange: MemoryExchangeMetadata;
    neighborIds: string[];
  }> = [];
  let consideredSeeds = 0;
  for (const trace of working) {
    if (consideredSeeds >= maxSeedHits) break;
    if (eligibility.excludeSeedIds?.has(trace.id)) continue;
    consideredSeeds += 1;
    const exchange = readTraceExchangeMetadata(trace);
    if (!exchange) continue;
    const links: string[] = [];
    if (
      typeof exchange.prevTraceId === 'string' &&
      exchange.prevTraceId.length > 0 &&
      exchange.prevTraceId !== trace.id
    ) {
      links.push(exchange.prevTraceId);
    }
    if (
      typeof exchange.nextTraceId === 'string' &&
      exchange.nextTraceId.length > 0 &&
      exchange.nextTraceId !== trace.id &&
      !links.includes(exchange.nextTraceId)
    ) {
      links.push(exchange.nextTraceId);
    }
    if (links.length > 0) {
      seeds.push({ seed: trace, exchange, neighborIds: links });
    }
  }

  if (seeds.length === 0) {
    return {
      traces: working,
      diagnostics: { seedCount: 0, insertedCount: 0, neighborIds: [] },
    };
  }

  // Batch-load all candidate neighbor traces once.
  const requestedIds: string[] = [];
  const requestedSet = new Set<string>();
  for (const entry of seeds) {
    for (const id of entry.neighborIds) {
      if (!requestedSet.has(id)) {
        requestedSet.add(id);
        requestedIds.push(id);
      }
    }
  }

  const rawById = new Map<string, MemoryTrace>();
  const idsToLoadFromStore: string[] = [];
  for (const id of requestedIds) {
    if (hasIsDeleted && storeAccess.isDeleted!.call(store, id)) continue;
    idsToLoadFromStore.push(id);
  }

  const lookupScopes: Array<{ scope: MemoryScope; scopeId: string }> = [...eligibility.scopes];
  for (const { seed } of seeds) {
    if (
      seed.scope &&
      seed.scopeId &&
      !lookupScopes.some((s) => s.scope === seed.scope && s.scopeId === seed.scopeId)
    ) {
      lookupScopes.push({ scope: seed.scope, scopeId: seed.scopeId });
    }
  }

  if (idsToLoadFromStore.length > 0) {
    // Always route candidate neighbor IDs (including warm cache hits) through `loadTracesForRecall`
    // when available so cross-process durable deletions, supersessions, scope moves, and quarantines
    // are reconciled before admission, and cold vector-only stores hydrate missing neighbors by ID.
    if (hasLoadTraces) {
      let loadThrew = false;
      try {
        const { traces } = await storeAccess.loadTracesForRecall!.call(
          store,
          idsToLoadFromStore,
          { scopes: lookupScopes },
        );
        for (const [id, loaded] of traces) {
          if (!(hasIsDeleted && storeAccess.isDeleted!.call(store, id))) {
            rawById.set(id, loaded);
          }
        }
      } catch {
        loadThrew = true;
      }
      if (loadThrew) {
        const hasDurableBrain =
          typeof (store as { getBrain?: () => unknown }).getBrain === 'function' &&
          Boolean((store as { getBrain: () => unknown }).getBrain());
        if (!hasDurableBrain) {
          for (const id of idsToLoadFromStore) {
            if (hasIsDeleted && storeAccess.isDeleted!.call(store, id)) continue;
            const liveWarm = hasGetTrace ? storeAccess.getTrace!.call(store, id) : undefined;
            if (liveWarm) rawById.set(id, liveWarm);
            else if (knownCandidatesById?.has(id)) rawById.set(id, knownCandidatesById.get(id)!);
          }
        }
      }
    } else if (hasGetTrace) {
      for (const id of idsToLoadFromStore) {
        if (hasIsDeleted && storeAccess.isDeleted!.call(store, id)) continue;
        const loaded = storeAccess.getTrace!.call(store, id);
        if (loaded) rawById.set(id, loaded);
      }
    } else {
      for (const id of idsToLoadFromStore) {
        if (hasIsDeleted && storeAccess.isDeleted!.call(store, id)) continue;
        const known = knownCandidatesById?.get(id);
        if (known) rawById.set(id, known);
      }
    }
  }

  if (rawById.size === 0) {
    return {
      traces: working,
      diagnostics: { seedCount: seeds.length, insertedCount: 0, neighborIds: [] },
    };
  }

  // Score any raw (unscored or content-updated) loaded neighbor traces once.
  const scoredNeighborById = new Map<string, ScoredMemoryTrace>();
  const needsScoring: MemoryTrace[] = [];
  for (const [id, raw] of rawById) {
    const knownScored = knownCandidatesById?.get(id);
    if (knownScored && knownScored.content === raw.content) {
      scoredNeighborById.set(id, {
        ...raw,
        retrievalScore: knownScored.retrievalScore,
        ...(knownScored.rrfScore !== undefined ? { rrfScore: knownScored.rrfScore } : {}),
        scoreBreakdown: { ...knownScored.scoreBreakdown },
      });
    } else {
      needsScoring.push(raw);
    }
  }
  if (needsScoring.length > 0) {
    if (typeof storeAccess.scoreForRecall === 'function') {
      const scoredList = storeAccess.scoreForRecall.call(store, needsScoring, mood, {
        neutralMood: eligibility.neutralMood,
        ...(eligibility.scoringWeights !== undefined
          ? { scoringWeights: eligibility.scoringWeights }
          : {}),
        ...(eligibility.relationshipSalience !== undefined
          ? { relationshipSalience: eligibility.relationshipSalience }
          : {}),
        ...(eligibility.now !== undefined ? { now: eligibility.now } : {}),
      });
      for (const s of scoredList) {
        scoredNeighborById.set(s.id, s);
      }
    } else {
      for (const raw of needsScoring) {
        scoredNeighborById.set(raw.id, synthesizeNeighborScoredTrace(raw, 0.25));
      }
    }
  }

  const protectedIds = new Set<string>(eligibility.protectedIds ?? []);
  if (eligibility.excludeSeedIds) {
    for (const id of eligibility.excludeSeedIds) protectedIds.add(id);
  }
  const maxProtectedEpisodeSeeds =
    maxTotalTraces >= 2
      ? Math.max(1, maxTotalTraces - Math.max(1, Math.floor(maxTotalTraces / 3)))
      : 0;
  const seenEpisodeGroups = new Set<string>();
  for (const candidate of working.slice(0, maxTotalTraces)) {
    if (seenEpisodeGroups.size >= maxProtectedEpisodeSeeds) break;
    const ex = readTraceExchangeMetadata(candidate);
    const epId =
      typeof ex?.episodeGroupId === 'string' && ex.episodeGroupId.trim().length > 0
        ? ex.episodeGroupId
        : undefined;
    if (epId && !seenEpisodeGroups.has(epId)) {
      seenEpisodeGroups.add(epId);
      protectedIds.add(candidate.id);
    }
  }

  const insertedNeighborIds: string[] = [];

  for (const { seed, exchange, neighborIds } of seeds) {
    if (insertedNeighborIds.length >= maxNeighborSlots) break;
    // Ensure the seed is still present in `working`, then protect it and all of its eligible
    // in-window adjacent neighbors before inserting any missing neighbor of this seed.
    if (!working.some((t) => t.id === seed.id)) continue;
    protectedIds.add(seed.id);
    for (const neighborId of neighborIds) {
      const existingRaw = rawById.get(neighborId);
      if (
        working.some((t) => t.id === neighborId) &&
        existingRaw &&
        isEligibleNeighborForSeed(
          existingRaw,
          seed,
          exchange,
          storeAccess,
          store,
          eligibility,
        )
      ) {
        protectedIds.add(neighborId);
      }
    }

    for (const neighborId of neighborIds) {
      if (insertedNeighborIds.length >= maxNeighborSlots) break;
      // Never duplicate a trace already inside the top-K working list.
      if (working.some((t) => t.id === neighborId)) continue;

      const rawNeighbor = rawById.get(neighborId);
      const scoredNeighbor = scoredNeighborById.get(neighborId);
      if (!rawNeighbor || !scoredNeighbor) continue;
      if (
        !isEligibleNeighborForSeed(
          rawNeighbor,
          seed,
          exchange,
          storeAccess,
          store,
          eligibility,
        )
      ) {
        continue;
      }
      if (eligibility.isDuplicateOrExcluded?.(rawNeighbor, working)) {
        continue;
      }

      if (working.length >= maxTotalTraces) {
        // Evict the lowest-ranked unprotected tail item.
        let evictIdx = -1;
        for (let idx = working.length - 1; idx >= 0; idx--) {
          if (!protectedIds.has(working[idx].id)) {
            evictIdx = idx;
            break;
          }
        }
        if (evictIdx === -1) break;
        working.splice(evictIdx, 1);
      }

      const expandedTrace: ScoredMemoryTrace = {
        ...cloneScored(scoredNeighbor),
        retrievalScore: Math.min(seed.retrievalScore, scoredNeighbor.retrievalScore),
        expandedFrom: seed.id,
      };

      // Insert immediately after `seed` (and after any already-inserted `prev` neighbor of `seed`).
      let insertAfterIdx = working.findIndex((t) => t.id === seed.id);
      if (insertAfterIdx === -1) continue;
      while (
        insertAfterIdx + 1 < working.length &&
        working[insertAfterIdx + 1].expandedFrom === seed.id
      ) {
        insertAfterIdx += 1;
      }
      working.splice(insertAfterIdx + 1, 0, expandedTrace);
      protectedIds.add(expandedTrace.id);
      insertedNeighborIds.push(expandedTrace.id);
    }
  }

  return {
    traces: working,
    diagnostics: {
      seedCount: seeds.length,
      insertedCount: insertedNeighborIds.length,
      neighborIds: insertedNeighborIds,
    },
  };
}

/**
 * Optionally reorder the final `topK` retrieved traces chronologically ascending by
 * `(trace.createdAt, exchange.chunkIndex, originalRank)` while preserving each trace's
 * `retrievalScore` and `rrfScore`, stamping `isMostRecentInSet: true` on the latest-dated trace.
 */
export function applyRecallOutputOrdering(
  traces: readonly ScoredMemoryTrace[],
  orderOutput: RecallOutputOrdering | undefined,
): ScoredMemoryTrace[] {
  if (orderOutput !== 'chronological' || traces.length === 0) {
    return traces as ScoredMemoryTrace[];
  }

  const decorated = traces.map((trace, originalRank) => {
    const cloned = cloneScored(trace);
    delete cloned.isMostRecentInSet;
    const ex = readTraceExchangeMetadata(cloned);
    return {
      trace: cloned,
      createdAt: typeof cloned.createdAt === 'number' && Number.isFinite(cloned.createdAt) ? cloned.createdAt : 0,
      chunkIndex: ex?.chunkIndex,
      originalRank,
    };
  });

  decorated.sort((a, b) => {
    if (a.createdAt !== b.createdAt) {
      return a.createdAt - b.createdAt;
    }
    const aHasChunk = a.chunkIndex !== undefined;
    const bHasChunk = b.chunkIndex !== undefined;
    if (aHasChunk !== bHasChunk) {
      return aHasChunk ? -1 : 1;
    }
    if (a.chunkIndex !== undefined && b.chunkIndex !== undefined && a.chunkIndex !== b.chunkIndex) {
      return a.chunkIndex - b.chunkIndex;
    }
    return a.originalRank - b.originalRank;
  });

  decorated[decorated.length - 1].trace.isMostRecentInSet = true;
  return decorated.map((entry) => entry.trace);
}
