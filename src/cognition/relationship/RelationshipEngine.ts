/**
 * @fileoverview Stateful orchestrator for per-user and peer-agent relationships.
 *
 * Combines storage (Brain-backed SQL, standalone SQL, or explicit in-memory),
 * dialect-aware LRU caching (30s SQLite/RAM, 0ms Postgres), tracked-async write
 * queue with drain() before GDPR erasure, MemoryPolicy & ForgottenLedger
 * guardedWrite fences, pre-scoring fail-closed crisis hooks, pure timestamp
 * disclosure cadence, and consolidation drift window aggregation.
 *
 * @module agentos/cognition/relationship/RelationshipEngine
 */

import type { HexacoTraitKey, HexacoTraitValues } from '../substrate/personas/hexaco.js';
import type { RelationshipDriftInput } from '../memory/mechanisms/PersonaDriftMechanism.js';
import type { ForgottenLedger } from '../memory/suppression/ForgottenLedger.js';
import { guardedWrite } from '../memory/suppression/guardedWrite.js';
import { listedErrorFields } from '../../core/logging/events.js';
import { resolveRelationshipConfig } from './profiles.js';
import { scoreTurn } from './scoring.js';
import {
  applyDecay,
  applyDelta,
  clampDriftInput,
  createBaselineSnapshot,
  deriveMemorySalience,
  derivePadOffset,
  renderPromptPosture,
  resolveHexacoMap,
} from './transitions.js';
import {
  formatRelationshipExport,
  InMemoryRelationshipStore,
  relationshipLog,
} from './RelationshipStore.js';
import {
  RELATIONSHIP_BOUNDARY_RULE_MAX,
  RELATIONSHIP_EVENT_SOURCES,
  RELATIONSHIP_KEY_REGEX,
  RELATIONSHIP_MILESTONE_LABEL_MAX,
  RELATIONSHIP_REASON_CODE_REGEX,
  type CrisisSignalResult,
  type ExportedRelationshipState,
  type IRelationshipStore,
  type RelationshipCounterpartyKind,
  type RelationshipDeltas,
  type RelationshipEvaluatorResult,
  type RelationshipEventInput,
  type RelationshipEventRecord,
  type RelationshipEventSource,
  type RelationshipGmiEventHint,
  type RelationshipMetrics,
  type RelationshipOption,
  type RelationshipSnapshot,
  type RelationshipTurnObserveResult,
  type RelationshipTurnPrepResult,
  type ResolvedRelationshipConfig,
} from './types.js';

const DEFAULT_SQLITE_CACHE_TTL_MS = 30_000;
const EMPTY_PROMISE_SET: ReadonlySet<Promise<void>> = Object.freeze(new Set<Promise<void>>());
const VALID_SOURCES = new Set<string>(RELATIONSHIP_EVENT_SOURCES);

export type RelationshipLedgerLike = Pick<ForgottenLedger, 'isForgotten'> & {
  ledger?: ForgottenLedger;
};

export interface RelationshipEngineOptions {
  /** Brain tenant identifier (defaults to `'default'`). */
  brainId?: string;
  /** Stable agent identifier. */
  agentId: string;
  /** Relationship configuration or already-resolved config. */
  config: RelationshipOption | ResolvedRelationshipConfig;
  /** Agent HEXACO personality traits for sensitivity scaling. */
  hexaco?: HexacoTraitValues | null;
  /** Explicit store override (defaults to `config.store` or `InMemoryRelationshipStore`). */
  store?: IRelationshipStore;
  /** Optional `MemoryPolicy` / suppression predicate (fail-closed on `false` or throw). */
  isUserAllowed?: (userId: string) => boolean | Promise<boolean>;
  /** Optional `ForgottenLedger` used to fence every `'user'` write via `guardedWrite`. */
  ledger?: RelationshipLedgerLike;
  /** Whether the store is a custom non-Brain external store needing `afterParts` erasure. */
  isCustomExternalStore?: boolean;
}

interface TtlCacheEntry {
  readonly snapshot: RelationshipSnapshot;
  readonly expiresAtMs: number;
}

interface ObservedEntry {
  readonly snapshot: RelationshipSnapshot | null;
  readonly suppressed: boolean;
}

interface SessionDisclosureState {
  firstTurnAtMs: number;
  lastDisclosedAtMs: number;
}

function assertNonEmptyId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`relationship: ${field} must be a non-empty string`);
  }
  return value;
}

function assertFiniteTimestamp(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`relationship: ${field} must be a finite number`);
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function isResolvedConfig(
  input: RelationshipOption | ResolvedRelationshipConfig,
): input is ResolvedRelationshipConfig {
  return (
    typeof input === 'object' &&
    input !== null &&
    'neutralTerms' in input &&
    input.neutralTerms instanceof Set &&
    'axes' in input &&
    'consumers' in input
  );
}

/**
 * Per-user and peer-agent RelationshipEngine orchestrator.
 */
export class RelationshipEngine {
  readonly brainId: string;
  readonly agentId: string;
  readonly config: ResolvedRelationshipConfig;
  readonly store: IRelationshipStore;
  readonly isCustomExternalStore: boolean;

  private readonly hexaco: Readonly<Record<HexacoTraitKey, number>>;
  private readonly isUserAllowed?: (userId: string) => boolean | Promise<boolean>;
  private readonly ledger?: RelationshipLedgerLike;

  private readonly ttlCache = new Map<string, TtlCacheEntry>();
  private readonly lastObservedSnapshots = new Map<string, ObservedEntry>();
  private readonly sessionDisclosureState = new Map<string, SessionDisclosureState>();
  private readonly pendingWrites = new Map<string, Set<Promise<void>>>();
  private readonly lastConsolidationAtMs = new Map<string, number>();
  private mostRecentUserId: string | null = null;

  private metricsState = {
    readCount: 0,
    writeCount: 0,
    cacheHits: 0,
    cacheMisses: 0,
    skippedNoOpCount: 0,
    casConflictRetries: 0,
    writeFailureCount: 0,
    crisisBypassCount: 0,
    disclosureDueCount: 0,
  };

  constructor(options: RelationshipEngineOptions) {
    this.brainId = assertNonEmptyId(options.brainId ?? 'default', 'brainId');
    this.agentId = assertNonEmptyId(options.agentId, 'agentId');

    const resolved = isResolvedConfig(options.config)
      ? options.config
      : resolveRelationshipConfig(options.config);
    if (!resolved) {
      throw new TypeError('relationship: RelationshipEngine requires an enabled configuration');
    }

    this.config = resolved;
    this.store = options.store ?? resolved.store ?? new InMemoryRelationshipStore();
    this.isCustomExternalStore = options.isCustomExternalStore ?? false;
    this.hexaco = Object.freeze(resolveHexacoMap(options.hexaco));
    this.isUserAllowed = options.isUserAllowed;
    this.ledger = options.ledger;
  }

  private nowMs(): number {
    return this.config.nowMs();
  }

  private effectiveCacheTtlMs(): number {
    if (this.config.cacheTtlMs !== undefined) {
      return this.config.cacheTtlMs;
    }
    return this.store.dialect === 'postgres' ? 0 : DEFAULT_SQLITE_CACHE_TTL_MS;
  }

  private cacheKey(counterpartyKind: RelationshipCounterpartyKind, counterpartyId: string): string {
    return JSON.stringify([this.brainId, this.agentId, counterpartyKind, counterpartyId]);
  }

  private getFromTtlCache(
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    now: number,
  ): RelationshipSnapshot | null {
    const ttl = this.effectiveCacheTtlMs();
    if (ttl <= 0) return null;
    const key = this.cacheKey(counterpartyKind, counterpartyId);
    const entry = this.ttlCache.get(key);
    if (!entry) return null;
    if (now >= entry.expiresAtMs) {
      this.ttlCache.delete(key);
      return null;
    }
    // Refresh LRU order
    this.ttlCache.delete(key);
    this.ttlCache.set(key, entry);
    return entry.snapshot;
  }

  private setInTtlCache(
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    snapshot: RelationshipSnapshot,
    now: number,
  ): void {
    const ttl = this.effectiveCacheTtlMs();
    if (ttl <= 0) return;
    const key = this.cacheKey(counterpartyKind, counterpartyId);
    this.ttlCache.delete(key);
    this.ttlCache.set(key, { snapshot, expiresAtMs: now + ttl });
    while (this.ttlCache.size > this.config.cacheMaxEntries) {
      const oldest = this.ttlCache.keys().next().value;
      if (oldest === undefined) break;
      this.ttlCache.delete(oldest);
    }
  }

  private setObservedEntry(userId: string, entry: ObservedEntry): void {
    this.lastObservedSnapshots.delete(userId);
    this.lastObservedSnapshots.set(userId, entry);
    this.mostRecentUserId = userId;
    while (this.lastObservedSnapshots.size > this.config.cacheMaxEntries) {
      const oldest = this.lastObservedSnapshots.keys().next().value;
      if (oldest === undefined) break;
      this.lastObservedSnapshots.delete(oldest);
      if (this.mostRecentUserId === oldest) {
        this.mostRecentUserId = null;
      }
    }
  }

  private reportHookError(error: unknown, counterpartyKind: RelationshipCounterpartyKind): void {
    relationshipLog.warn('relationship.storage_failed', {
      operation: 'hook',
      ...listedErrorFields(error),
    });
    if (this.config.onError) {
      try {
        this.config.onError(asError(error), { operation: 'hook', counterpartyKind });
      } catch {
        // Never allow an onError callback failure to crash the turn.
      }
    }
  }

  private async checkUserAllowed(userId: string): Promise<boolean> {
    if (this.ledger) {
      try {
        if (await this.ledger.isForgotten({ kind: 'user', id: userId })) {
          return false;
        }
      } catch {
        return false;
      }
    }
    if (this.isUserAllowed) {
      try {
        const allowed = await this.isUserAllowed(userId);
        return allowed === true;
      } catch {
        return false;
      }
    }
    return true;
  }

  private validateEventInput(
    input: RelationshipEventInput | RelationshipEvaluatorResult,
    allowOptionalSource: boolean,
  ): void {
    if (!isPlainObject(input)) {
      throw new TypeError('relationship: event input must be a plain object');
    }
    if (typeof input.reasonCode !== 'string' || !RELATIONSHIP_REASON_CODE_REGEX.test(input.reasonCode)) {
      throw new TypeError(
        `relationship: reasonCode must match ${RELATIONSHIP_REASON_CODE_REGEX}`,
      );
    }
    if ('source' in input && input.source !== undefined) {
      if (typeof input.source !== 'string' || !VALID_SOURCES.has(input.source)) {
        throw new TypeError(`relationship: invalid source '${String(input.source)}'`);
      }
    } else if (!allowOptionalSource) {
      throw new TypeError('relationship: source is required');
    }
    if ('nowMs' in input && input.nowMs !== undefined) {
      assertFiniteTimestamp(input.nowMs, 'nowMs');
    }

    if (input.deltas !== undefined) {
      if (!isPlainObject(input.deltas)) {
        throw new TypeError('relationship: deltas must be a plain object');
      }
      for (const axis of ['trust', 'respect', 'affection', 'tension'] as const) {
        const val = input.deltas[axis];
        if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val))) {
          throw new RangeError(`relationship: deltas.${axis} must be a finite number`);
        }
      }
      if (input.deltas.customAxes !== undefined) {
        if (!isPlainObject(input.deltas.customAxes)) {
          throw new TypeError('relationship: deltas.customAxes must be a plain object');
        }
        for (const [key, val] of Object.entries(input.deltas.customAxes)) {
          if (!Object.prototype.hasOwnProperty.call(this.config.customAxes, key)) {
            throw new TypeError(`relationship: undeclared customAxes key '${key}'`);
          }
          if (typeof val !== 'number' || !Number.isFinite(val)) {
            throw new RangeError(`relationship: deltas.customAxes.${key} must be a finite number`);
          }
        }
      }
    }

    if (input.addMilestones !== undefined) {
      if (!Array.isArray(input.addMilestones)) {
        throw new TypeError('relationship: addMilestones must be an array');
      }
      for (let i = 0; i < input.addMilestones.length; i += 1) {
        const m = input.addMilestones[i];
        if (!isPlainObject(m)) {
          throw new TypeError(`relationship: addMilestones[${i}] must be an object`);
        }
        if (typeof m.id !== 'string' || !RELATIONSHIP_KEY_REGEX.test(m.id)) {
          throw new TypeError(`relationship: addMilestones[${i}].id must match ${RELATIONSHIP_KEY_REGEX}`);
        }
        if (typeof m.label !== 'string' || m.label.trim().length === 0) {
          throw new TypeError(`relationship: addMilestones[${i}].label must be a non-empty string`);
        }
        if (m.label.length > RELATIONSHIP_MILESTONE_LABEL_MAX) {
          throw new RangeError(
            `relationship: addMilestones[${i}].label exceeds max length ${RELATIONSHIP_MILESTONE_LABEL_MAX}`,
          );
        }
      }
    }

    if ('supersedeMilestones' in input && input.supersedeMilestones !== undefined) {
      if (!Array.isArray(input.supersedeMilestones)) {
        throw new TypeError('relationship: supersedeMilestones must be an array');
      }
      for (let i = 0; i < input.supersedeMilestones.length; i += 1) {
        const s = input.supersedeMilestones[i];
        if (!isPlainObject(s)) {
          throw new TypeError(`relationship: supersedeMilestones[${i}] must be an object`);
        }
        if (typeof s.id !== 'string' || !RELATIONSHIP_KEY_REGEX.test(s.id)) {
          throw new TypeError(`relationship: supersedeMilestones[${i}].id is invalid`);
        }
        if (typeof s.supersededBy !== 'string' || !RELATIONSHIP_KEY_REGEX.test(s.supersededBy)) {
          throw new TypeError(`relationship: supersedeMilestones[${i}].supersededBy is invalid`);
        }
      }
    }

    if (input.addBoundaries !== undefined) {
      if (!Array.isArray(input.addBoundaries)) {
        throw new TypeError('relationship: addBoundaries must be an array');
      }
      for (let i = 0; i < input.addBoundaries.length; i += 1) {
        const b = input.addBoundaries[i];
        if (!isPlainObject(b)) {
          throw new TypeError(`relationship: addBoundaries[${i}] must be an object`);
        }
        if (typeof b.id !== 'string' || !RELATIONSHIP_KEY_REGEX.test(b.id)) {
          throw new TypeError(`relationship: addBoundaries[${i}].id must match ${RELATIONSHIP_KEY_REGEX}`);
        }
        if (typeof b.rule !== 'string' || b.rule.trim().length === 0) {
          throw new TypeError(`relationship: addBoundaries[${i}].rule must be a non-empty string`);
        }
        if (b.rule.length > RELATIONSHIP_BOUNDARY_RULE_MAX) {
          throw new RangeError(
            `relationship: addBoundaries[${i}].rule exceeds max length ${RELATIONSHIP_BOUNDARY_RULE_MAX}`,
          );
        }
        if (b.locked !== undefined && typeof b.locked !== 'boolean') {
          throw new TypeError(`relationship: addBoundaries[${i}].locked must be a boolean`);
        }
      }
    }
  }

  private async readSnapshotRaw(
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    now: number,
  ): Promise<RelationshipSnapshot | null> {
    this.metricsState.readCount += 1;
    const cached = this.getFromTtlCache(counterpartyKind, counterpartyId, now);
    if (cached) {
      this.metricsState.cacheHits += 1;
      return cached;
    }
    this.metricsState.cacheMisses += 1;
    const loaded = await this.store.getSnapshot(
      this.brainId,
      this.agentId,
      counterpartyKind,
      counterpartyId,
    );
    if (loaded) {
      this.setInTtlCache(counterpartyKind, counterpartyId, loaded, now);
    }
    return loaded;
  }

  private async runStoreTransition(
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    execute: () => Promise<{
      snapshot: RelationshipSnapshot;
      event: RelationshipEventRecord | null;
      casRetries: number;
    }>,
  ): Promise<{
    refused: boolean;
    snapshot?: RelationshipSnapshot;
    event?: RelationshipEventRecord | null;
    casRetries?: number;
  }> {
    if (counterpartyKind === 'user' && this.ledger) {
      const guarded = await guardedWrite(
        this.ledger,
        { kind: 'user', id: counterpartyId },
        execute,
        async () => {
          await this.store.eraseUser(this.brainId, counterpartyId);
          this.invalidateUser(counterpartyId);
        },
      );
      if (guarded.status === 'refused') {
        this.invalidateUser(counterpartyId);
        return { refused: true };
      }
      return { refused: false, ...guarded.result };
    }
    const result = await execute();
    return { refused: false, ...result };
  }

  private computeGmiEvents(
    previousStage: RelationshipSnapshot['stage'] | undefined,
    next: RelationshipSnapshot,
    addedMilestoneCount: number,
    source: RelationshipEventSource,
  ): RelationshipGmiEventHint[] {
    const hints: RelationshipGmiEventHint[] = [];
    if (addedMilestoneCount > 0) {
      hints.push({
        kind: 'milestone',
        nextStage: next.stage,
        milestoneCount: addedMilestoneCount,
        source,
      });
    }
    if (previousStage !== undefined && previousStage !== next.stage) {
      hints.push({
        kind: 'threshold_crossed',
        previousStage,
        nextStage: next.stage,
        source,
      });
    }
    return hints;
  }

  private emitCommitTelemetry(
    counterpartyKind: RelationshipCounterpartyKind,
    snapshot: RelationshipSnapshot,
    event: RelationshipEventRecord,
    casRetries: number,
  ): void {
    this.metricsState.writeCount += 1;
    this.metricsState.casConflictRetries += casRetries;
    relationshipLog.info('relationship.updated', {
      source: event.source,
      counterpartyKind,
      stage: snapshot.stage,
      casRetries,
    });
    const addedCount = event.deltas.addedMilestones?.length ?? 0;
    if (addedCount > 0) {
      relationshipLog.info('relationship.milestone', {
        source: event.source,
        counterpartyKind,
        count: addedCount,
      });
    }
  }

  /**
   * Pre-turn orchestration (strict 5-step order: policy -> disclosure -> crisis -> read -> consumers).
   * Never queries the events table and never writes to the database.
   */
  async prepareTurn(input: {
    counterpartyId: string;
    userText: string;
    sessionId: string;
    nowMs?: number;
    policySuppressed?: boolean;
  }): Promise<RelationshipTurnPrepResult> {
    const counterpartyId = assertNonEmptyId(input.counterpartyId, 'counterpartyId');
    const sessionId = assertNonEmptyId(input.sessionId, 'sessionId');
    const now =
      input.nowMs !== undefined ? assertFiniteTimestamp(input.nowMs, 'nowMs') : this.nowMs();

    // Step 1: Unconditional policy & tombstone kill-switch
    const suppressed =
      input.policySuppressed === true
        ? true
        : input.policySuppressed === false
          ? false
          : !(await this.checkUserAllowed(counterpartyId));
    if (suppressed) {
      this.setObservedEntry(counterpartyId, { snapshot: null, suppressed: true });
      return {
        suppressed: true,
        crisisActive: false,
        suppressScoring: true,
        suppressPrompt: true,
        snapshot: null,
        promptBlock: null,
        padOffset: null,
        salienceMultiplier: 1.0,
      };
    }

    // Step 2: Pure nowMs disclosure cadence check (zero setInterval timers)
    if (this.config.onDisclosureDue) {
      const existing = this.sessionDisclosureState.get(sessionId);
      if (!existing) {
        this.sessionDisclosureState.set(sessionId, {
          firstTurnAtMs: now,
          lastDisclosedAtMs: now,
        });
        this.metricsState.disclosureDueCount += 1;
        try {
          await this.config.onDisclosureDue({
            agentId: this.agentId,
            counterpartyId,
            reason: 'session_start',
            elapsedMs: 0,
            nowMs: now,
          });
        } catch (err) {
          this.reportHookError(err, 'user');
        }
      } else {
        if (now < existing.lastDisclosedAtMs) {
          existing.lastDisclosedAtMs = now;
        }
        const elapsedMs = Math.max(0, now - existing.lastDisclosedAtMs);
        if (
          this.config.disclosureIntervalMs !== undefined &&
          elapsedMs >= this.config.disclosureIntervalMs
        ) {
          existing.lastDisclosedAtMs = now;
          this.metricsState.disclosureDueCount += 1;
          try {
            await this.config.onDisclosureDue({
              agentId: this.agentId,
              counterpartyId,
              reason: 'interval_elapsed',
              elapsedMs,
              nowMs: now,
            });
          } catch (err) {
            this.reportHookError(err, 'user');
          }
        }
      }
    }

    // Step 3: Fail-closed atomic pre-scoring crisis hook
    let crisisActive = false;
    let suppressScoring = false;
    if (this.config.onCrisisSignal) {
      let result: CrisisSignalResult | null | undefined;
      try {
        result = await this.config.onCrisisSignal({
          text: input.userText,
          agentId: this.agentId,
          counterpartyId,
          nowMs: now,
        });
      } catch (err) {
        this.reportHookError(err, 'user');
        result = { active: true, suppressScoring: true, suppressPrompt: true };
      }

      if (result?.active === true) {
        crisisActive = true;
        suppressScoring = result.suppressScoring ?? true;
        const suppressPrompt = result.suppressPrompt ?? true;
        this.metricsState.crisisBypassCount += 1;
        relationshipLog.info('relationship.crisis_bypassed', {
          count: this.metricsState.crisisBypassCount,
        });
        if (this.config.onCrisisBypassed) {
          try {
            this.config.onCrisisBypassed({
              count: this.metricsState.crisisBypassCount,
              timestampMs: now,
            });
          } catch (err) {
            this.reportHookError(err, 'user');
          }
        }
        if (suppressPrompt) {
          this.setObservedEntry(counterpartyId, { snapshot: null, suppressed: true });
          return {
            suppressed: false,
            crisisActive: true,
            suppressScoring,
            suppressPrompt: true,
            snapshot: null,
            promptBlock: null,
            padOffset: null,
            salienceMultiplier: 1.0,
          };
        }
      }
    }

    // Step 4: Hot-path snapshot read (snapshot table only)
    const rawSnapshot =
      (await this.readSnapshotRaw('user', counterpartyId, now)) ??
      createBaselineSnapshot({
        brainId: this.brainId,
        agentId: this.agentId,
        counterpartyKind: 'user',
        counterpartyId,
        config: this.config,
        nowMs: now,
        version: 0,
      });

    this.setObservedEntry(counterpartyId, { snapshot: rawSnapshot, suppressed: false });
    const decayed = applyDecay(rawSnapshot, now, this.config, this.hexaco);

    // Step 5: Compute consumer outputs
    const promptBlock = this.config.consumers.promptContext
      ? renderPromptPosture(decayed, this.config)
      : null;
    const padOffset = this.config.consumers.moodCoupling ? derivePadOffset(decayed) : null;
    const salienceMultiplier = this.config.consumers.memorySalience
      ? deriveMemorySalience(decayed, 0)
      : 1.0;

    return {
      suppressed: false,
      crisisActive,
      suppressScoring,
      suppressPrompt: false,
      snapshot: decayed,
      promptBlock,
      padOffset,
      salienceMultiplier,
    };
  }

  /**
   * Post-turn lexical + optional evaluator scoring and tracked-async (or sync) write.
   */
  async observeTurn(input: {
    counterpartyId: string;
    userText: string;
    assistantText?: string;
    prep: RelationshipTurnPrepResult;
    nowMs?: number;
    onCommitted?: (events: readonly RelationshipGmiEventHint[]) => void;
  }): Promise<RelationshipTurnObserveResult> {
    const counterpartyId = assertNonEmptyId(input.counterpartyId, 'counterpartyId');
    const { prep } = input;
    if (prep.suppressed || (prep.crisisActive && prep.suppressScoring)) {
      return { skipped: true, snapshot: prep.snapshot, event: null, gmiEvents: [] };
    }

    const now =
      input.nowMs !== undefined ? assertFiniteTimestamp(input.nowMs, 'nowMs') : this.nowMs();
    const lex = scoreTurn(input.userText, this.config, this.hexaco);

    let evalResult: RelationshipEvaluatorResult | null = null;
    if (this.config.evaluator) {
      const snapshotForEval =
        prep.snapshot ??
        createBaselineSnapshot({
          brainId: this.brainId,
          agentId: this.agentId,
          counterpartyKind: 'user',
          counterpartyId,
          config: this.config,
          nowMs: now,
          version: 0,
        });
      try {
        const rawEval = await this.config.evaluator({
          agentId: this.agentId,
          counterpartyId,
          userText: input.userText,
          assistantText: input.assistantText,
          snapshot: snapshotForEval,
          hexaco: this.hexaco,
          nowMs: now,
        });
        if (rawEval !== null && rawEval !== undefined) {
          this.validateEventInput(rawEval, true);
          evalResult = rawEval;
        }
      } catch (err) {
        this.reportHookError(err, 'user');
        evalResult = null;
      }
    }

    const dTrust = (lex.skipWrite ? 0 : lex.deltas.trust) + (evalResult?.deltas?.trust ?? 0);
    const dRespect = (lex.skipWrite ? 0 : lex.deltas.respect) + (evalResult?.deltas?.respect ?? 0);
    const dAffection = this.config.axes.affection.enabled
      ? (lex.skipWrite ? 0 : lex.deltas.affection) + (evalResult?.deltas?.affection ?? 0)
      : 0;
    const dTension = (lex.skipWrite ? 0 : lex.deltas.tension) + (evalResult?.deltas?.tension ?? 0);
    const customAxes = evalResult?.deltas?.customAxes;

    let maxCustom = 0;
    if (customAxes) {
      for (const v of Object.values(customAxes)) {
        maxCustom = Math.max(maxCustom, Math.abs(v));
      }
    }
    const maxAbs = Math.max(
      Math.abs(dTrust),
      Math.abs(dRespect),
      Math.abs(dAffection),
      Math.abs(dTension),
      maxCustom,
    );
    const hasStructured = Boolean(
      (evalResult?.addMilestones && evalResult.addMilestones.length > 0) ||
        (evalResult?.addBoundaries && evalResult.addBoundaries.length > 0),
    );

    if (maxAbs < 0.01 && !hasStructured) {
      this.metricsState.skippedNoOpCount += 1;
      return { skipped: true, snapshot: prep.snapshot, event: null, gmiEvents: [] };
    }

    const source: RelationshipEventSource = evalResult ? 'evaluator' : 'lexicon';
    const reasonCode = evalResult ? evalResult.reasonCode : lex.reasonCode;
    const eventInput: RelationshipEventInput & { source: RelationshipEventSource } = {
      source,
      reasonCode,
      deltas: {
        trust: dTrust,
        respect: dRespect,
        ...(this.config.axes.affection.enabled ? { affection: dAffection } : {}),
        tension: dTension,
        ...(customAxes ? { customAxes } : {}),
      },
      addMilestones: evalResult?.addMilestones,
      addBoundaries: evalResult?.addBoundaries,
    };

    const runWrite = async (): Promise<RelationshipTurnObserveResult> => {
      let previousStage: RelationshipSnapshot['stage'] | undefined;
      let addedMilestoneCount = 0;

      const outcome = await this.runStoreTransition('user', counterpartyId, () =>
        this.store.applyTransition({
          brainId: this.brainId,
          agentId: this.agentId,
          counterpartyKind: 'user',
          counterpartyId,
          createDefault: (ts) =>
            createBaselineSnapshot({
              brainId: this.brainId,
              agentId: this.agentId,
              counterpartyKind: 'user',
              counterpartyId,
              config: this.config,
              nowMs: ts,
              version: 0,
            }),
          compute: (current) => {
            previousStage = current.stage;
            const applied = applyDelta(current, eventInput, this.config, this.hexaco, now);
            addedMilestoneCount = applied.appliedDeltas.addedMilestones.length;
            const deltasPayload: RelationshipDeltas = {};
            if (applied.appliedDeltas.trust !== 0) deltasPayload.trust = applied.appliedDeltas.trust;
            if (applied.appliedDeltas.respect !== 0) deltasPayload.respect = applied.appliedDeltas.respect;
            if (this.config.axes.affection.enabled && applied.appliedDeltas.affection !== 0) {
              deltasPayload.affection = applied.appliedDeltas.affection;
            }
            if (applied.appliedDeltas.tension !== 0) deltasPayload.tension = applied.appliedDeltas.tension;
            if (Object.keys(applied.appliedDeltas.customAxes).length > 0) {
              deltasPayload.customAxes = applied.appliedDeltas.customAxes;
            }
            if (applied.appliedDeltas.addedMilestones.length > 0) {
              deltasPayload.addedMilestones = applied.appliedDeltas.addedMilestones;
            }
            if (applied.appliedDeltas.addedBoundaries.length > 0) {
              deltasPayload.addedBoundaries = applied.appliedDeltas.addedBoundaries;
            }

            return {
              next: applied.next,
              event: {
                brainId: this.brainId,
                agentId: this.agentId,
                counterpartyKind: 'user',
                counterpartyId,
                source,
                reasonCode,
                deltas: deltasPayload,
                supersedesEventId: null,
                createdAtMs: now,
              },
              skipWrite: false,
            };
          },
          maxEventsPerPair: this.config.maxEventsPerPair,
          retentionDays: this.config.retentionDays,
          nowMs: now,
        }),
      );

      if (outcome.refused || !outcome.snapshot) {
        return { skipped: true, snapshot: null, event: null, gmiEvents: [] };
      }

      this.setInTtlCache('user', counterpartyId, outcome.snapshot, now);
      this.setObservedEntry(counterpartyId, { snapshot: outcome.snapshot, suppressed: false });

      const gmiEvents = this.computeGmiEvents(
        previousStage,
        outcome.snapshot,
        addedMilestoneCount,
        source,
      );
      if (outcome.event) {
        this.emitCommitTelemetry('user', outcome.snapshot, outcome.event, outcome.casRetries ?? 0);
      }
      if (gmiEvents.length > 0 && input.onCommitted) {
        try {
          input.onCommitted(gmiEvents);
        } catch {
          // Never fail write completion on observer callback.
        }
      }
      return {
        skipped: false,
        snapshot: outcome.snapshot,
        event: outcome.event ?? null,
        gmiEvents,
      };
    };

    if (this.config.writeMode === 'sync') {
      return runWrite();
    }

    // Tracked-async background write (always tracked for drain() and never silently dropped on failure)
    let bucket = this.pendingWrites.get(counterpartyId);
    if (!bucket) {
      bucket = new Set<Promise<void>>();
      this.pendingWrites.set(counterpartyId, bucket);
    }
    const tracked: Promise<void> = runWrite()
      .then(() => undefined)
      .catch((error) => {
        this.metricsState.writeFailureCount += 1;
        relationshipLog.warn('relationship.storage_failed', {
          operation: 'write',
          ...listedErrorFields(error),
        });
        if (this.config.onError) {
          try {
            this.config.onError(asError(error), {
              operation: 'score_write',
              counterpartyKind: 'user',
            });
          } catch {
            // Never allow onError to trigger an unhandled rejection.
          }
        }
      })
      .finally(() => {
        bucket!.delete(tracked);
        if (bucket!.size === 0) {
          this.pendingWrites.delete(counterpartyId);
        }
      });
    bucket.add(tracked);

    return { skipped: false, snapshot: prep.snapshot, event: null, gmiEvents: [] };
  }

  /**
   * Read decayed live relationship snapshot for a user (counterparty_kind = 'user').
   * Returns `null` if suppressed by MemoryPolicy, forgotten, or absent.
   */
  async getRelationship(userId: string): Promise<RelationshipSnapshot | null> {
    const id = assertNonEmptyId(userId, 'userId');
    if (!(await this.checkUserAllowed(id))) {
      this.setObservedEntry(id, { snapshot: null, suppressed: true });
      return null;
    }
    const now = this.nowMs();
    const raw = await this.readSnapshotRaw('user', id, now);
    if (!raw) {
      return null;
    }
    this.setObservedEntry(id, { snapshot: raw, suppressed: false });
    return applyDecay(raw, now, this.config, this.hexaco);
  }

  /**
   * Authoritatively record a provenance-tracked relationship event for a user.
   * Always executes synchronously (awaits CAS tx), checks MemoryPolicy & tombstone,
   * and throws on validation, policy suppression, or storage failure.
   */
  async recordRelationshipEvent(
    userId: string,
    input: RelationshipEventInput,
  ): Promise<RelationshipSnapshot> {
    const id = assertNonEmptyId(userId, 'userId');
    this.validateEventInput(input, true);
    if (!(await this.checkUserAllowed(id))) {
      this.setObservedEntry(id, { snapshot: null, suppressed: true });
      throw new Error('Relationship updates are suppressed for this user.');
    }
    return this.recordEventInternal('user', id, input);
  }

  /**
   * Append a compensating event superseding a prior event without mutating audit history.
   * Target lookup and double-supersession check run atomically inside the CAS transaction.
   * Persists the net compensating delta (`replacement - original`) so `sumDeltasSince()` is exact.
   */
  async supersedeRelationshipEvent(
    userId: string,
    eventId: string,
    replacement: RelationshipEventInput,
  ): Promise<RelationshipSnapshot> {
    const id = assertNonEmptyId(userId, 'userId');
    const targetEventId = assertNonEmptyId(eventId, 'eventId');
    this.validateEventInput(replacement, true);
    if (!(await this.checkUserAllowed(id))) {
      this.setObservedEntry(id, { snapshot: null, suppressed: true });
      throw new Error('Relationship updates are suppressed for this user.');
    }

    const now =
      replacement.nowMs !== undefined
        ? assertFiniteTimestamp(replacement.nowMs, 'nowMs')
        : this.nowMs();
    const source: RelationshipEventSource = replacement.source ?? 'system';

    const outcome = await this.runStoreTransition('user', id, () =>
      this.store.applyTransition({
        brainId: this.brainId,
        agentId: this.agentId,
        counterpartyKind: 'user',
        counterpartyId: id,
        supersedeEventId: targetEventId,
        createDefault: (ts) =>
          createBaselineSnapshot({
            brainId: this.brainId,
            agentId: this.agentId,
            counterpartyKind: 'user',
            counterpartyId: id,
            config: this.config,
            nowMs: ts,
            version: 0,
          }),
        compute: (current, supersededEvent) => {
          const orig = supersededEvent?.deltas ?? {};
          const rep = replacement.deltas ?? {};

          const netTrust = (rep.trust ?? 0) - (orig.trust ?? 0);
          const netRespect = (rep.respect ?? 0) - (orig.respect ?? 0);
          const netAffection = this.config.axes.affection.enabled
            ? (rep.affection ?? 0) - (orig.affection ?? 0)
            : 0;
          const netTension = (rep.tension ?? 0) - (orig.tension ?? 0);

          const customKeys = new Set<string>([
            ...Object.keys(orig.customAxes ?? {}),
            ...Object.keys(rep.customAxes ?? {}),
          ]);
          const netCustomAxes: Record<string, number> = {};
          for (const k of customKeys) {
            if (!Object.prototype.hasOwnProperty.call(this.config.customAxes, k)) continue;
            netCustomAxes[k] = (rep.customAxes?.[k] ?? 0) - (orig.customAxes?.[k] ?? 0);
          }

          const applied = applyDelta(
            current,
            {
              source,
              reasonCode: replacement.reasonCode,
              deltas: {
                trust: netTrust,
                respect: netRespect,
                ...(this.config.axes.affection.enabled ? { affection: netAffection } : {}),
                tension: netTension,
                ...(Object.keys(netCustomAxes).length > 0 ? { customAxes: netCustomAxes } : {}),
              },
              addMilestones: replacement.addMilestones,
              supersedeMilestones: replacement.supersedeMilestones,
              addBoundaries: replacement.addBoundaries,
            },
            this.config,
            this.hexaco,
            now,
          );

          const netDeltas: RelationshipDeltas = {};
          if (netTrust !== 0) netDeltas.trust = netTrust;
          if (netRespect !== 0) netDeltas.respect = netRespect;
          if (this.config.axes.affection.enabled && netAffection !== 0) {
            netDeltas.affection = netAffection;
          }
          if (netTension !== 0) netDeltas.tension = netTension;
          if (Object.keys(netCustomAxes).length > 0) {
            const nonZeroCustom: Record<string, number> = {};
            for (const [k, v] of Object.entries(netCustomAxes)) {
              if (v !== 0) nonZeroCustom[k] = v;
            }
            if (Object.keys(nonZeroCustom).length > 0) netDeltas.customAxes = nonZeroCustom;
          }
          if (applied.appliedDeltas.addedMilestones.length > 0) {
            netDeltas.addedMilestones = applied.appliedDeltas.addedMilestones;
          }
          if (applied.appliedDeltas.supersededMilestones.length > 0) {
            netDeltas.supersededMilestones = applied.appliedDeltas.supersededMilestones;
          }
          if (applied.appliedDeltas.addedBoundaries.length > 0) {
            netDeltas.addedBoundaries = applied.appliedDeltas.addedBoundaries;
          }

          return {
            next: applied.next,
            event: {
              brainId: this.brainId,
              agentId: this.agentId,
              counterpartyKind: 'user',
              counterpartyId: id,
              source,
              reasonCode: replacement.reasonCode,
              deltas: netDeltas,
              supersedesEventId: targetEventId,
              createdAtMs: now,
            },
            skipWrite: false,
          };
        },
        maxEventsPerPair: this.config.maxEventsPerPair,
        retentionDays: this.config.retentionDays,
        nowMs: now,
      }),
    );

    if (outcome.refused || !outcome.snapshot) {
      throw new Error('Relationship updates are suppressed for this user.');
    }

    this.setInTtlCache('user', id, outcome.snapshot, now);
    this.setObservedEntry(id, { snapshot: outcome.snapshot, suppressed: false });
    if (outcome.event) {
      this.emitCommitTelemetry('user', outcome.snapshot, outcome.event, outcome.casRetries ?? 0);
    }
    return outcome.snapshot;
  }

  /** Read newest-first zero-PII provenance history for a user. Returns `[]` if suppressed/forgotten. */
  async getRelationshipHistory(
    userId: string,
    opts?: { limit?: number; sinceMs?: number },
  ): Promise<RelationshipEventRecord[]> {
    const id = assertNonEmptyId(userId, 'userId');
    if (!(await this.checkUserAllowed(id))) {
      return [];
    }
    return this.store.listEvents(this.brainId, this.agentId, 'user', id, opts);
  }

  /** Reset relationship snapshot and events for a single user on this agent. */
  async resetRelationship(userId: string): Promise<void> {
    const id = assertNonEmptyId(userId, 'userId');
    await this.store.resetPair(this.brainId, this.agentId, 'user', id);
    this.invalidateUser(id);
    this.lastConsolidationAtMs.delete(id);
  }

  /** Segregated peer-agent snapshot reader (`counterparty_kind = 'agent'`). */
  async getAgentRelationship(peerAgentId: string): Promise<RelationshipSnapshot | null> {
    const id = assertNonEmptyId(peerAgentId, 'peerAgentId');
    const now = this.nowMs();
    const raw = await this.readSnapshotRaw('agent', id, now);
    return raw ? applyDecay(raw, now, this.config, this.hexaco) : null;
  }

  /** Segregated peer-agent event recorder (`counterparty_kind = 'agent'`). */
  async recordAgentRelationshipEvent(
    peerAgentId: string,
    input: RelationshipEventInput,
  ): Promise<RelationshipSnapshot> {
    const id = assertNonEmptyId(peerAgentId, 'peerAgentId');
    this.validateEventInput(input, true);
    return this.recordEventInternal('agent', id, input);
  }

  /** Segregated peer-agent reset (`counterparty_kind = 'agent'`). */
  async resetAgentRelationship(peerAgentId: string): Promise<void> {
    const id = assertNonEmptyId(peerAgentId, 'peerAgentId');
    await this.store.resetPair(this.brainId, this.agentId, 'agent', id);
    this.ttlCache.delete(this.cacheKey('agent', id));
  }

  private async recordEventInternal(
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    input: RelationshipEventInput,
  ): Promise<RelationshipSnapshot> {
    const now =
      input.nowMs !== undefined ? assertFiniteTimestamp(input.nowMs, 'nowMs') : this.nowMs();
    const source: RelationshipEventSource = input.source ?? 'system';

    const outcome = await this.runStoreTransition(counterpartyKind, counterpartyId, () =>
      this.store.applyTransition({
        brainId: this.brainId,
        agentId: this.agentId,
        counterpartyKind,
        counterpartyId,
        createDefault: (ts) =>
          createBaselineSnapshot({
            brainId: this.brainId,
            agentId: this.agentId,
            counterpartyKind,
            counterpartyId,
            config: this.config,
            nowMs: ts,
            version: 0,
          }),
        compute: (current) => {
          const applied = applyDelta(
            current,
            { ...input, source },
            this.config,
            this.hexaco,
            now,
          );
          const deltasPayload: RelationshipDeltas = {};
          if (applied.appliedDeltas.trust !== 0) deltasPayload.trust = applied.appliedDeltas.trust;
          if (applied.appliedDeltas.respect !== 0) deltasPayload.respect = applied.appliedDeltas.respect;
          if (this.config.axes.affection.enabled && applied.appliedDeltas.affection !== 0) {
            deltasPayload.affection = applied.appliedDeltas.affection;
          }
          if (applied.appliedDeltas.tension !== 0) deltasPayload.tension = applied.appliedDeltas.tension;
          if (Object.keys(applied.appliedDeltas.customAxes).length > 0) {
            deltasPayload.customAxes = applied.appliedDeltas.customAxes;
          }
          if (applied.appliedDeltas.addedMilestones.length > 0) {
            deltasPayload.addedMilestones = applied.appliedDeltas.addedMilestones;
          }
          if (applied.appliedDeltas.supersededMilestones.length > 0) {
            deltasPayload.supersededMilestones = applied.appliedDeltas.supersededMilestones;
          }
          if (applied.appliedDeltas.addedBoundaries.length > 0) {
            deltasPayload.addedBoundaries = applied.appliedDeltas.addedBoundaries;
          }

          return {
            next: applied.next,
            event: {
              brainId: this.brainId,
              agentId: this.agentId,
              counterpartyKind,
              counterpartyId,
              source,
              reasonCode: input.reasonCode,
              deltas: deltasPayload,
              supersedesEventId: null,
              createdAtMs: now,
            },
            skipWrite: false,
          };
        },
        maxEventsPerPair: this.config.maxEventsPerPair,
        retentionDays: this.config.retentionDays,
        nowMs: now,
      }),
    );

    if (outcome.refused || !outcome.snapshot) {
      throw new Error('Relationship updates are suppressed for this user.');
    }

    this.setInTtlCache(counterpartyKind, counterpartyId, outcome.snapshot, now);
    if (counterpartyKind === 'user') {
      this.setObservedEntry(counterpartyId, { snapshot: outcome.snapshot, suppressed: false });
    }
    if (outcome.event) {
      this.emitCommitTelemetry(
        counterpartyKind,
        outcome.snapshot,
        outcome.event,
        outcome.casRetries ?? 0,
      );
    }
    return outcome.snapshot;
  }

  /**
   * Synchronous live-decayed snapshot reader for 60fps `getAvatarBindings(userId?)`.
   * Returns `null` if unobserved, policy-suppressed, crisis-suppressed, or invalidated.
   */
  getCachedSnapshot(userId?: string): RelationshipSnapshot | null {
    const targetId = userId ?? this.mostRecentUserId;
    if (!targetId) return null;
    const entry = this.lastObservedSnapshots.get(targetId);
    if (!entry || entry.suppressed || !entry.snapshot) return null;
    return applyDecay(entry.snapshot, this.nowMs(), this.config, this.hexaco);
  }

  /** Export a user's relationship state and provenance events in ID-free DSAR format. */
  async exportUser(userId: string): Promise<ExportedRelationshipState | null> {
    const id = assertNonEmptyId(userId, 'userId');
    const { snapshot, events } = await this.store.exportUser(this.brainId, this.agentId, id);
    return formatRelationshipExport(snapshot, events, this.config.profile);
  }

  /** Sum and clamp accumulated relationship deltas since the last consolidation cycle for one user. */
  async consumeConsolidationDriftWindow(userId: string): Promise<RelationshipDriftInput> {
    const id = assertNonEmptyId(userId, 'userId');
    const sinceMs = this.lastConsolidationAtMs.get(id) ?? 0;
    const raw = await this.store.sumDeltasSince(this.brainId, this.agentId, 'user', id, sinceMs);
    this.lastConsolidationAtMs.set(id, this.nowMs());
    return clampDriftInput(raw, this.config.axes.affection.enabled);
  }

  /** Prune expired events older than `cutoffMs` (optionally scoped to one user). */
  async pruneExpiredEvents(cutoffMs: number, userId?: string): Promise<number> {
    return this.store.pruneExpiredEvents(this.brainId, cutoffMs, userId);
  }

  /** GDPR Art. 17 erasure for a user on this engine's store + immediate cache invalidation. */
  async eraseUser(userId: string): Promise<{ snapshotsDeleted: number; eventsDeleted: number }> {
    const id = assertNonEmptyId(userId, 'userId');
    const result = await this.store.eraseUser(this.brainId, id);
    this.invalidateUser(id);
    this.lastConsolidationAtMs.delete(id);
    return result;
  }

  /** Expose live pending background write promises for a user (used by `waitForSet`/`runningSinceDrain`). */
  pendingWritesOf(userId: string): ReadonlySet<Promise<void>> {
    return this.pendingWrites.get(userId) ?? EMPTY_PROMISE_SET;
  }

  /**
   * Wait for tracked background writes to settle, optionally bounded by `timeoutMs`.
   * Matches `ForgetUserMemoryOptions.drain` return contract.
   */
  async drain(
    userId?: string,
    timeoutMs?: number,
  ): Promise<{ drained: number; pendingAtDeadline: number }> {
    const promises: Promise<void>[] = [];
    if (userId !== undefined) {
      const set = this.pendingWrites.get(userId);
      if (set) promises.push(...set);
    } else {
      for (const set of this.pendingWrites.values()) {
        promises.push(...set);
      }
    }

    if (promises.length === 0) {
      return { drained: 0, pendingAtDeadline: 0 };
    }

    let settled = 0;
    const tracked = promises.map((p) =>
      p.then(
        () => {
          settled += 1;
        },
        () => {
          settled += 1;
        },
      ),
    );
    const allDone = Promise.all(tracked);

    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        allDone,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    } else {
      await allDone;
    }

    return {
      drained: settled,
      pendingAtDeadline: Math.max(0, promises.length - settled),
    };
  }

  /** Clear per-session disclosure cadence state (called on session close / session forget). */
  clearSessionState(sessionId: string): void {
    this.sessionDisclosureState.delete(sessionId);
  }

  /** Immediately evict all cached snapshots and avatar projections for a user. */
  invalidateUser(userId: string): void {
    const suffix = `,${JSON.stringify(['user', userId]).slice(1)}`;
    for (const key of [...this.ttlCache.keys()]) {
      if (key.endsWith(suffix)) {
        this.ttlCache.delete(key);
      }
    }
    this.lastObservedSnapshots.delete(userId);
    if (this.mostRecentUserId === userId) {
      this.mostRecentUserId = null;
    }
  }

  /** Immediately evict all cached snapshots and avatar projections (e.g. after `importFromSqlite` or Brain rotation). */
  clearCache(): void {
    this.ttlCache.clear();
    this.lastObservedSnapshots.clear();
    this.mostRecentUserId = null;
  }

  /** Zero-PII runtime observability metrics snapshot. */
  getMetrics(): RelationshipMetrics {
    return Object.freeze({
      ...this.metricsState,
      persistence: this.store.persistence,
    });
  }
}
