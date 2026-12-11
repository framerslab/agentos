/**
 * @fileoverview Public and internal TypeScript types for the opt-in per-user
 * and peer-agent RelationshipEngine.
 *
 * @module agentos/cognition/relationship/types
 */

import type { HexacoTraitKey, HexacoTraitValues } from '../substrate/personas/hexaco.js';
import type { PADState } from '../memory/core/config.js';
import type { RelationshipDriftInput } from '../memory/mechanisms/PersonaDriftMechanism.js';

/** Built-in relationship configuration presets. */
export type RelationshipProfile = 'professional' | 'friendly' | 'companion';

/** Discriminated counterparty type stored in SQL. Never mix 'user' and 'agent'. */
export type RelationshipCounterpartyKind = 'user' | 'agent';

/** Provenance source for every relationship delta event. */
export type RelationshipEventSource = 'lexicon' | 'system' | 'user' | 'operator' | 'evaluator';

/** Lexical scoring mode for automatic written-text turn evaluation. */
export type RelationshipLexiconMode = 'standard' | 'technical' | 'off';

/** Write execution mode for automatic post-turn updates. Explicit API calls always run 'sync'. */
export type RelationshipWriteMode = 'tracked-async' | 'sync';

/** Coarse relational posture stage derived via hysteresis bands. */
export type RelationshipStage = 'strained' | 'guarded' | 'neutral' | 'warm' | 'trusted';

/** Hysteresis band mirrored from personalityPrompt.ts (0.65/0.63, 0.35/0.37). */
export type RelationshipBand = 'low' | 'moderate' | 'high';

/** Strict ASCII regex enforced on every persisted reason_code (zero free-text PII). */
export const RELATIONSHIP_REASON_CODE_REGEX = /^[a-z0-9._:-]{1,64}$/;

/** Strict ASCII regex enforced on milestone, boundary, and custom axis keys. */
export const RELATIONSHIP_KEY_REGEX = /^[a-zA-Z0-9._:-]{1,64}$/;

/** Maximum allowed length for a non-PII milestone label. */
export const RELATIONSHIP_MILESTONE_LABEL_MAX = 120;

/** Maximum allowed length for a behavioral boundary rule. */
export const RELATIONSHIP_BOUNDARY_RULE_MAX = 160;

/** Hard token ceiling for prompt posture block injection. */
export const RELATIONSHIP_PROMPT_MAX_TOKENS = 120;

/** Hard character ceiling for prompt posture block injection. */
export const RELATIONSHIP_PROMPT_MAX_CHARS = 480;

/** Valid provenance sources for runtime checks. */
export const RELATIONSHIP_EVENT_SOURCES: readonly RelationshipEventSource[] = Object.freeze([
  'lexicon',
  'system',
  'user',
  'operator',
  'evaluator',
]);

/** Canonical 4 relational axes. affection is SQL NULL and null in JS when axes.affection.enabled === false. */
export interface RelationshipAxes {
  /** Perceived reliability and psychological safety (0..100). */
  trust: number;
  /** Perceived competence and mutual regard (0..100). */
  respect: number;
  /** Interpersonal fondness (0..100), or null when disabled (default in 'professional' / bare true). */
  affection: number | null;
  /** Active friction or strain (0..100; 0 = calm, 100 = high conflict). */
  tension: number;
}

/**
 * Specification for a host-defined domain axis (e.g. rapport, masteryConfidence, factionStanding).
 * Bounds and span (`max - min`) must lie within `[-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]`
 * so integer values and supersession reversals remain exact without float64 precision loss;
 * fractional values follow standard IEEE-754 double precision.
 */
export interface RelationshipAxisSpec {
  /** Starting value for new relationships; must lie within [min, max]. */
  initial: number;
  /** Inclusive lower bound (must be finite, >= -Number.MAX_SAFE_INTEGER, and < max). */
  min: number;
  /** Inclusive upper bound (must be finite, <= Number.MAX_SAFE_INTEGER, > min, with max - min <= Number.MAX_SAFE_INTEGER). */
  max: number;
  /** Optional linear decay rate toward baseline per hour (>= 0, default 0). */
  decayPerHour?: number;
  /** Target value that time decay moves toward (defaults to initial; must lie within [min, max]). */
  baseline?: number;
}

/** Normalized, frozen specification for a host-defined domain axis. */
export interface ResolvedRelationshipAxisSpec {
  readonly initial: number;
  readonly min: number;
  readonly max: number;
  readonly decayPerHour: number;
  readonly baseline: number;
}

/** Non-decaying milestone record with provenance and optional supersession pointer. */
export interface RelationshipMilestone {
  readonly id: string;
  /** Concise non-PII milestone label (max 120 chars). */
  readonly label: string;
  readonly setAtMs: number;
  readonly source: RelationshipEventSource;
  readonly supersededBy?: string;
}

/** Non-decaying boundary rule. Locked boundaries cannot be weakened by high trust/affection or removed by non-operators. */
export interface RelationshipBoundary {
  readonly id: string;
  /** Concise behavioral boundary rule injected into prompt posture (max 160 chars). */
  readonly rule: string;
  readonly locked: boolean;
  readonly setAtMs: number;
}

/** Hysteresis band snapshot tracked per pair to eliminate posture chatter near thresholds. */
export interface RelationshipBands {
  warmth: RelationshipBand;
  trust: RelationshipBand;
  respect: RelationshipBand;
  tension: RelationshipBand;
}

/** Immutable read snapshot of a counterparty's relationship state at a point in time (decay already applied). */
export interface RelationshipSnapshot {
  readonly brainId: string;
  readonly agentId: string;
  readonly counterpartyKind: RelationshipCounterpartyKind;
  readonly counterpartyId: string;
  readonly axes: Readonly<RelationshipAxes>;
  /** Derived warmth in [0, 1]; renormalized over active axes when affection is null. */
  readonly warmth: number;
  readonly stage: RelationshipStage;
  readonly bands: Readonly<RelationshipBands>;
  /** Axes explicitly disabled by config (truthfully exported in DSAR). */
  readonly disabledAxes: readonly ('affection')[];
  readonly customAxes: Readonly<Record<string, number>>;
  readonly milestones: readonly RelationshipMilestone[];
  readonly boundaries: readonly RelationshipBoundary[];
  readonly version: number;
  readonly lastSource: RelationshipEventSource;
  readonly lastReasonCode: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** Typed delta map persisted inside deltas_json (strictly finite numeric values + milestone/boundary IDs, zero raw text). */
export interface RelationshipDeltas {
  trust?: number;
  respect?: number;
  affection?: number;
  tension?: number;
  customAxes?: Record<string, number>;
  addedMilestones?: string[];
  supersededMilestones?: string[];
  addedBoundaries?: string[];
}

/** Input payload for explicit recordRelationshipEvent / supersedeRelationshipEvent / evaluator returns. */
export interface RelationshipEventInput {
  /** Provenance source (defaults to 'system' on explicit API calls, 'evaluator' for evaluator returns). */
  source?: RelationshipEventSource;
  /** Bounded ASCII reason token matching /^[a-z0-9._:-]{1,64}$/ (required; no free text or PII). */
  reasonCode: string;
  /** Numeric axis deltas applied and clamped to [0, 100] (or [spec.min, spec.max] for declared customAxes). Ignored for affection when affection is disabled; non-finite values and undeclared customAxes keys throw TypeError/RangeError. */
  deltas?: {
    trust?: number;
    respect?: number;
    affection?: number;
    tension?: number;
    customAxes?: Record<string, number>;
  };
  /** Non-decaying milestones to record atomically. */
  addMilestones?: Array<{ id: string; label: string }>;
  /** Existing milestone IDs to mark superseded by a replacement milestone ID. */
  supersedeMilestones?: Array<{ id: string; supersededBy: string }>;
  /** Non-decaying boundaries to record atomically. */
  addBoundaries?: Array<{ id: string; rule: string; locked?: boolean }>;
  /** Optional explicit event timestamp in Unix ms (defaults to engine clock nowMs()). */
  nowMs?: number;
}

/** Persisted zero-PII provenance event record from agentos_relationship_events. */
export interface RelationshipEventRecord {
  readonly eventId: string;
  readonly brainId: string;
  readonly agentId: string;
  readonly counterpartyKind: RelationshipCounterpartyKind;
  readonly counterpartyId: string;
  readonly source: RelationshipEventSource;
  readonly reasonCode: string;
  readonly deltas: Readonly<RelationshipDeltas>;
  readonly supersedesEventId: string | null;
  readonly createdAtMs: number;
}

/** Input handed to an optional custom evaluator hook. */
export interface RelationshipTurnContext {
  readonly agentId: string;
  readonly counterpartyId: string;
  readonly userText: string;
  readonly assistantText?: string;
  readonly snapshot: RelationshipSnapshot;
  readonly hexaco: Readonly<Record<HexacoTraitKey, number>>;
  readonly nowMs: number;
}

/** Return value of a custom evaluator hook. */
export interface RelationshipEvaluatorResult {
  readonly reasonCode: string;
  readonly deltas?: RelationshipEventInput['deltas'];
  readonly addMilestones?: RelationshipEventInput['addMilestones'];
  readonly addBoundaries?: RelationshipEventInput['addBoundaries'];
}

/**
 * Optional custom turn evaluator hook.
 *
 * **EU AI Act Compliance Notice (Regulation (EU) 2024/1689, Arts. 3(39), 5(1)(f), 50(3); EC Guidelines C(2025) 5052 final paras. 245, 251, 265):**
 * The built-in default scorer processes strictly written text and explicit events. Supplying biometric signals
 * (voice prosody, facial landmarks/video, gaze tracking, posture, or keystroke cadence) into this evaluator converts
 * your deployment into an EU AI Act Art. 3(39) emotion recognition system subject to Art. 50(3) disclosure and
 * **PROHIBITED in EU workplaces and educational institutions** under Art. 5(1)(f).
 *
 * **GDPR Art. 22(1) Notice:** Relationship scores represent conversational tone and memory state ONLY and must NOT
 * be used as the sole basis for automated decisions producing legal or similarly significant effects (credit,
 * employment, pricing, academic grading, or eligibility).
 */
export type RelationshipEvaluator = (
  ctx: RelationshipTurnContext,
) => RelationshipEvaluatorResult | null | undefined | Promise<RelationshipEvaluatorResult | null | undefined>;

/** Context handed to optional pre-scoring onCrisisSignal hook. */
export interface CrisisSignalContext {
  readonly text: string;
  readonly agentId: string;
  readonly counterpartyId: string;
  readonly nowMs: number;
}

/** Result returned by onCrisisSignal. When active is true, both suppressScoring and suppressPrompt default to true. */
export interface CrisisSignalResult {
  readonly active: boolean;
  /** Skip lexical/evaluator scoring for this turn (default true when active). */
  readonly suppressScoring?: boolean;
  /** Suppress relational prompt posture injection and PAD modulation for this turn (default true when active). */
  readonly suppressPrompt?: boolean;
}

/** Zero-PII metadata emitted to onCrisisBypassed (enables aggregate annual counting without core DB bloat). */
export interface CrisisBypassMeta {
  /** Monotonic process-local aggregate count of crisis-bypassed turns. Zero user IDs, zero text, zero PII. */
  readonly count: number;
  readonly timestampMs: number;
}

/** Context emitted to onDisclosureDue via pure nowMs elapsed-time math (zero setInterval timers). */
export interface DisclosureDueContext {
  readonly agentId: string;
  readonly counterpartyId: string;
  readonly reason: 'session_start' | 'interval_elapsed';
  readonly elapsedMs: number;
  readonly nowMs: number;
}

/** Toggle switches for each of the 5 downstream closed-loop consumers. */
export interface RelationshipConsumersConfig {
  /** Inject bounded <=120-token '## Relationship Context' prompt posture block. */
  promptContext: boolean;
  /** Apply clamped [-0.25, +0.25] PAD offset in CognitiveMemoryBridge.getPadState(). */
  moodCoupling: boolean;
  /** Apply clamped [0.85, 1.35] salience multiplier in EncodingModel & RetrievalPriorityScorer. */
  memorySalience: boolean;
  /** Populate live trust/affection/relationshipWarmth in agent.getAvatarBindings(userId?). */
  avatarBindings: boolean;
  /** Feed capped [-25, +25] RelationshipDriftInput into CognitiveMechanismsEngine.onConsolidation() (still gated by personaDrift.enabled: false). */
  driftFeed: boolean;
}

/** Axis configuration overrides. */
export interface RelationshipAxesConfig {
  trust?: { initial?: number; decayPerHour?: number };
  respect?: { initial?: number; decayPerHour?: number };
  affection?: { enabled?: boolean; initial?: number; decayPerHour?: number };
  tension?: { initial?: number; decayPerHour?: number };
}

/** Runtime observability counters (zero PII). */
export interface RelationshipMetrics {
  readonly readCount: number;
  readonly writeCount: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly skippedNoOpCount: number;
  readonly casConflictRetries: number;
  readonly writeFailureCount: number;
  readonly crisisBypassCount: number;
  readonly disclosureDueCount: number;
  /** Explicit persistence durability indicator ('memory' warns callers on RAM-only fallback). */
  readonly persistence: 'sql' | 'memory';
}

/** Full configuration object accepted by AgentOptions.relationship and new RelationshipEngine(). */
export interface RelationshipConfig {
  /** Must be true (or omitted inside an object config) to enable; explicit false disables completely. */
  enabled?: boolean;
  /** Named preset supplying baseline defaults (default: 'professional'). */
  profile?: RelationshipProfile;
  /** Per-axis initial values, decay rates, and affection enable toggle. */
  axes?: RelationshipAxesConfig;
  /** Host-defined domain axes (e.g. masteryConfidence, factionStanding). */
  customAxes?: Record<string, RelationshipAxisSpec>;
  /** Initial immutable or mutable boundaries applied to every new pair. */
  defaultBoundaries?: Array<{ id: string; rule: string; locked?: boolean }>;
  /** Fine-grained overrides for each of the 5 downstream consumers. */
  consumers?: Partial<RelationshipConsumersConfig>;
  /** Built-in written-text lexical scorer mode. */
  lexiconMode?: RelationshipLexiconMode;
  /** Extra case-insensitive domain terms neutralized before lexical scoring. */
  neutralTerms?: readonly string[];
  /** Optional custom evaluator hook (runs in addition to or instead of lexicon when lexiconMode === 'off'). */
  evaluator?: RelationshipEvaluator;
  /**
   * Hard token ceiling for prompt posture block (default 120, max 120, chars <= 480).
   * If a reopened store already persists locked boundaries that exceed a lowered budget,
   * `prepareTurn()` reports the conflict through `onError` and `relationship.storage_failed`,
   * omits optional posture/milestones, and keeps the persisted locked boundaries verbatim so turns continue safely.
   */
  maxPromptTokens?: number;
  /** Write mode for automatic post-turn updates (default 'tracked-async'). Explicit API calls always await synchronously. */
  writeMode?: RelationshipWriteMode;
  /** Override hot-snapshot cache TTL in ms (defaults: 30_000 on SQLite/RAM, 0 on PostgreSQL). */
  cacheTtlMs?: number;
  /** Maximum cached pairs in process LRU cache (default 1_000). */
  cacheMaxEntries?: number;
  /** Maximum provenance events retained per counterparty pair (default 200, min 1). */
  maxEventsPerPair?: number;
  /** Optional retention window in days for provenance event pruning (min 1; inherited from MemoryPolicy when active). */
  retentionDays?: number;
  /** Optional explicit store override (Brain-backed, standalone SqlRelationshipStore, or InMemoryRelationshipStore). */
  store?: IRelationshipStore;
  /** Optional injected monotonic clock in Unix ms (default Date.now). */
  nowMs?: () => number;
  /** Optional elapsed interval in ms for periodic AI disclosure reminders (default 10_800_000 in 'companion', undefined otherwise). Inert unless onDisclosureDue is set. */
  disclosureIntervalMs?: number;
  /** Optional disclosure callback driven purely by turn timestamps (zero setInterval timers). */
  onDisclosureDue?: (ctx: DisclosureDueContext) => void | Promise<void>;
  /** Optional pre-scoring crisis signal hook; atomically freezes lexical scoring and suppresses relational prompt/PAD modulation when active. */
  onCrisisSignal?: (ctx: CrisisSignalContext) => CrisisSignalResult | null | undefined | Promise<CrisisSignalResult | null | undefined>;
  /** Optional zero-PII callback invoked whenever onCrisisSignal triggers a bypass. */
  onCrisisBypassed?: (meta: CrisisBypassMeta) => void;
  /**
   * Loud error hook invoked on any background read/write/hook failure (never silently dropped).
   * Synchronous callbacks and async functions returning a Promise are both supported; rejected promises are caught non-blockingly.
   */
  onError?: (
    error: Error,
    context: { operation: 'read' | 'score_write' | 'prune' | 'hook'; counterpartyKind: RelationshipCounterpartyKind },
  ) => void;
}

/** Ergonomic option shape accepted by AgentOptions.relationship and BaseAgentConfig.relationship. */
export type RelationshipOption = boolean | RelationshipProfile | RelationshipConfig;

/** Normalized preset definition held in RELATIONSHIP_PRESETS. */
export interface RelationshipPresetDefinition {
  readonly profile: RelationshipProfile;
  readonly axes: {
    readonly trust: { readonly initial: number; readonly decayPerHour: number };
    readonly respect: { readonly initial: number; readonly decayPerHour: number };
    readonly affection: { readonly enabled: boolean; readonly initial: number | null; readonly decayPerHour: number };
    readonly tension: { readonly initial: number; readonly decayPerHour: number };
  };
  readonly consumers: Readonly<RelationshipConsumersConfig>;
  readonly lexiconMode: RelationshipLexiconMode;
  readonly maxPromptTokens: number;
  readonly writeMode: RelationshipWriteMode;
  readonly maxEventsPerPair: number;
  readonly disclosureIntervalMs: number | undefined;
}

/** Fully validated, normalized runtime relationship configuration. */
export interface ResolvedRelationshipConfig {
  readonly profile: RelationshipProfile;
  readonly axes: {
    readonly trust: { readonly initial: number; readonly decayPerHour: number };
    readonly respect: { readonly initial: number; readonly decayPerHour: number };
    readonly affection: { readonly enabled: boolean; readonly initial: number | null; readonly decayPerHour: number };
    readonly tension: { readonly initial: number; readonly decayPerHour: number };
  };
  readonly customAxes: Readonly<Record<string, ResolvedRelationshipAxisSpec>>;
  readonly defaultBoundaries: readonly { readonly id: string; readonly rule: string; readonly locked: boolean }[];
  readonly consumers: Readonly<RelationshipConsumersConfig>;
  readonly lexiconMode: RelationshipLexiconMode;
  readonly neutralTerms: ReadonlySet<string>;
  readonly evaluator?: RelationshipEvaluator;
  readonly maxPromptTokens: number;
  readonly writeMode: RelationshipWriteMode;
  readonly cacheTtlMs?: number;
  readonly cacheMaxEntries: number;
  readonly maxEventsPerPair: number;
  readonly retentionDays?: number;
  readonly store?: IRelationshipStore;
  readonly nowMs: () => number;
  readonly disclosureIntervalMs?: number;
  readonly onDisclosureDue?: (ctx: DisclosureDueContext) => void | Promise<void>;
  readonly onCrisisSignal?: (ctx: CrisisSignalContext) => CrisisSignalResult | null | undefined | Promise<CrisisSignalResult | null | undefined>;
  readonly onCrisisBypassed?: (meta: CrisisBypassMeta) => void;
  readonly onError?: (
    error: Error,
    context: { operation: 'read' | 'score_write' | 'prune' | 'hook'; counterpartyKind: RelationshipCounterpartyKind },
  ) => void;
}

/** HEXACO-derived sensitivity multipliers for relationship transitions. */
export interface HexacoRelationshipSensitivity {
  readonly trustGain: number;
  readonly trustLoss: number;
  readonly respectDelta: number;
  readonly affectionGain: number;
  readonly affectionLoss: number;
  readonly tensionGain: number;
  readonly tensionCooling: number;
}

/** Output of the deterministic written-text lexical scorer. */
export interface TurnScoreResult {
  readonly reasonCode: string;
  readonly deltas: {
    readonly trust: number;
    readonly respect: number;
    readonly affection: number;
    readonly tension: number;
  };
  readonly compound: number;
  readonly coverageAlpha: number;
  readonly hostilityFlag: boolean;
  readonly skipWrite: boolean;
}

/** Pre-turn orchestration output consumed by GMI and agent() runtimes. */
export interface RelationshipTurnPrepResult {
  readonly suppressed: boolean;
  readonly crisisActive: boolean;
  readonly suppressScoring: boolean;
  readonly suppressPrompt: boolean;
  readonly snapshot: RelationshipSnapshot | null;
  readonly promptBlock: string | null;
  readonly padOffset: PADState | null;
  readonly salienceMultiplier: number;
  /** Timestamp in Unix ms at which `snapshot` was decayed during preparation. */
  readonly preparedAtMs?: number;
}

/** GMI event hint emitted when a turn crosses a threshold, spikes tension, repairs rapport, or records milestones. */
export interface RelationshipGmiEventHint {
  readonly kind:
    | 'milestone'
    | 'trust_milestone'
    | 'tension_spike'
    | 'repair'
    | 'threshold_crossed';
  readonly previousStage?: RelationshipStage;
  readonly nextStage: RelationshipStage;
  readonly milestoneCount?: number;
  readonly trust?: number;
  readonly tension?: number;
  readonly source: RelationshipEventSource;
}

/** Post-turn observation output. */
export interface RelationshipTurnObserveResult {
  readonly skipped: boolean;
  readonly snapshot: RelationshipSnapshot | null;
  readonly event: RelationshipEventRecord | null;
  readonly gmiEvents: readonly RelationshipGmiEventHint[];
}

/** Storage backend contract implemented by BrainRelationshipStore, SqlRelationshipStore, and InMemoryRelationshipStore. */
export interface IRelationshipStore {
  readonly persistence: 'sql' | 'memory';
  readonly dialect: 'sqlite' | 'postgres' | 'memory';
  /** Read snapshot row for a single pair (no event-table query). */
  getSnapshot(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
  ): Promise<RelationshipSnapshot | null>;
  /**
   * Atomically apply a pure transition function with optimistic version CAS (max 3 retries on conflict;
   * each attempt executes inside its own fresh SQL transaction so Postgres REPEATABLE READ / concurrent commits
   * are visible) and insert the zero-PII event row in the same transaction.
   * When the transition yields zero effective change (max(|delta|) < 0.01 and no milestone/boundary/supersession),
   * performs zero DB writes and returns { snapshot, event: null, casRetries }.
   */
  applyTransition(params: {
    brainId: string;
    agentId: string;
    counterpartyKind: RelationshipCounterpartyKind;
    counterpartyId: string;
    createDefault: (nowMs: number) => RelationshipSnapshot;
    supersedeEventId?: string;
    compute: (
      current: RelationshipSnapshot,
      supersededEvent?: RelationshipEventRecord,
    ) => {
      next: RelationshipSnapshot;
      event: Omit<RelationshipEventRecord, 'eventId'> | null;
      skipWrite: boolean;
    };
    maxEventsPerPair: number;
    retentionDays?: number;
    nowMs: number;
  }): Promise<{ snapshot: RelationshipSnapshot; event: RelationshipEventRecord | null; casRetries: number }>;
  /** Read recent provenance events for a pair (newest first). */
  listEvents(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    opts?: { limit?: number; sinceMs?: number },
  ): Promise<RelationshipEventRecord[]>;
  /** Read a single event by ID scoped strictly to brainId + counterparty. */
  getEvent(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    eventId: string,
  ): Promise<RelationshipEventRecord | null>;
  /**
   * Sum event deltas strictly after `sinceMs` (timestamp query) or strictly after `sinceEventId`
   * when supplied, returning the watermark of the summed rows.
   */
  sumDeltasSince(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    sinceMs: number,
    sinceEventId?: string,
  ): Promise<
    RelationshipDriftInput & {
      readonly lastCreatedAtMs: number;
      readonly lastEventId: string | null;
      readonly historyToken?: string;
    }
  >;
  /**
   * Sum event deltas strictly after commit cursor `sinceEventId` (`''` for the beginning of the
   * pair's history) in deterministic commit order, returning the exact commit watermark read.
   * Required on custom stores whenever `consumers.driftFeed` is enabled; timestamps are never
   * used as resumable drift cursors.
   */
  sumDeltasAfterCursor?(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
    sinceEventId: string,
  ): Promise<
    RelationshipDriftInput & {
      readonly lastEventId: string | null;
      readonly historyToken?: string;
    }
  >;
  /**
   * Optional lineage token identifying a pair's current event history. Changes when an import
   * replaces that pair's history and stays stable for pairs an import leaves unchanged.
   */
  getHistoryToken?(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
  ): string | undefined | Promise<string | undefined>;
  /** Reset a single pair (deletes snapshot + events for that exact (brainId, agentId, kind, id)). */
  resetPair(
    brainId: string,
    agentId: string,
    counterpartyKind: RelationshipCounterpartyKind,
    counterpartyId: string,
  ): Promise<number>;
  /**
   * GDPR Art. 17 hard-delete strictly for counterparty_kind = 'user' across ALL agents in brainId.
   * Returns total rows deleted (events + snapshots). NEVER deletes counterparty_kind = 'agent'.
   */
  eraseUser(brainId: string, userId: string): Promise<{ snapshotsDeleted: number; eventsDeleted: number }>;
  /** Read all user snapshots + events for an agent in brainId (for exportUserMemory, strictly counterparty_kind = 'user'). */
  exportUser(
    brainId: string,
    agentId: string,
    userId: string,
  ): Promise<{ snapshot: RelationshipSnapshot | null; events: RelationshipEventRecord[] }>;
  /**
   * Prune user events older than cutoffMs scoped strictly to `(brainId, agentId)`
   * (and optionally one `userId`). Never touches other agents or peer-agent events.
   */
  pruneExpiredEvents(brainId: string, agentId: string, cutoffMs: number, userId?: string): Promise<number>;
  /** List distinct user counterparty IDs held in brainId (for tombstone replay). */
  listHeldUserIds(brainId: string): Promise<string[]>;
}

/**
 * Machine-readable GDPR Art. 15/20 & CCPA export payload stored under UserMemoryExport.held.relationship.
 * Intentionally omits counterpartyId / userId.
 */
export interface ExportedRelationshipState {
  readonly origin: 'inferred';
  /** Active preset name when RelationshipEngine is currently enabled; omitted on cold DSAR reads when engine is off. */
  readonly profile?: RelationshipProfile;
  readonly axes: Readonly<RelationshipAxes>;
  readonly warmth: number;
  readonly stage: RelationshipStage;
  readonly disabledAxes: readonly ('affection')[];
  readonly customAxes: Readonly<Record<string, number>>;
  readonly milestones: readonly RelationshipMilestone[];
  readonly boundaries: readonly RelationshipBoundary[];
  readonly updatedAt: string;
  readonly events: ReadonlyArray<{
    readonly eventId: string;
    readonly source: RelationshipEventSource;
    readonly reasonCode: string;
    readonly deltas: Readonly<RelationshipDeltas>;
    readonly supersedesEventId: string | null;
    readonly createdAt: string;
  }>;
}

/** Re-export for consumers using HexacoTraitValues with relationship helpers. */
export type { HexacoTraitValues, PADState, RelationshipDriftInput };
