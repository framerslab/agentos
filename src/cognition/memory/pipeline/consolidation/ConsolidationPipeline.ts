/**
 * @fileoverview Consolidation Pipeline — background memory maintenance.
 *
 * Runs periodically (default: hourly) to maintain memory health:
 * 1. Decay sweep — apply Ebbinghaus to all traces, soft-delete below threshold
 * 2. Replay — re-process recent traces, find co-activation patterns, create graph edges
 * 3. Schema integration — cluster episodic traces, LLM-summarize into semantic nodes
 * 4. Conflict resolution — scan CONTRADICTS edges, resolve by confidence + personality
 * 5. Spaced repetition — boost traces past nextReinforcementAt
 * 6. Hybrid feature re-classification — if hybrid strategy, re-run LLM on keyword-only traces
 *
 * @module agentos/memory/consolidation/ConsolidationPipeline
 */

import type { MemoryTrace, MemoryType, MemoryScope } from '../../core/types.js';
import { isQuarantinedFromSemanticPromotion } from '../../core/types.js';
import type { ConsolidationConfig, DecayConfig, HexacoTraits } from '../../core/config.js';
import { DEFAULT_DECAY_CONFIG } from '../../core/config.js';
import { computeCurrentStrength, findPrunableTraces } from '../../core/decay/DecayModel.js';
import type { IMemoryGraph, MemoryCluster } from '../../retrieval/graph/IMemoryGraph.js';
import type { MechanismMetadata } from '../../mechanisms/types.js';
import type { MemoryStore } from '../../retrieval/store/MemoryStore.js';
import { traceOwnerOf } from '../../retrieval/store/tracePersistence.js';
import { CONVERSATION_SCOPE } from '../../retrieval/store/conversationScopeKey.js';
import { AsyncFactSupersession } from '../../retrieval/fact-supersession/AsyncFactSupersession.js';
import { sha256, uuid } from '../../core/util/crossPlatformCrypto.js';
import { createContentSafeConsole } from '../../../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('cognitive_memory');

/** Begins a summary's tag that marks the words of its sources, in the order of its `associatedTraceIds`. */
const SOURCE_MARKS = 'sources:';
/** How much of a text's hash marks it: enough to see that the text has changed. */
const MARK_LENGTH = 6;

function truncateProvenanceValue(text: string): string {
  let collapsed = '';
  let inSpace = true;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 32) {
      if (!inSpace && collapsed.length > 0) {
        collapsed += ' ';
        inSpace = true;
      }
    } else {
      collapsed += text[i]!;
      inSpace = false;
    }
  }
  const trimmed = collapsed.endsWith(' ') ? collapsed.slice(0, -1) : collapsed;
  return trimmed.length <= 60 ? trimmed : trimmed.slice(0, 60).trimEnd();
}

/** Append `value` to `list` (creating it if absent) without producing a duplicate. */
function uniqueAppend(list: string[] | undefined, value: string): string[] {
  if (!list) return [value];
  if (list.includes(value)) return list;
  return [...list, value];
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ConsolidationResult {
  /** Traces pruned (soft-deleted). */
  prunedCount: number;
  /** Co-activation edges created. */
  edgesCreated: number;
  /** Schema nodes created from episodic clusters. */
  schemasCreated: number;
  /** Conflicts resolved. */
  conflictsResolved: number;
  /** Traces reinforced via spaced repetition. */
  reinforcedCount: number;
  /** Total traces processed. */
  totalProcessed: number;
  /** Duration in ms. */
  durationMs: number;
  /** Archived traces dropped by retention sweep. */
  archivedPruned: number;
  /** Async (subject, predicate) supersessions applied during Step 4b scope sweep. */
  supersessionsApplied?: number;
  /** Optional persona drift proposals surfaced from CognitiveMechanismsEngine.onConsolidation(). */
  driftProposals?: import('../../mechanisms/PersonaDriftMechanism.js').PersonalityDriftProposal[];
}

export interface ConsolidationPipelineConfig {
  store: MemoryStore;
  graph?: IMemoryGraph;
  traits: HexacoTraits;
  agentId: string;
  decay?: Partial<DecayConfig>;
  consolidation?: Partial<ConsolidationConfig>;
  /** LLM invoker for schema integration (optional). */
  llmInvoker?: (systemPrompt: string, userPrompt: string) => Promise<string>;
  /** Optional cognitive mechanisms engine for consolidation-time hooks. */
  mechanismsEngine?: import('../../mechanisms/CognitiveMechanismsEngine.js').CognitiveMechanismsEngine;
  /** Optional memory archive for retention sweep (step 7). */
  archive?: import('../../archive/IMemoryArchive.js').IMemoryArchive;
  /** Retention configuration for the archive sweep. */
  archiveRetention?: import('../../archive/IMemoryArchive.js').MemoryArchiveRetentionConfig;
  /** Optional provider of per-user relationship deltas for the batch (returns undefined if batch mixes multiple users). */
  getRelationshipDeltas?: (
    batch: MemoryTrace[],
  ) => Promise<import('../../mechanisms/PersonaDriftMechanism.js').RelationshipDriftInput | undefined>;
  /** Optional shared async fact-supersession worker (owned by CognitiveMemoryManager when present). */
  asyncSupersession?: AsyncFactSupersession;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

type ResolvedConsolidationSettings = Required<Omit<ConsolidationConfig, 'asyncSupersession'>> &
  Pick<ConsolidationConfig, 'asyncSupersession'>;

const DEFAULT_CONSOLIDATION: ResolvedConsolidationSettings = {
  enabled: true,
  intervalMs: 3_600_000,
  maxTracesPerCycle: 500,
  mergeSimilarityThreshold: 0.92,
  minClusterSize: 5,
  // Facade-level lifecycle extensions — defaults match ExtendedConsolidationConfig.
  trigger: 'interval',
  every: 3_600_000,
  pruneThreshold: 0.05,
  mergeThreshold: 0.92,
  deriveInsights: true,
  maxDerivedPerCycle: 10,
};

// ---------------------------------------------------------------------------
// ConsolidationPipeline
// ---------------------------------------------------------------------------

export class ConsolidationPipeline {
  private config: ConsolidationPipelineConfig;
  private consolidationConfig: ResolvedConsolidationSettings;
  private decayConfig: DecayConfig;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastRunAt: number = 0;
  private readonly activeRuns = new Set<Promise<ConsolidationResult>>();
  private asyncSupersession: AsyncFactSupersession | null;
  private readonly ownsAsyncSupersession: boolean;

  constructor(config: ConsolidationPipelineConfig) {
    this.config = config;
    this.consolidationConfig = {
      ...DEFAULT_CONSOLIDATION,
      ...config.consolidation,
    };
    this.decayConfig = { ...DEFAULT_DECAY_CONFIG, ...config.decay };
    if (config.asyncSupersession) {
      this.asyncSupersession = config.asyncSupersession;
      this.ownsAsyncSupersession = false;
    } else if (config.consolidation?.asyncSupersession?.enabled !== false) {
      this.asyncSupersession = this.createOwnedAsyncSupersession();
      this.ownsAsyncSupersession = true;
    } else {
      this.asyncSupersession = null;
      this.ownsAsyncSupersession = false;
    }
  }

  private createOwnedAsyncSupersession(): AsyncFactSupersession {
    return new AsyncFactSupersession({
      store: this.config.store,
      graph: () => this.config.graph ?? null,
      config: this.config.consolidation?.asyncSupersession,
    });
  }

  private ensureOwnedAsyncSupersessionReady(): void {
    if (this.ownsAsyncSupersession && (!this.asyncSupersession || this.asyncSupersession.isStopped())) {
      this.asyncSupersession = this.createOwnedAsyncSupersession();
    }
  }

  /**
   * Start the periodic consolidation timer.
   *
   * The timer is `.unref()`'d so it does NOT keep the Node event loop
   * alive on its own. Long-running agents keep the process alive
   * through their own mechanisms (HTTP server, message bus, etc.);
   * short-lived contexts (benches, scripts) can exit cleanly once
   * their meaningful work completes. Callers that need a guaranteed
   * consolidation cycle before shutdown should call `runConsolidation()`
   * directly or trigger it via {@link CognitiveMemoryManager.runConsolidation}.
   */
  start(): void {
    if (this.timer) return;
    this.ensureOwnedAsyncSupersessionReady();
    this.timer = setInterval(
      () => {
        void this.run().catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(`[ConsolidationPipeline] periodic cycle failed: ${message}`);
        });
      },
      this.consolidationConfig.intervalMs,
    );
    // Allow Node to exit even if the timer is pending. Works on both
    // Node and jsdom; has no effect in the browser.
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * Stop the periodic consolidation timer.
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.ownsAsyncSupersession) {
      this.asyncSupersession?.stop();
    }
  }

  /**
   * Wait for every consolidation cycle admitted before or during the drain.
   * Call {@link stop} first when shutting down to prevent new timer cycles.
   */
  async waitForIdle(): Promise<void> {
    while (this.activeRuns.size > 0) {
      await Promise.allSettled([...this.activeRuns]);
    }
    if (this.ownsAsyncSupersession) {
      await this.asyncSupersession?.waitForIdle();
    }
  }

  /**
   * Run a single consolidation cycle.
   */
  async run(): Promise<ConsolidationResult> {
    const cycle = this.runCycle();
    this.activeRuns.add(cycle);
    try {
      return await cycle;
    } finally {
      this.activeRuns.delete(cycle);
    }
  }

  private async runCycle(): Promise<ConsolidationResult> {
    const startTime = Date.now();
    const result: ConsolidationResult = {
      prunedCount: 0,
      edgesCreated: 0,
      schemasCreated: 0,
      conflictsResolved: 0,
      reinforcedCount: 0,
      totalProcessed: 0,
      durationMs: 0,
      archivedPruned: 0,
    };

    const now = Date.now();

    // Gather traces from the store (scope: user for this agent)
    const traces = await this.config.store.getByScope('user' as MemoryScope, this.config.agentId);
    const batch = traces.slice(0, this.consolidationConfig.maxTracesPerCycle);
    result.totalProcessed = batch.length;

    // --- Step 1: Decay sweep ---
    result.prunedCount = await this.decaySweep(batch, now);

    // --- Step 2: Co-activation replay ---
    if (this.config.graph) {
      result.edgesCreated = await this.replayCoActivation(batch, now);
    }

    // --- Step 3: Schema integration ---
    if (this.config.graph && this.config.llmInvoker) {
      result.schemasCreated = await this.schemaIntegration();
    }

    // --- Step 4: Conflict resolution ---
    if (this.config.graph) {
      result.conflictsResolved = await this.resolveConflicts(batch);
    }

    // --- Step 4b: Async (subject, predicate) supersession sweep over known scopes (bounded by maxTracesPerCycle) ---
    this.ensureOwnedAsyncSupersessionReady();
    if (this.asyncSupersession && typeof this.config.store.listKnownScopes === 'function') {
      const sweep = await this.asyncSupersession.sweepAllKnownScopes({
        maxTraces: this.consolidationConfig.maxTracesPerCycle,
      });
      result.supersessionsApplied = sweep.supersessionsApplied;
    }

    // --- Step 5: Spaced repetition reinforcement ---
    result.reinforcedCount = await this.spacedRepetitionSweep(batch, now);

    // --- Step 6: Cognitive mechanisms (temporal gist, source decay, emotion regulation) ---
    if (this.config.mechanismsEngine) {
      const llmFn = this.config.llmInvoker
        ? (prompt: string) => this.config.llmInvoker!('You are a memory consolidation assistant.', prompt)
        : undefined;
      const relationshipDeltas = await this.config.getRelationshipDeltas?.(batch);
      const mechResult = await this.config.mechanismsEngine.onConsolidation(
        batch,
        llmFn,
        relationshipDeltas,
      );
      if (mechResult.driftProposals.length > 0) {
        result.driftProposals = mechResult.driftProposals;
      }
    }

    // --- Step 7: Prune archive (retention sweep with access-log awareness) ---
    result.archivedPruned = 0;
    if (this.config.archive) {
      const maxAgeMs = this.config.archiveRetention?.maxAgeMs ?? 365 * 86_400_000;
      const candidates = await this.config.archive.list({ olderThanMs: maxAgeMs });

      for (const candidate of candidates) {
        // Skip traces that were recently rehydrated — they're still in active use
        const lastAccess = await this.config.archive.lastAccessedAt(candidate.traceId);
        if (lastAccess !== null && (Date.now() - lastAccess) < maxAgeMs) {
          continue;
        }
        await this.config.archive.drop(candidate.traceId);
        result.archivedPruned++;
      }
    }

    result.durationMs = Date.now() - startTime;
    this.lastRunAt = now;
    return result;
  }

  /** Get timestamp of last consolidation run. */
  getLastRunAt(): number {
    return this.lastRunAt;
  }

  // =========================================================================
  // Step 1: Decay sweep
  // =========================================================================

  private async decaySweep(traces: MemoryTrace[], now: number): Promise<number> {
    const prunable = findPrunableTraces(traces, now, this.decayConfig);
    for (const traceId of prunable) {
      await this.config.store.softDelete(traceId);
    }
    return prunable.length;
  }

  // =========================================================================
  // Step 2: Co-activation replay
  // =========================================================================

  private async replayCoActivation(traces: MemoryTrace[], now: number): Promise<number> {
    if (!this.config.graph) return 0;

    let edgesCreated = 0;
    const recentTraces = traces.filter(
      (t) => t.isActive && !isQuarantinedFromSemanticPromotion(t) && (now - t.createdAt) < 86_400_000, // last 24 hours
    );

    // Find traces that share entities → create SHARED_ENTITY edges
    const entityIndex = new Map<string, string[]>();
    for (const trace of recentTraces) {
      for (const entity of trace.entities) {
        const list = entityIndex.get(entity) ?? [];
        list.push(trace.id);
        entityIndex.set(entity, list);
      }
    }

    for (const [, traceIds] of entityIndex) {
      if (traceIds.length < 2) continue;
      for (let i = 0; i < traceIds.length && i < 10; i++) {
        for (let j = i + 1; j < traceIds.length && j < 10; j++) {
          if (this.config.graph.hasNode(traceIds[i]) && this.config.graph.hasNode(traceIds[j])) {
            await this.config.graph.addEdge({
              sourceId: traceIds[i],
              targetId: traceIds[j],
              type: 'SHARED_ENTITY',
              weight: 0.5,
              createdAt: now,
            });
            edgesCreated++;
          }
        }
      }
    }

    // Find temporally adjacent traces → create TEMPORAL_SEQUENCE edges
    const sorted = [...recentTraces].sort((a, b) => a.createdAt - b.createdAt);
    for (let i = 0; i < sorted.length - 1; i++) {
      const gap = sorted[i + 1].createdAt - sorted[i].createdAt;
      if (gap < 300_000) { // Within 5 minutes
        if (this.config.graph.hasNode(sorted[i].id) && this.config.graph.hasNode(sorted[i + 1].id)) {
          await this.config.graph.addEdge({
            sourceId: sorted[i].id,
            targetId: sorted[i + 1].id,
            type: 'TEMPORAL_SEQUENCE',
            weight: 0.3,
            createdAt: now,
          });
          edgesCreated++;
        }
      }
    }

    return edgesCreated;
  }

  // =========================================================================
  // Step 3: Schema integration
  // =========================================================================

  private isSchema(trace: MemoryTrace): boolean {
    return trace.id?.startsWith('schema_') && trace.tags.includes('schema') && trace.tags.includes('consolidated');
  }

  private schemaSource(id: string): MemoryTrace | undefined {
    const trace = this.config.store.getTrace(id);
    if (!trace || trace.isActive === false || trace.scope === CONVERSATION_SCOPE ||
        this.isSchema(trace) || isQuarantinedFromSemanticPromotion(trace)) return;
    return trace;
  }

  private *schemaGroups(clusters: MemoryCluster[]) {
    for (const cluster of clusters) {
      const byOwner = new Map<string, string[]>();
      for (const id of cluster.memberIds) {
        const trace = this.schemaSource(id);
        if (!trace) continue;
        const { key } = traceOwnerOf(trace, this.config.agentId);
        const ids = byOwner.get(key);
        if (ids) ids.push(id);
        else byOwner.set(key, [id]);
      }
      yield* byOwner.values();
    }
  }

  private schemaSources(ids: string[]) {
    const notes: MemoryTrace[] = [];
    let owner: ReturnType<typeof traceOwnerOf> | undefined;
    for (const id of ids) {
      const trace = this.schemaSource(id);
      if (!trace) continue;
      const current = traceOwnerOf(trace, this.config.agentId);
      if (owner && current.key !== owner.key) return;
      owner = current;
      notes.push(trace);
    }
    if (owner && notes.length >= this.consolidationConfig.minClusterSize) return { owner, notes };
  }

  /** A short mark of each note's words, one after the other. A note that time has shortened keeps its first mark. */
  private async marksOf(notes: MemoryTrace[]): Promise<string> {
    const hashes = await Promise.all(notes.map(async ({ content, structuredData }) => {
      const hash = await sha256(content);
      const gist = structuredData?.mechanismMetadata as MechanismMetadata | undefined;
      return gist?.gistHash === hash && gist.originalContentHash ? gist.originalContentHash : hash;
    }));
    return hashes.map((hash) => hash.slice(0, MARK_LENGTH)).join('');
  }

  /**
   * Whether a summary was made of the words its sources have now. A source that is gone, or that this process has not
   * loaded, says nothing against it, and neither does a summary of an earlier release, which marks no words.
   */
  private async stands({ tags, associatedTraceIds }: MemoryTrace): Promise<boolean> {
    const marks = tags.find((tag) => tag.startsWith(SOURCE_MARKS))?.slice(SOURCE_MARKS.length);
    if (marks === undefined) return true;
    for (const [index, id] of associatedTraceIds.entries()) {
      const source = this.config.store.getTrace(id);
      if (!source?.isActive) continue;
      if ((await this.marksOf([source])) !== marks.slice(index * MARK_LENGTH, (index + 1) * MARK_LENGTH)) return false;
    }
    return true;
  }

  private async schemaIntegration(): Promise<number> {
    if (!this.config.graph || !this.config.llmInvoker) return 0;

    const clusters = await this.config.graph.detectClusters(this.consolidationConfig.minClusterSize);
    let schemasCreated = 0;

    // Listed once, and again after each model call: another cycle can have written one meanwhile.
    const listSummaries = () => (this.config.store.listTraces?.({ activeOnly: true, type: 'semantic' }) ?? [])
      .filter((trace) => this.isSchema(trace));
    let summaries = listSummaries();
    const summariesOf = (key: string) => summaries.filter((trace) => traceOwnerOf(trace, this.config.agentId).key === key);
    // A summary can still cover a group even if the graph put it in another cluster.
    const covered = async (key: string, members: string[]): Promise<boolean> => {
      for (const summary of summariesOf(key)) {
        if (members.every((id) => summary.associatedTraceIds.includes(id)) && (await this.stands(summary))) return true;
      }
      return false;
    };

    for (const ids of this.schemaGroups(clusters)) {
      const sources = this.schemaSources(ids);
      if (!sources) continue;
      const members = sources.notes.map((note) => note.id);
      if (await covered(sources.owner.key, members)) continue;
      const marks = await this.marksOf(sources.notes);

      let summary: string;
      try {
        summary = await this.config.llmInvoker(
          'Summarize the following related memories into a single semantic knowledge statement. Be concise (1-2 sentences). Output only the summary.',
          sources.notes.map((note) => note.content).join('\n---\n'),
        );
      } catch {
        // LLM synthesis is optional; persistence failures below are not.
        continue;
      }
      if (!summary.trim()) continue;

      // The answer holds for the notes as they were asked about.
      const current = this.schemaSources(members);
      if (!current || current.notes.length !== members.length || (await this.marksOf(current.notes)) !== marks) continue;
      const { scopeId, named, key } = current.owner;
      summaries = listSummaries();
      if (await covered(key, members)) continue;
      const scope = current.owner.scope as MemoryScope;

      // Store as a new semantic trace. Failures here propagate so callers can
      // distinguish a durable-memory fault from an optional LLM miss.
      const now = Date.now();
      const schemaTrace: MemoryTrace = {
        id: `schema_${now}_${schemasCreated}_${uuid()}`,
        type: 'semantic',
        scope,
        scopeId,
        ...named,
        content: summary.trim(),
        entities: [],
        tags: ['schema', 'consolidated', SOURCE_MARKS + marks],
        provenance: {
          sourceType: 'reflection',
          sourceTimestamp: now,
          confidence: 0.8,
          verificationCount: members.length,
        },
        emotionalContext: { valence: 0, arousal: 0, dominance: 0, intensity: 0, gmiMood: '' },
        encodingStrength: 0.7,
        stability: 7_200_000, // 2 hours (schemas are more stable)
        retrievalCount: 0,
        lastAccessedAt: now,
        accessCount: 0,
        reinforcementInterval: 7_200_000,
        associatedTraceIds: members,
        createdAt: now,
        updatedAt: now,
        consolidatedAt: now,
        isActive: true,
      };

      await this.config.store.store(schemaTrace);
      // The new summary stands for an older one of no other notes. One made of words a note no longer has also goes when
      // its other notes are gone.
      for (const older of summariesOf(key)) {
        const ids = older.associatedTraceIds;
        const stale = !(await this.stands(older));
        if (ids.length && ids.every((id) => members.includes(id) || (stale && this.config.store.getTrace(id)?.isActive === false))) {
          await this.config.store.softDelete(older.id);
        }
      }
      summaries = listSummaries();

      // Add SCHEMA_INSTANCE edges from cluster members to schema
      if (this.config.graph) {
        await this.config.graph.addNode(schemaTrace.id, {
          type: 'semantic',
          scope,
          scopeId,
          strength: 0.7,
          createdAt: now,
        });

        for (const memberId of members) {
          if (this.config.graph.hasNode(memberId)) {
            await this.config.graph.addEdge({
              sourceId: memberId,
              targetId: schemaTrace.id,
              type: 'SCHEMA_INSTANCE',
              weight: 0.6,
              createdAt: now,
            });
          }
        }
      }

      schemasCreated++;
    }

    return schemasCreated;
  }

  // =========================================================================
  // Step 4: Conflict resolution
  // =========================================================================

  private async resolveConflicts(traces: MemoryTrace[]): Promise<number> {
    if (!this.config.graph) return 0;

    const clamp = (v: number | undefined): number => v == null ? 0.5 : Math.max(0, Math.min(1, v));
    const honesty = clamp(this.config.traits.honesty);
    let resolved = 0;

    /**
     * Record the contradiction relationship on both sides before discarding the
     * loser. The winner gains the loser in its `contradictedBy` list so future
     * readers know which memory tried to dispute it; the loser keeps the symmetric
     * record so a forensic inspection of an inactive trace explains what won.
     * Both updates also bump `lastVerifiedAt` because the conflict resolution
     * pass is itself a verification event for the winner.
     *
     * In-memory mutation only for now — the SQL schema does not yet have a
     * column for `contradictedBy`/`lastVerifiedAt`, so this audit trail is
     * scoped to the current process. Durable persistence is a follow-up.
     */
    const recordContradiction = (winner: MemoryTrace, loser: MemoryTrace): void => {
      const now = Date.now();
      winner.provenance.contradictedBy = uniqueAppend(
        winner.provenance.contradictedBy,
        loser.id,
      );
      winner.provenance.lastVerifiedAt = now;
      loser.provenance.contradictedBy = uniqueAppend(
        loser.provenance.contradictedBy,
        winner.id,
      );
      loser.provenance.lastVerifiedAt = now;
    };

    const supersededInRun = new Set<string>();
    const supersedeLoser = async (winner: MemoryTrace, loser: MemoryTrace): Promise<boolean> => {
      const now = Date.now();
      if (typeof this.config.store.applySupersession === 'function') {
        const res = await this.config.store.applySupersession(
          winner.id,
          loser.id,
          {
            traceId: loser.id,
            currentTraceId: winner.id,
            previousValue: truncateProvenanceValue(loser.content),
            currentValue: truncateProvenanceValue(winner.content),
            previousTimestamp: loser.createdAt,
            supersededAt: now,
          },
          {
            mode: 'whole-trace',
            allowOlderWinner: true,
            provenanceAudit: {
              contradictedByEachOther: true,
              verifiedAt: now,
            },
          },
        );
        if (!res.applied) {
          // Honor scope, user, filing-subject, and winner-liveness fences without soft-deleting or writing audit noise.
          return false;
        }
        // Keep in-memory mock/un-cached provenance aligned when the store mock did not mutate cached provenance.
        winner.provenance.contradictedBy = uniqueAppend(winner.provenance.contradictedBy, loser.id);
        winner.provenance.lastVerifiedAt = now;
        loser.provenance.contradictedBy = uniqueAppend(loser.provenance.contradictedBy, winner.id);
        loser.provenance.lastVerifiedAt = now;
        supersededInRun.add(loser.id);
        return true;
      }

      // Compatibility fallback for minimal test/custom stores lacking `applySupersession`.
      recordContradiction(winner, loser);
      await this.config.store.persistTraceMetadata(winner.id);
      await this.config.store.persistTraceMetadata(loser.id);
      await this.config.store.softDelete(loser.id);
      supersededInRun.add(loser.id);
      return true;
    };

    for (const trace of traces) {
      if (isQuarantinedFromSemanticPromotion(trace)) continue;
      if (!trace.isActive || trace.supersededBy || supersededInRun.has(trace.id)) continue;
      const conflicts = this.config.graph.getConflicts(trace.id);

      for (const conflict of conflicts) {
        if (supersededInRun.has(trace.id) || trace.supersededBy || !trace.isActive) break;
        const otherId = conflict.sourceId === trace.id ? conflict.targetId : conflict.sourceId;
        if (supersededInRun.has(otherId)) continue;
        const other = this.config.store.getTrace(otherId);
        if (!other || !other.isActive || other.supersededBy || isQuarantinedFromSemanticPromotion(other)) continue;

        // Determine which trace to keep
        if (honesty > 0.6) {
          // High honesty: prefer newer information
          const loser = trace.createdAt > other.createdAt ? other : trace;
          const winner = loser === trace ? other : trace;
          if (await supersedeLoser(winner, loser)) {
            resolved++;
          }
        } else {
          // Default: prefer higher confidence
          if (Math.abs(trace.provenance.confidence - other.provenance.confidence) > 0.2) {
            const loser = trace.provenance.confidence < other.provenance.confidence ? trace : other;
            const winner = loser === trace ? other : trace;
            if (await supersedeLoser(winner, loser)) {
              resolved++;
            }
          }
          // If confidence is similar, let both coexist
        }
      }
    }

    return resolved;
  }

  // =========================================================================
  // Step 5: Spaced repetition sweep
  // =========================================================================

  private async spacedRepetitionSweep(traces: MemoryTrace[], now: number): Promise<number> {
    let reinforced = 0;

    for (const trace of traces) {
      if (!trace.isActive || trace.supersededBy) continue;
      if (!trace.nextReinforcementAt) continue;
      if (now < trace.nextReinforcementAt) continue;

      // Boost the trace via recordAccess
      await this.config.store.recordAccess(trace.id);
      reinforced++;
    }

    return reinforced;
  }
}
