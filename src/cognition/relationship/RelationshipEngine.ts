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
  measureLockedPromptChars,
  promptCharBudgetOf,
  renderLockedBoundariesOnly,
  renderPromptPosture,
  resolveHexacoMap,
} from './transitions.js';
import {
  formatRelationshipExport,
  historyTokenOfSnapshot,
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
  isUserAllowed?: (userId: string, turnContext?: unknown) => boolean | Promise<boolean>;
  /** Optional `ForgottenLedger` used to fence every `'user'` write via `guardedWrite`. */
  ledger?: RelationshipLedgerLike;
  /** Whether the store is a custom non-Brain external store needing `afterParts` erasure. */
  isCustomExternalStore?: boolean;
}

interface TtlCacheEntry {
  readonly snapshot: RelationshipSnapshot;
  readonly expiresAtMs: number;
  readonly historyToken?: string;
}

interface ObservedEntry {
  readonly snapshot: RelationshipSnapshot | null;
  readonly suppressed: boolean;
  readonly historyToken?: string;
}

interface SessionDisclosureState {
  firstTurnAtMs: number;
  lastDisclosedAtMs: number | null;
  inFlight: boolean;
}

interface PrepMarker {
  invalidated: boolean;
  refs: number;
}

interface PrepTurnMetadata {
  readonly counterpartyId: string;
  readonly rawSnapshot: RelationshipSnapshot;
  readonly marker: PrepMarker;
  readonly globalGen: number;
  consumed: boolean;
}

interface ConsolidationCursor {
  readonly eventId: string;
  readonly historyToken?: string;
}

interface InFlightOpMarker {
  invalidated: boolean;
}

interface OpGuard {
  readonly global: number;
  readonly marker?: InFlightOpMarker;
  release(): void;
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
  private readonly isUserAllowed?: (
    userId: string,
    turnContext?: unknown,
  ) => boolean | Promise<boolean>;
  private readonly ledger?: RelationshipLedgerLike;

  private readonly ttlCache = new Map<string, TtlCacheEntry>();
  private readonly lastObservedSnapshots = new Map<string, ObservedEntry>();
  private readonly sessionDisclosureState = new Map<string, SessionDisclosureState>();
  private readonly pendingWrites = new Map<string, Set<Promise<void>>>();
  private readonly pendingExternal = new Map<string, Set<Promise<void>>>();
  private readonly prepMeta = new WeakMap<RelationshipTurnPrepResult, PrepTurnMetadata>();
  private readonly userPrepMarkers = new Map<string, PrepMarker>();
  private readonly prepFinalizer: FinalizationRegistry<{
    readonly userId: string;
    readonly marker: PrepMarker;
  }> | null =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry(({ userId, marker }) => {
          this.releasePrepMarker(userId, marker);
        })
      : null;
  private readonly consolidationCursors = new Map<string, ConsolidationCursor>();
  private readonly consolidationLocks = new Map<string, Promise<unknown>>();
  private invalidationGen = 0;
  private readonly activeUserOps = new Map<string, Set<InFlightOpMarker>>();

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
    if (this.config.consumers.driftFeed && typeof this.store.sumDeltasAfterCursor !== 'function') {
      throw new TypeError(
        'relationship: store must implement sumDeltasAfterCursor() when consumers.driftFeed is enabled',
      );
    }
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

  private acquirePrepMarker(userId: string): PrepMarker {
    let marker = this.userPrepMarkers.get(userId);
    if (!marker) {
      marker = { invalidated: false, refs: 0 };
      this.userPrepMarkers.set(userId, marker);
    }
    marker.refs += 1;
    return marker;
  }

  private releasePrepMarker(userId: string, marker: PrepMarker): void {
    marker.refs -= 1;
    if (marker.refs <= 0 && this.userPrepMarkers.get(userId) === marker) {
      this.userPrepMarkers.delete(userId);
    }
  }

  private async fetchCurrentHistoryToken(
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    snapshot: RelationshipSnapshot | null,
  ): Promise<string | undefined> {
    if (!snapshot || historyTokenOfSnapshot(snapshot) === undefined) {
      return undefined;
    }
    if (typeof this.store.getHistoryToken !== 'function') {
      return undefined;
    }
    try {
      return await this.store.getHistoryToken(
        this.brainId,
        this.agentId,
        counterpartyKind,
        counterpartyId,
      );
    } catch {
      return undefined;
    }
  }

  private async publishTtlSnapshot(
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    snapshot: RelationshipSnapshot,
    now: number,
    op?: OpGuard,
  ): Promise<void> {
    if (this.effectiveCacheTtlMs() <= 0) return;
    const currentToken = await this.fetchCurrentHistoryToken(
      counterpartyKind,
      counterpartyId,
      snapshot,
    );
    if (op && this.isOpStale(op)) return;
    this.setInTtlCache(counterpartyKind, counterpartyId, snapshot, now, currentToken);
  }

  private async publishObservedSnapshot(
    userId: string,
    snapshot: RelationshipSnapshot,
    op?: OpGuard,
  ): Promise<void> {
    const currentToken = await this.fetchCurrentHistoryToken('user', userId, snapshot);
    if (op && this.isOpStale(op)) return;
    this.setObservedEntry(userId, { snapshot, suppressed: false }, currentToken);
  }

  private async publishCommittedSnapshot(
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    snapshot: RelationshipSnapshot,
    now: number,
    op?: OpGuard,
  ): Promise<void> {
    const currentToken = await this.fetchCurrentHistoryToken(
      counterpartyKind,
      counterpartyId,
      snapshot,
    );
    if (op && this.isOpStale(op)) return;
    this.setInTtlCache(counterpartyKind, counterpartyId, snapshot, now, currentToken);
    if (counterpartyKind === 'user') {
      this.setObservedEntry(counterpartyId, { snapshot, suppressed: false }, currentToken);
    }
  }

  private setInTtlCache(
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    snapshot: RelationshipSnapshot,
    now: number,
    currentHistoryToken?: string,
  ): void {
    const ttl = this.effectiveCacheTtlMs();
    if (ttl <= 0) return;
    const key = this.cacheKey(counterpartyKind, counterpartyId);
    const incomingToken = historyTokenOfSnapshot(snapshot);
    // Reject snapshots from a retired history so a late completion cannot overwrite a newer lineage.
    if (
      currentHistoryToken !== undefined &&
      incomingToken !== undefined &&
      currentHistoryToken !== incomingToken
    ) {
      return;
    }
    const existing = this.ttlCache.get(key);
    if (existing && now < existing.expiresAtMs) {
      const sameHistory =
        incomingToken === undefined ||
        existing.historyToken === undefined ||
        existing.historyToken === incomingToken;
      if (sameHistory && existing.snapshot.version > snapshot.version) {
        return;
      }
    }
    this.ttlCache.delete(key);
    this.ttlCache.set(key, {
      snapshot,
      expiresAtMs: now + ttl,
      ...(incomingToken !== undefined ? { historyToken: incomingToken } : {}),
    });
    while (this.ttlCache.size > this.config.cacheMaxEntries) {
      const oldest = this.ttlCache.keys().next().value;
      if (oldest === undefined) break;
      this.ttlCache.delete(oldest);
    }
  }

  private setObservedEntry(
    userId: string,
    entry: ObservedEntry,
    currentHistoryToken?: string,
  ): void {
    const incomingToken = entry.historyToken ?? historyTokenOfSnapshot(entry.snapshot);
    if (entry.snapshot !== null) {
      // Reject snapshots from a retired history so a late completion cannot overwrite a newer lineage.
      if (
        currentHistoryToken !== undefined &&
        incomingToken !== undefined &&
        currentHistoryToken !== incomingToken
      ) {
        return;
      }
      const existing = this.lastObservedSnapshots.get(userId);
      if (existing && !existing.suppressed && existing.snapshot !== null) {
        const sameHistory =
          incomingToken === undefined ||
          existing.historyToken === undefined ||
          existing.historyToken === incomingToken;
        if (sameHistory && existing.snapshot.version > entry.snapshot.version) {
          return;
        }
      }
    }
    this.lastObservedSnapshots.delete(userId);
    this.lastObservedSnapshots.set(
      userId,
      incomingToken !== undefined ? { ...entry, historyToken: incomingToken } : entry,
    );
    while (this.lastObservedSnapshots.size > this.config.cacheMaxEntries) {
      const oldest = this.lastObservedSnapshots.keys().next().value;
      if (oldest === undefined) break;
      this.lastObservedSnapshots.delete(oldest);
    }
  }

  private beginOp(
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
  ): OpGuard {
    const global = this.invalidationGen;
    if (counterpartyKind !== 'user') {
      return { global, release: () => undefined };
    }
    const marker: InFlightOpMarker = { invalidated: false };
    let bucket = this.activeUserOps.get(counterpartyId);
    if (!bucket) {
      bucket = new Set<InFlightOpMarker>();
      this.activeUserOps.set(counterpartyId, bucket);
    }
    bucket.add(marker);
    let released = false;
    return {
      global,
      marker,
      release: () => {
        if (released) return;
        released = true;
        const current = this.activeUserOps.get(counterpartyId);
        if (!current) return;
        current.delete(marker);
        if (current.size === 0) {
          this.activeUserOps.delete(counterpartyId);
        }
      },
    };
  }

  private isOpStale(op: OpGuard): boolean {
    return this.invalidationGen !== op.global || op.marker?.invalidated === true;
  }

  private invokeOnError(
    error: unknown,
    context: {
      operation: 'read' | 'score_write' | 'prune' | 'hook';
      counterpartyKind: RelationshipCounterpartyKind;
    },
  ): void {
    const handler = this.config.onError;
    if (!handler) return;
    try {
      const result: unknown = handler(asError(error), context);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(() => undefined);
      }
    } catch {
      // Never allow an onError callback failure to crash the turn or trigger an unhandled rejection.
    }
  }

  private assertLockedBoundaryBudget(snapshot: RelationshipSnapshot): void {
    if (!this.config.consumers.promptContext) return;
    if (!snapshot.boundaries.some((b) => b.locked)) return;
    const charBudget = promptCharBudgetOf(this.config.maxPromptTokens);
    const requiredLockedChars = measureLockedPromptChars(snapshot.boundaries);
    if (requiredLockedChars > charBudget) {
      throw new RangeError(
        `relationship: locked boundaries require ${requiredLockedChars} chars, exceeding prompt budget of ${charBudget} chars (maxPromptTokens=${this.config.maxPromptTokens})`,
      );
    }
  }

  private reportHookError(error: unknown, counterpartyKind: RelationshipCounterpartyKind): void {
    relationshipLog.warn('relationship.storage_failed', {
      operation: 'hook',
      ...listedErrorFields(error),
    });
    this.invokeOnError(error, { operation: 'hook', counterpartyKind });
  }

  /**
   * @internal Report an unexpected post-turn observation failure (e.g. a throwing clock)
   * without causing a committed reply to reject.
   */
  reportObservationError(error: unknown): void {
    this.metricsState.writeFailureCount += 1;
    relationshipLog.warn('relationship.storage_failed', {
      operation: 'write',
      ...listedErrorFields(error),
    });
    this.invokeOnError(error, {
      operation: 'score_write',
      counterpartyKind: 'user',
    });
  }

  private async checkUserAllowed(userId: string, turnContext?: unknown): Promise<boolean> {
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
        const allowed = await this.isUserAllowed(userId, turnContext);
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
    const op = this.beginOp(counterpartyKind, counterpartyId);
    try {
      const loaded = await this.store.getSnapshot(
        this.brainId,
        this.agentId,
        counterpartyKind,
        counterpartyId,
      );
      if (this.isOpStale(op)) {
        return null;
      }
      if (loaded) {
        await this.publishTtlSnapshot(counterpartyKind, counterpartyId, loaded, now, op);
      }
      return loaded;
    } finally {
      op.release();
    }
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
        async (_written, forgotten) => {
          // A store deletes all it holds of a person or nothing. One failed check must not cost them everything: each
          // later call checks before it reads, and the same deletion made again removes the row.
          if (forgotten) await this.eraseUser(counterpartyId);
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
    previousSnapshot: RelationshipSnapshot | undefined,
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
    if (previousSnapshot) {
      if (previousSnapshot.bands.trust !== 'high' && next.bands.trust === 'high') {
        hints.push({
          kind: 'trust_milestone',
          previousStage: previousSnapshot.stage,
          nextStage: next.stage,
          trust: next.axes.trust,
          source,
        });
      }
      const tensionJump = next.axes.tension - previousSnapshot.axes.tension;
      if (
        (previousSnapshot.bands.tension !== 'high' && next.bands.tension === 'high') ||
        (tensionJump >= 10 && next.axes.tension >= 30)
      ) {
        hints.push({
          kind: 'tension_spike',
          previousStage: previousSnapshot.stage,
          nextStage: next.stage,
          tension: next.axes.tension,
          source,
        });
      }
      const repairedStage =
        (previousSnapshot.stage === 'strained' || previousSnapshot.stage === 'guarded') &&
        (next.stage === 'neutral' || next.stage === 'warm' || next.stage === 'trusted');
      const repairedTension =
        previousSnapshot.axes.tension >= 25 &&
        previousSnapshot.axes.tension - next.axes.tension >= 5 &&
        (next.axes.trust > previousSnapshot.axes.trust ||
          next.axes.respect > previousSnapshot.axes.respect);
      if (repairedStage || repairedTension) {
        hints.push({
          kind: 'repair',
          previousStage: previousSnapshot.stage,
          nextStage: next.stage,
          trust: next.axes.trust,
          tension: next.axes.tension,
          source,
        });
      }
      if (previousSnapshot.stage !== next.stage) {
        hints.push({
          kind: 'threshold_crossed',
          previousStage: previousSnapshot.stage,
          nextStage: next.stage,
          source,
        });
      }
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
    turnContext?: unknown;
    abortSignal?: AbortSignal;
  }): Promise<RelationshipTurnPrepResult> {
    const counterpartyId = assertNonEmptyId(input.counterpartyId, 'counterpartyId');
    const sessionId = assertNonEmptyId(input.sessionId, 'sessionId');
    const now =
      input.nowMs !== undefined ? assertFiniteTimestamp(input.nowMs, 'nowMs') : this.nowMs();
    const abortedResult = (): RelationshipTurnPrepResult => ({
      suppressed: true,
      crisisActive: false,
      suppressScoring: true,
      suppressPrompt: true,
      snapshot: null,
      promptBlock: null,
      padOffset: null,
      salienceMultiplier: 1.0,
      preparedAtMs: now,
    });

    if (input.abortSignal?.aborted) {
      return abortedResult();
    }

    const prepOp = this.beginOp('user', counterpartyId);
    try {
      // Step 1: Unconditional policy & tombstone kill-switch (policySuppressed is strictly deny-only)
      const suppressed =
        input.policySuppressed === true ||
        !(await this.checkUserAllowed(counterpartyId, input.turnContext));
      if (input.abortSignal?.aborted || this.isOpStale(prepOp)) {
        return abortedResult();
      }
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
          preparedAtMs: now,
        };
      }

      // Step 2: Pure nowMs disclosure cadence check (zero setInterval timers)
      if (this.config.onDisclosureDue) {
        if (input.abortSignal?.aborted || this.isOpStale(prepOp)) {
          return abortedResult();
        }
        let disclosureState = this.sessionDisclosureState.get(sessionId);
        let dueReason: 'session_start' | 'interval_elapsed' | undefined;
        let dueElapsedMs = 0;

        if (!disclosureState) {
          disclosureState = {
            firstTurnAtMs: now,
            lastDisclosedAtMs: null,
            inFlight: true,
          };
          this.sessionDisclosureState.set(sessionId, disclosureState);
          dueReason = 'session_start';
        } else if (!disclosureState.inFlight) {
          if (disclosureState.lastDisclosedAtMs === null) {
            disclosureState.inFlight = true;
            dueReason = 'session_start';
          } else {
            if (now < disclosureState.lastDisclosedAtMs) {
              disclosureState.lastDisclosedAtMs = now;
            }
            const elapsedMs = Math.max(0, now - disclosureState.lastDisclosedAtMs);
            if (
              this.config.disclosureIntervalMs !== undefined &&
              elapsedMs >= this.config.disclosureIntervalMs
            ) {
              disclosureState.inFlight = true;
              dueReason = 'interval_elapsed';
              dueElapsedMs = elapsedMs;
            }
          }
        }

        if (dueReason !== undefined && disclosureState) {
          const activeDisclosure = disclosureState;
          this.metricsState.disclosureDueCount += 1;
          let delivered = false;
          try {
            await this.config.onDisclosureDue({
              agentId: this.agentId,
              counterpartyId,
              reason: dueReason,
              elapsedMs: dueElapsedMs,
              nowMs: now,
            });
            delivered = true;
          } catch (err) {
            this.reportHookError(err, 'user');
          } finally {
            // Advance cadence only after successful delivery, and never restore state cleared mid-flight.
            if (this.sessionDisclosureState.get(sessionId) === activeDisclosure) {
              activeDisclosure.inFlight = false;
              if (delivered) {
                activeDisclosure.lastDisclosedAtMs = now;
              } else if (activeDisclosure.lastDisclosedAtMs === null) {
                this.sessionDisclosureState.delete(sessionId);
              }
            }
          }
          if (input.abortSignal?.aborted || this.isOpStale(prepOp)) {
            return abortedResult();
          }
        }
      }

      // Step 3: Fail-closed atomic pre-scoring crisis hook
      let crisisActive = false;
      let suppressScoring = false;
      if (this.config.onCrisisSignal) {
        if (input.abortSignal?.aborted || this.isOpStale(prepOp)) {
          return abortedResult();
        }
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

        if (input.abortSignal?.aborted || this.isOpStale(prepOp)) {
          return abortedResult();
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
              const bypassResult: unknown = this.config.onCrisisBypassed({
                count: this.metricsState.crisisBypassCount,
                timestampMs: now,
              });
              if (bypassResult && typeof (bypassResult as PromiseLike<unknown>).then === 'function') {
                void Promise.resolve(bypassResult).catch((err) => {
                  this.reportHookError(err, 'user');
                });
              }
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
              preparedAtMs: now,
            };
          }
        }
      }

      if (input.abortSignal?.aborted || this.isOpStale(prepOp)) {
        return abortedResult();
      }

      // Step 4: Hot-path snapshot read (snapshot table only; fail-open to neutral on storage error)
      let loadedSnapshot: RelationshipSnapshot | null;
      try {
        loadedSnapshot = await this.readSnapshotRaw('user', counterpartyId, now);
      } catch (err) {
        if (input.abortSignal?.aborted || this.isOpStale(prepOp)) {
          return abortedResult();
        }
        relationshipLog.warn('relationship.storage_failed', {
          operation: 'read',
          ...listedErrorFields(err),
        });
        this.invokeOnError(err, { operation: 'read', counterpartyKind: 'user' });
        return {
          suppressed: false,
          crisisActive,
          suppressScoring,
          suppressPrompt: false,
          snapshot: null,
          promptBlock: null,
          padOffset: null,
          salienceMultiplier: 1.0,
          preparedAtMs: now,
        };
      }

      if (input.abortSignal?.aborted) {
        return abortedResult();
      }

      const staleAfterRead = this.isOpStale(prepOp);
      if (staleAfterRead) {
        if (!(await this.checkUserAllowed(counterpartyId, input.turnContext))) {
          if (input.abortSignal?.aborted) {
            return abortedResult();
          }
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
            preparedAtMs: now,
          };
        }
        if (input.abortSignal?.aborted) {
          return abortedResult();
        }
        loadedSnapshot = null;
      }

      const rawSnapshot =
        loadedSnapshot ??
        createBaselineSnapshot({
          brainId: this.brainId,
          agentId: this.agentId,
          counterpartyKind: 'user',
          counterpartyId,
          config: this.config,
          nowMs: now,
          version: 0,
        });

      if (!this.isOpStale(prepOp)) {
        await this.publishObservedSnapshot(counterpartyId, rawSnapshot, prepOp);
      }
      const decayed = applyDecay(rawSnapshot, now, this.config, this.hexaco);

      // Step 5: Compute consumer outputs (synchronous lexical turn impact feeds memory salience pre-filing)
      let turnImpactDelta = 0;
      if (!suppressScoring && this.config.consumers.memorySalience && input.userText.length > 0) {
        const lexPreview = scoreTurn(input.userText, this.config, this.hexaco);
        if (!lexPreview.skipWrite) {
          turnImpactDelta = Math.max(
            Math.abs(lexPreview.deltas.trust),
            Math.abs(lexPreview.deltas.respect),
            this.config.axes.affection.enabled ? Math.abs(lexPreview.deltas.affection) : 0,
            Math.abs(lexPreview.deltas.tension),
          );
        }
      }
      let promptBlock: string | null = null;
      if (this.config.consumers.promptContext) {
        try {
          promptBlock = renderPromptPosture(decayed, this.config);
        } catch (err) {
          relationshipLog.warn('relationship.storage_failed', {
            operation: 'read',
            ...listedErrorFields(err),
          });
          this.invokeOnError(err, { operation: 'read', counterpartyKind: 'user' });
          // Stored locked boundaries exceed a lowered maxPromptTokens on a reopened store:
          // report the conflict to the operator, omit optional posture/milestones, and keep
          // persisted locked boundaries verbatim so ordinary turns keep running safely.
          promptBlock = renderLockedBoundariesOnly(decayed);
        }
      }
      const padOffset = this.config.consumers.moodCoupling ? derivePadOffset(decayed) : null;
      const salienceMultiplier = this.config.consumers.memorySalience
        ? deriveMemorySalience(decayed, turnImpactDelta)
        : 1.0;

      const prepResult: RelationshipTurnPrepResult = {
        suppressed: false,
        crisisActive,
        suppressScoring,
        suppressPrompt: false,
        snapshot: decayed,
        promptBlock,
        padOffset,
        salienceMultiplier,
        preparedAtMs: now,
      };
      const marker: PrepMarker =
        staleAfterRead || this.isOpStale(prepOp)
          ? { invalidated: true, refs: 0 }
          : this.acquirePrepMarker(counterpartyId);
      this.prepMeta.set(prepResult, {
        counterpartyId,
        rawSnapshot,
        marker,
        globalGen: prepOp.global,
        consumed: marker.invalidated,
      });
      if (!marker.invalidated) {
        this.prepFinalizer?.register(prepResult, { userId: counterpartyId, marker }, prepResult);
      }
      return prepResult;
    } finally {
      prepOp.release();
    }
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
    turnContext?: unknown;
    onCommitted?: (events: readonly RelationshipGmiEventHint[]) => void;
  }): Promise<RelationshipTurnObserveResult> {
    const counterpartyId = assertNonEmptyId(input.counterpartyId, 'counterpartyId');
    const { prep } = input;
    if (prep.suppressed || (prep.crisisActive && prep.suppressScoring)) {
      return { skipped: true, snapshot: prep.snapshot, event: null, gmiEvents: [] };
    }
    const prepInfo = this.prepMeta.get(prep);
    if (prepInfo) {
      const isStalePrep =
        prepInfo.counterpartyId !== counterpartyId ||
        prepInfo.marker.invalidated ||
        prepInfo.globalGen !== this.invalidationGen;
      if (!prepInfo.consumed) {
        prepInfo.consumed = true;
        this.prepFinalizer?.unregister(prep);
        this.releasePrepMarker(prepInfo.counterpartyId, prepInfo.marker);
      }
      if (isStalePrep) {
        return { skipped: true, snapshot: null, event: null, gmiEvents: [] };
      }
    }

    const observeOp = this.beginOp('user', counterpartyId);
    let opTransferred = false;
    try {
      if (!(await this.checkUserAllowed(counterpartyId, input.turnContext))) {
        if (!this.isOpStale(observeOp)) {
          this.setObservedEntry(counterpartyId, { snapshot: null, suppressed: true });
        }
        return { skipped: true, snapshot: null, event: null, gmiEvents: [] };
      }
      if (this.isOpStale(observeOp)) {
        return { skipped: true, snapshot: null, event: null, gmiEvents: [] };
      }

      const now =
        input.nowMs !== undefined ? assertFiniteTimestamp(input.nowMs, 'nowMs') : this.nowMs();
      const lex = scoreTurn(input.userText, this.config, this.hexaco);

      // Anchor preview and evaluator reads to the raw undecayed snapshot (or prep.preparedAtMs for
      // synthetic preps) so time decay is applied exactly once up to `now`.
      const rawFromPrep = prepInfo?.rawSnapshot;
      const previewSource =
        rawFromPrep ??
        (prep.snapshot
          ? { ...prep.snapshot, updatedAtMs: prep.preparedAtMs ?? now }
          : createBaselineSnapshot({
              brainId: this.brainId,
              agentId: this.agentId,
              counterpartyKind: 'user',
              counterpartyId,
              config: this.config,
              nowMs: now,
              version: 0,
            }));
      const previewAtEval = applyDecay(previewSource, now, this.config, this.hexaco);

      let evalResult: RelationshipEvaluatorResult | null = null;
      if (this.config.evaluator) {
        try {
          const rawEval = await this.config.evaluator({
            agentId: this.agentId,
            counterpartyId,
            userText: input.userText,
            assistantText: input.assistantText,
            snapshot: previewAtEval,
            hexaco: this.hexaco,
            nowMs: now,
          });
          if (this.isOpStale(observeOp)) {
            return { skipped: true, snapshot: null, event: null, gmiEvents: [] };
          }
          if (rawEval !== null && rawEval !== undefined) {
            this.validateEventInput(rawEval, true);
            if (rawEval.addBoundaries && rawEval.addBoundaries.length > 0) {
              const boundaryCheck = applyDelta(
                previewSource,
                {
                  source: 'evaluator',
                  reasonCode: rawEval.reasonCode,
                  addBoundaries: rawEval.addBoundaries,
                },
                this.config,
                this.hexaco,
                now,
              );
              this.assertLockedBoundaryBudget(boundaryCheck.next);
            }
            evalResult = rawEval;
          }
        } catch (err) {
          if (this.isOpStale(observeOp)) {
            return { skipped: true, snapshot: null, event: null, gmiEvents: [] };
          }
          this.reportHookError(err, 'user');
          evalResult = null;
        }
      }

      if (this.isOpStale(observeOp)) {
        return { skipped: true, snapshot: null, event: null, gmiEvents: [] };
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
        let previousSnapshot: RelationshipSnapshot | undefined;
        let addedMilestoneCount = 0;

        try {
          if (this.isOpStale(observeOp)) {
            return { skipped: true, snapshot: null, event: null, gmiEvents: [] };
          }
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
                previousSnapshot = applyDecay(current, now, this.config, this.hexaco);
                const applied = applyDelta(current, eventInput, this.config, this.hexaco, now);
                if (eventInput.addBoundaries && eventInput.addBoundaries.length > 0) {
                  this.assertLockedBoundaryBudget(applied.next);
                }
                addedMilestoneCount = applied.appliedDeltas.addedMilestones.length;
                const hasAppliedStructured =
                  applied.appliedDeltas.addedMilestones.length > 0 ||
                  applied.appliedDeltas.supersededMilestones.length > 0 ||
                  applied.appliedDeltas.addedBoundaries.length > 0;
                if (applied.maxAbsAxisDelta < 0.01 && !hasAppliedStructured) {
                  return {
                    next: current,
                    event: null,
                    skipWrite: true,
                  };
                }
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
          if (!outcome.event) {
            this.metricsState.skippedNoOpCount += 1;
            return {
              skipped: true,
              snapshot: this.isOpStale(observeOp)
                ? null
                : outcome.snapshot.version > 0
                  ? (previousSnapshot ?? outcome.snapshot)
                  : null,
              event: null,
              gmiEvents: [],
            };
          }
          this.emitCommitTelemetry('user', outcome.snapshot, outcome.event, outcome.casRetries ?? 0);
          if (this.isOpStale(observeOp)) {
            return { skipped: true, snapshot: null, event: null, gmiEvents: [] };
          }
          await this.publishCommittedSnapshot('user', counterpartyId, outcome.snapshot, now, observeOp);
          if (this.isOpStale(observeOp)) {
            return { skipped: true, snapshot: null, event: null, gmiEvents: [] };
          }

          const gmiEvents = this.computeGmiEvents(
            previousSnapshot,
            outcome.snapshot,
            addedMilestoneCount,
            source,
          );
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
            event: outcome.event,
            gmiEvents,
          };
        } finally {
          observeOp.release();
        }
      };

      const reportWriteFailure = (error: unknown): void => {
        this.metricsState.writeFailureCount += 1;
        relationshipLog.warn('relationship.storage_failed', {
          operation: 'write',
          ...listedErrorFields(error),
        });
        this.invokeOnError(error, {
          operation: 'score_write',
          counterpartyKind: 'user',
        });
      };

      if (this.config.writeMode === 'sync') {
        opTransferred = true;
        try {
          return await runWrite();
        } catch (error) {
          reportWriteFailure(error);
          return { skipped: false, snapshot: prep.snapshot, event: null, gmiEvents: [] };
        }
      }

      // Compute immediate turn-scoped GMI event hints synchronously using the single-decayed
      // evaluation snapshot so metaprompts match the committed transition without double-decay.
      const previewApplied = applyDelta(previewSource, eventInput, this.config, this.hexaco, now);
      const provisionalGmiEvents = this.computeGmiEvents(
        previewAtEval,
        previewApplied.next,
        previewApplied.appliedDeltas.addedMilestones.length,
        source,
      );

      // Tracked-async background write (always tracked for drain() and never silently dropped on failure)
      let bucket = this.pendingWrites.get(counterpartyId);
      if (!bucket) {
        bucket = new Set<Promise<void>>();
        this.pendingWrites.set(counterpartyId, bucket);
      }
      opTransferred = true;
      const tracked: Promise<void> = runWrite()
        .then(() => undefined)
        .catch((error) => {
          reportWriteFailure(error);
        })
        .finally(() => {
          bucket!.delete(tracked);
          if (bucket!.size === 0) {
            this.pendingWrites.delete(counterpartyId);
          }
        });
      bucket.add(tracked);

      return { skipped: false, snapshot: prep.snapshot, event: null, gmiEvents: provisionalGmiEvents };
    } finally {
      if (!opTransferred) {
        observeOp.release();
      }
    }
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
    const readOp = this.beginOp('user', id);
    try {
      const raw = await this.readSnapshotRaw('user', id, now);
      if (!raw || this.isOpStale(readOp)) {
        return null;
      }
      await this.publishObservedSnapshot(id, raw, readOp);
      return applyDecay(raw, now, this.config, this.hexaco);
    } finally {
      readOp.release();
    }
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

    const writeOp = this.beginOp('user', id);
    try {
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
              const repVal = rep.customAxes?.[k] ?? 0;
              const origVal = orig.customAxes?.[k] ?? 0;
              const diff = repVal - origVal;
              netCustomAxes[k] = Number.isFinite(diff)
                ? diff
                : repVal > origVal
                  ? Number.MAX_VALUE
                  : -Number.MAX_VALUE;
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
            if (replacement.addBoundaries && replacement.addBoundaries.length > 0) {
              this.assertLockedBoundaryBudget(applied.next);
            }

            const netDeltas: RelationshipDeltas = {};
            if (applied.appliedDeltas.trust !== 0) netDeltas.trust = applied.appliedDeltas.trust;
            if (applied.appliedDeltas.respect !== 0) netDeltas.respect = applied.appliedDeltas.respect;
            if (this.config.axes.affection.enabled && applied.appliedDeltas.affection !== 0) {
              netDeltas.affection = applied.appliedDeltas.affection;
            }
            if (applied.appliedDeltas.tension !== 0) netDeltas.tension = applied.appliedDeltas.tension;
            if (Object.keys(applied.appliedDeltas.customAxes).length > 0) {
              netDeltas.customAxes = applied.appliedDeltas.customAxes;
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

      if (!this.isOpStale(writeOp)) {
        await this.publishCommittedSnapshot('user', id, outcome.snapshot, now, writeOp);
      }
      if (outcome.event) {
        this.emitCommitTelemetry('user', outcome.snapshot, outcome.event, outcome.casRetries ?? 0);
      }
      return outcome.snapshot;
    } finally {
      writeOp.release();
    }
  }

  /** Read newest-first zero-PII provenance history for a user. Returns `[]` if suppressed/forgotten. */
  async getRelationshipHistory(
    userId: string,
    opts?: { limit?: number; sinceMs?: number },
  ): Promise<RelationshipEventRecord[]> {
    const id = assertNonEmptyId(userId, 'userId');
    const readOp = this.beginOp('user', id);
    try {
      if (!(await this.checkUserAllowed(id)) || this.isOpStale(readOp)) {
        return [];
      }
      const events = await this.store.listEvents(this.brainId, this.agentId, 'user', id, opts);
      if (this.isOpStale(readOp)) {
        return [];
      }
      return events;
    } finally {
      readOp.release();
    }
  }

  /** Reset relationship snapshot and events for a single user on this agent. */
  async resetRelationship(userId: string): Promise<void> {
    const id = assertNonEmptyId(userId, 'userId');
    for (let i = 0; i < 5 && this.pendingWritesOf(id).size > 0; i += 1) {
      await this.drain(id);
    }
    await this.store.resetPair(this.brainId, this.agentId, 'user', id);
    this.invalidateUser(id);
    this.consolidationCursors.delete(id);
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

    const writeOp = this.beginOp(counterpartyKind, counterpartyId);
    try {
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
            if (input.addBoundaries && input.addBoundaries.length > 0) {
              this.assertLockedBoundaryBudget(applied.next);
            }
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

      if (!this.isOpStale(writeOp)) {
        await this.publishCommittedSnapshot(
          counterpartyKind,
          counterpartyId,
          outcome.snapshot,
          now,
          writeOp,
        );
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
    } finally {
      writeOp.release();
    }
  }

  /**
   * Synchronous live-decayed snapshot reader for 60fps `getAvatarBindings(userId?)`.
   * Returns `null` when `userId` is omitted, unobserved, policy-suppressed,
   * crisis-suppressed, or invalidated so shared agents never leak another user's state.
   */
  getCachedSnapshot(userId?: string): RelationshipSnapshot | null {
    if (typeof userId !== 'string' || userId.trim().length === 0) return null;
    const entry = this.lastObservedSnapshots.get(userId);
    if (!entry || entry.suppressed || !entry.snapshot) return null;
    return applyDecay(entry.snapshot, this.nowMs(), this.config, this.hexaco);
  }

  /** Export a user's relationship state and provenance events in ID-free DSAR format. */
  async exportUser(userId: string): Promise<ExportedRelationshipState | null> {
    const id = assertNonEmptyId(userId, 'userId');
    const { snapshot, events } = await this.store.exportUser(this.brainId, this.agentId, id);
    return formatRelationshipExport(snapshot, events, this.config.profile);
  }

  /**
   * Sum and clamp accumulated relationship deltas since the last consolidation cycle for one user.
   * Serialized per user, gated by MemoryPolicy/ForgottenLedger, and anchored to the commit watermark
   * of read events rather than post-query wall clock time.
   */
  async consumeConsolidationDriftWindow(
    userId: string,
  ): Promise<RelationshipDriftInput | undefined> {
    const id = assertNonEmptyId(userId, 'userId');
    if (typeof this.store.sumDeltasAfterCursor !== 'function') {
      throw new TypeError(
        'relationship: store must implement sumDeltasAfterCursor() for resumable drift consumption',
      );
    }
    const sumAfterCursor = this.store.sumDeltasAfterCursor.bind(this.store);
    const prev = this.consolidationLocks.get(id) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(async (): Promise<RelationshipDriftInput | undefined> => {
        if (!(await this.checkUserAllowed(id))) {
          this.setObservedEntry(id, { snapshot: null, suppressed: true });
          return undefined;
        }
        await this.drainWrites(id);
        const op = this.beginOp('user', id);
        try {
          const cursor = this.consolidationCursors.get(id);
          const currentHistoryToken = await this.store.getHistoryToken?.(
            this.brainId,
            this.agentId,
            'user',
            id,
          );
          let historySwapped = Boolean(
            cursor &&
              cursor.historyToken !== undefined &&
              currentHistoryToken !== undefined &&
              cursor.historyToken !== currentHistoryToken,
          );
          let effectiveCursor = historySwapped ? undefined : cursor;
          let raw = await sumAfterCursor(
            this.brainId,
            this.agentId,
            'user',
            id,
            effectiveCursor?.eventId ?? '',
          );
          // If an import or reset replaced this pair's history between reading the token and
          // querying, rebase once from commit start so events from the new lineage are not skipped.
          if (
            !historySwapped &&
            cursor &&
            cursor.historyToken !== undefined &&
            raw.historyToken !== undefined &&
            cursor.historyToken !== raw.historyToken
          ) {
            historySwapped = true;
            effectiveCursor = undefined;
            raw = await sumAfterCursor(this.brainId, this.agentId, 'user', id, '');
          }
          if (this.isOpStale(op)) {
            return undefined;
          }
          const stillAllowed = await this.checkUserAllowed(id);
          if (!stillAllowed || this.isOpStale(op)) {
            return undefined;
          }
          if (raw.historyToken !== undefined) {
            const latestHistoryToken = await this.store.getHistoryToken?.(
              this.brainId,
              this.agentId,
              'user',
              id,
            );
            if (
              this.isOpStale(op) ||
              (latestHistoryToken !== undefined && latestHistoryToken !== raw.historyToken)
            ) {
              return undefined;
            }
          }
          const resolvedHistoryToken = raw.historyToken ?? currentHistoryToken;
          const rawLastEventId = raw.lastEventId;
          const hasNonZeroDelta =
            raw.trustDelta !== 0 ||
            raw.respectDelta !== 0 ||
            raw.affectionDelta !== 0 ||
            raw.tensionDelta !== 0;

          if (typeof rawLastEventId === 'string' && rawLastEventId.length > 0) {
            this.consolidationCursors.set(id, {
              eventId: rawLastEventId,
              ...(resolvedHistoryToken !== undefined ? { historyToken: resolvedHistoryToken } : {}),
            });
          } else if (hasNonZeroDelta) {
            throw new TypeError(
              'relationship: store.sumDeltasAfterCursor() must return a non-empty lastEventId commit watermark when returning non-zero drift deltas',
            );
          } else if (historySwapped || (effectiveCursor?.eventId && rawLastEventId === null)) {
            this.consolidationCursors.delete(id);
          }
          return clampDriftInput(raw, this.config.axes.affection.enabled);
        } finally {
          op.release();
        }
      });
    const marker = run.then(
      () => undefined,
      () => undefined,
    );
    this.consolidationLocks.set(id, marker);
    void marker.finally(() => {
      if (this.consolidationLocks.get(id) === marker) {
        this.consolidationLocks.delete(id);
      }
    });
    return run;
  }

  /** Prune expired events older than `cutoffMs` for this agent (optionally scoped to one user). */
  async pruneExpiredEvents(cutoffMs: number, userId?: string): Promise<number> {
    return this.store.pruneExpiredEvents(this.brainId, this.agentId, cutoffMs, userId);
  }

  /** GDPR Art. 17 erasure for a user on this engine's store + immediate cache invalidation. */
  async eraseUser(userId: string): Promise<{ snapshotsDeleted: number; eventsDeleted: number }> {
    const id = assertNonEmptyId(userId, 'userId');
    this.invalidateUser(id);
    try {
      return await this.store.eraseUser(this.brainId, id);
    } finally {
      this.invalidateUser(id);
      this.consolidationCursors.delete(id);
    }
  }

  /** Track an external post-turn async work item so `drain()` and `close()` wait for it. */
  trackExternalPending(userId: string, work: Promise<void>): void {
    const id = assertNonEmptyId(userId, 'userId');
    let bucket = this.pendingExternal.get(id);
    if (!bucket) {
      bucket = new Set<Promise<void>>();
      this.pendingExternal.set(id, bucket);
    }
    const tracked: Promise<void> = work
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        bucket!.delete(tracked);
        if (bucket!.size === 0) {
          this.pendingExternal.delete(id);
        }
      });
    bucket.add(tracked);
  }

  /** Expose live pending background write and stream promises for a user (used by `waitForSet`/`runningSinceDrain`). */
  pendingWritesOf(userId: string): ReadonlySet<Promise<void>> {
    const writes = this.pendingWrites.get(userId);
    const external = this.pendingExternal.get(userId);
    if (!writes && !external) return EMPTY_PROMISE_SET;
    if (writes && !external) return writes;
    if (!writes && external) return external;
    return new Set<Promise<void>>([...writes!, ...external!]);
  }

  private async drainBuckets(
    buckets: readonly Map<string, Set<Promise<void>>>[],
    userId?: string,
    timeoutMs?: number,
  ): Promise<{ drained: number; pendingAtDeadline: number }> {
    const promises: Promise<void>[] = [];
    for (const map of buckets) {
      if (userId !== undefined) {
        const set = map.get(userId);
        if (set) promises.push(...set);
      } else {
        for (const set of map.values()) {
          promises.push(...set);
        }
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

  /**
   * Wait for tracked background writes and external pending work to settle, optionally bounded by `timeoutMs`.
   * Matches `ForgetUserMemoryOptions.drain` return contract.
   */
  async drain(
    userId?: string,
    timeoutMs?: number,
  ): Promise<{ drained: number; pendingAtDeadline: number }> {
    return this.drainBuckets([this.pendingWrites, this.pendingExternal], userId, timeoutMs);
  }

  /**
   * Wait only for already-started store writes (`observeTurn` writes) to settle, without waiting
   * on external streams that have not finished yet (used by `exportUserMemory` and consolidation).
   */
  async drainWrites(
    userId?: string,
    timeoutMs?: number,
  ): Promise<{ drained: number; pendingAtDeadline: number }> {
    return this.drainBuckets([this.pendingWrites], userId, timeoutMs);
  }

  /** Clear per-session disclosure cadence state (called on session close / session forget). */
  clearSessionState(sessionId: string): void {
    this.sessionDisclosureState.delete(sessionId);
  }

  /** Immediately evict all cached snapshots and avatar projections for a user. */
  invalidateUser(userId: string): void {
    const prepMarker = this.userPrepMarkers.get(userId);
    if (prepMarker) {
      prepMarker.invalidated = true;
      this.userPrepMarkers.delete(userId);
    }
    const active = this.activeUserOps.get(userId);
    if (active) {
      for (const marker of active) {
        marker.invalidated = true;
      }
    }
    const suffix = `,${JSON.stringify(['user', userId]).slice(1)}`;
    for (const key of [...this.ttlCache.keys()]) {
      if (key.endsWith(suffix)) {
        this.ttlCache.delete(key);
      }
    }
    this.lastObservedSnapshots.delete(userId);
  }

  /** Immediately evict all cached snapshots and avatar projections (e.g. after `importFromSqlite` or Brain rotation). */
  clearCache(): void {
    this.invalidationGen += 1;
    for (const prepMarker of this.userPrepMarkers.values()) {
      prepMarker.invalidated = true;
    }
    this.userPrepMarkers.clear();
    for (const active of this.activeUserOps.values()) {
      for (const marker of active) {
        marker.invalidated = true;
      }
    }
    this.ttlCache.clear();
    this.lastObservedSnapshots.clear();
  }

  /** Zero-PII runtime observability metrics snapshot. */
  getMetrics(): RelationshipMetrics {
    return Object.freeze({
      ...this.metricsState,
      persistence: this.store.persistence,
    });
  }
}
