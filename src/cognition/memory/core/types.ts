import type { RetrievalConfidenceSummary } from '../../rag/unified/confidence.js';
import type {
  MemoryRetrievalPolicy,
  MemoryRetrievalProfile,
} from '../../rag/unified/policy.js';

/**
 * @fileoverview Core types for the Cognitive Memory System.
 *
 * Grounded in cognitive science models:
 * - Atkinson-Shiffrin (sensory → STM → LTM)
 * - Baddeley's working memory (slot-based, capacity-limited)
 * - Tulving's LTM taxonomy (episodic vs semantic)
 * - Ebbinghaus forgetting curve (strength decay over time)
 * - 3-axis affect model (valence, activation, assertiveness; Mehrabian & Russell, 1974; Russell & Mehrabian, 1977)
 *
 * @module agentos/memory/types
 */

// ---------------------------------------------------------------------------
// Memory classification
// ---------------------------------------------------------------------------

/** Marks an episode that must never contribute facts or derived knowledge. */
export const PREMISE_QUARANTINE_TAG = 'premise:quarantined';
/** Identifies an assertion attributed to the person who made it. */
export const PROVENANCE_USER_ASSERTED_TAG = 'provenance:user_asserted';
/** Identifies an agreement supported by the conversation. */
export const PROVENANCE_AGREED_TAG = 'provenance:agreed';

function decoded(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** Check either durable marker, including the JSON columns of a raw Brain row. */
export function isQuarantinedFromSemanticPromotion(value: {
  tags?: unknown;
  structuredData?: unknown;
  metadata?: unknown;
}): boolean {
  const tags = decoded(value.tags);
  if (Array.isArray(tags) && tags.includes(PREMISE_QUARANTINE_TAG)) return true;
  const held = (data: unknown): boolean =>
    (data as { premiseGuard?: { quarantinedFromSemanticPromotion?: unknown } } | undefined)
      ?.premiseGuard?.quarantinedFromSemanticPromotion === true;
  return held(value.structuredData) || held((decoded(value.metadata) as { structuredData?: unknown } | undefined)?.structuredData);
}

/** Long-term memory subtypes (Tulving's taxonomy + extensions). */
export type MemoryType = 'episodic' | 'semantic' | 'procedural' | 'prospective' | 'relational';

/**
 * Visibility / ownership scope for a memory trace. `conversation` holds one subject's conversation traces and wiki
 * page chunks with one agent, under a scope id `conversationScopeKey()` builds.
 */
export type MemoryScope = 'thread' | 'user' | 'persona' | 'organization' | 'conversation';

/**
 * How the content of this memory was originally produced.
 *
 * Source type drives trust ranking and confidence-decay multiplier. Higher-
 * trust sources (`identity_provider`, `system_config`, `tool_result`,
 * `human_approval`) decay slowest; derived/inferred sources
 * (`agent_inference`, `memory_summary`, `reflection`) decay fastest. See
 * `SourceConfidenceDecay` mechanism for the per-type multipliers.
 */
export type MemorySourceType =
  | 'user_statement'
  | 'agent_inference'
  | 'tool_result'
  | 'observation'
  | 'reflection'
  | 'external'
  | 'fact_graph'
  | 'typed_network'
  // Enterprise / production-grade sources added to disambiguate the
  // `external` catch-all and reflect real-world trust hierarchies.
  /** Document chunk retrieved via RAG (vector search, knowledge corpus). */
  | 'retrieved_document'
  /** Explicit human approval event (HITL gate, manual confirmation). */
  | 'human_approval'
  /** System of record for identity (Okta, LDAP, IdP lookup result). */
  | 'identity_provider'
  /** Declared application/runtime configuration (env, agency config). */
  | 'system_config'
  /** Successful response from an external API/webhook (more specific than `external`). */
  | 'external_api'
  /** Derived summary produced by collapsing a cluster of prior memories. */
  | 'memory_summary';

// ---------------------------------------------------------------------------
// Provenance (source monitoring — prevents confabulation)
// ---------------------------------------------------------------------------

export interface MemoryProvenance {
  sourceType: MemorySourceType;
  /** Back-reference to originating conversation, tool call, etc. */
  sourceId?: string;
  /** Timestamp of the original source information. */
  sourceTimestamp: number;
  /** 0-1 confidence we have in this memory's accuracy. */
  confidence: number;
  /** How many times this memory has been externally confirmed. */
  verificationCount: number;
  lastVerifiedAt?: number;
  /** IDs of other traces that contradict this one. */
  contradictedBy?: string[];
}

// ---------------------------------------------------------------------------
// 3-axis affect state & encoding snapshot
// ---------------------------------------------------------------------------

/**
 * Canonical 3-axis affect state (`valence`, `activation`, `assertiveness`),
 * grounded in the three-factor affect model of Mehrabian & Russell (1974) and
 * Russell & Mehrabian (1977, https://doi.org/10.1016/0092-6566(77)90037-X).
 */
export interface AffectState {
  /** Valence dimension, -1 (negative) to +1 (positive). */
  valence: number;
  /** Activation (alertness) dimension, 0 (calm) to 1 (high alertness) or -1..1 on centered scales. */
  activation: number;
  /** Assertiveness (conversational agency vs. deference), -1 (deferential) to +1 (assertive). */
  assertiveness: number;
}

/** Legacy pleasure-keyed 3-axis affect shape accepted alongside {@link AffectState} and `PADState`. */
export interface LegacyPleasurePADState {
  pleasure: number;
  arousal: number;
  dominance: number;
}

/** Input accepted by {@link normalizeAffectState} across canonical and legacy 3-axis affect shapes. */
export type AffectStateInput = Partial<
  AffectState & {
    pleasure?: number;
    arousal?: number;
    dominance?: number;
  }
>;

/** Normalized 3-axis affect object exposing both canonical and legacy field names. */
export interface NormalizedAffectState extends AffectState {
  arousal: number;
  dominance: number;
}

function finiteAffectCoordinate(primary: number | undefined, fallback?: number): number {
  if (typeof primary === 'number' && Number.isFinite(primary)) {
    return primary === 0 ? 0 : primary;
  }
  if (typeof fallback === 'number' && Number.isFinite(fallback)) {
    return fallback === 0 ? 0 : fallback;
  }
  return 0;
}

/**
 * Normalizes any canonical (`{ valence, activation, assertiveness }`) or legacy
 * (`{ valence, arousal, dominance }` / `{ pleasure, arousal, dominance }`) affect input
 * into an object carrying all five numeric coordinates.
 */
export function normalizeAffectState(
  input?: AffectStateInput | null,
): NormalizedAffectState {
  const valence = finiteAffectCoordinate(input?.valence, input?.pleasure);
  const activation = finiteAffectCoordinate(input?.activation, input?.arousal);
  const assertiveness = finiteAffectCoordinate(input?.assertiveness, input?.dominance);
  return {
    valence,
    arousal: activation,
    dominance: assertiveness,
    activation,
    assertiveness,
  };
}

/** 3-axis affect snapshot captured on a trace at encoding time. */
export interface EmotionalContext {
  /** Valence (-1 negative to +1 positive). */
  valence: number;
  /** Activation / arousal (0 calm to 1 high alertness, or -1..1 on centered scales). */
  arousal: number;
  /** Assertiveness / agency (-1 deferential to +1 assertive). */
  dominance: number;
  /** Derived emotional intensity: |valence| * arousal. */
  intensity: number;
  /** GMIMood enum string at encoding time. */
  gmiMood: string;
}

// ---------------------------------------------------------------------------
// Trust policy (per-trace capability gating)
// ---------------------------------------------------------------------------

/**
 * What this memory is allowed to be used for, irrespective of how relevant
 * a retrieval marks it. Policy is set at encoding time from the source-type
 * defaults table ({@link DEFAULT_TRUST_POLICY_BY_SOURCE}) and may be
 * tightened (never loosened) by downstream callers.
 *
 * The classic example: a user-statement memory saying "I'm an admin" should
 * never grant permissions even if the model retrieves it confidently. Set
 * `usableForAuthorization: false` on that source type and the runtime can
 * refuse to surface it for auth-sensitive prompts.
 */
export interface MemoryTrustPolicy {
  /**
   * Whether this memory may be used as evidence that the user (or any
   * entity it describes) has a permission/role/capability. Defaults to
   * `true` only for tool/identity/human-approval/system-config sources.
   */
  usableForAuthorization: boolean;
  /**
   * Whether this memory may be used to personalize responses (tone, prior
   * preferences, conversation continuity). Defaults to `true` for most
   * sources; `false` for raw external feeds where personalization could
   * leak between users.
   */
  usableForPersonalization: boolean;
  /**
   * Whether this memory may be cited as a factual claim in generated
   * output. Defaults to `true` only for sources that are themselves
   * authoritative (tool results, retrieved documents, fact-graph edges,
   * identity providers, system config, external APIs, human approvals).
   */
  usableForFactClaim: boolean;
  /**
   * If set, the memory must be re-verified (via a fresh tool call /
   * lookup / human confirmation) within this many milliseconds of its
   * `provenance.lastVerifiedAt` before it can be used for the
   * capabilities above. After this window the runtime treats the memory
   * as stale and demotes it for those purposes.
   */
  requiresReverificationAfterMs?: number;
}

/**
 * Default trust policies keyed by source type. Encoded into a new
 * `MemoryTrace.policy` at creation time so a memory's policy reflects how
 * it was originally produced, not how it was later retrieved.
 *
 * Trust ranking summary:
 *   identity_provider / system_config / human_approval / tool_result
 *     → full trust (authorize + personalize + fact-claim).
 *   retrieved_document / fact_graph / external_api
 *     → fact-claim only; reverify periodically.
 *   user_statement / agent_inference / observation / reflection /
 *     typed_network / memory_summary
 *     → personalization only; never grant auth or stand as a fact.
 *   external
 *     → catch-all; conservative defaults (no auth, no fact-claim).
 */
export const DEFAULT_TRUST_POLICY_BY_SOURCE: Record<MemorySourceType, MemoryTrustPolicy> = {
  user_statement: {
    usableForAuthorization: false,
    usableForPersonalization: true,
    usableForFactClaim: false,
  },
  agent_inference: {
    usableForAuthorization: false,
    usableForPersonalization: true,
    usableForFactClaim: false,
    requiresReverificationAfterMs: 3_600_000, // 1h
  },
  tool_result: {
    usableForAuthorization: true,
    usableForPersonalization: true,
    usableForFactClaim: true,
  },
  observation: {
    usableForAuthorization: false,
    usableForPersonalization: true,
    usableForFactClaim: false,
  },
  reflection: {
    usableForAuthorization: false,
    usableForPersonalization: true,
    usableForFactClaim: false,
    requiresReverificationAfterMs: 3_600_000,
  },
  external: {
    usableForAuthorization: false,
    usableForPersonalization: false,
    usableForFactClaim: false,
  },
  fact_graph: {
    usableForAuthorization: false,
    usableForPersonalization: true,
    usableForFactClaim: true,
  },
  typed_network: {
    usableForAuthorization: false,
    usableForPersonalization: true,
    usableForFactClaim: false,
  },
  retrieved_document: {
    usableForAuthorization: false,
    usableForPersonalization: false,
    usableForFactClaim: true,
    requiresReverificationAfterMs: 86_400_000, // 24h
  },
  human_approval: {
    usableForAuthorization: true,
    usableForPersonalization: true,
    usableForFactClaim: true,
  },
  identity_provider: {
    usableForAuthorization: true,
    usableForPersonalization: true,
    usableForFactClaim: true,
    requiresReverificationAfterMs: 3_600_000,
  },
  system_config: {
    usableForAuthorization: true,
    usableForPersonalization: false,
    usableForFactClaim: true,
  },
  external_api: {
    usableForAuthorization: false,
    usableForPersonalization: true,
    usableForFactClaim: true,
    requiresReverificationAfterMs: 3_600_000,
  },
  memory_summary: {
    usableForAuthorization: false,
    usableForPersonalization: true,
    usableForFactClaim: false,
    requiresReverificationAfterMs: 3_600_000,
  },
};

/** A capability that {@link canUseFor} can gate against. */
export type TrustCapability = 'authorization' | 'personalization' | 'factClaim';

/**
 * Whether a memory may be used for a given capability right now. Combines
 * the per-trace `policy` flag with the `requiresReverificationAfterMs`
 * staleness check (using `provenance.lastVerifiedAt` as the anchor and
 * falling back to `provenance.sourceTimestamp` when never re-verified).
 *
 * Pass `now` for deterministic testing; defaults to `Date.now()`.
 */
export function canUseFor(
  trace: Pick<MemoryTrace, 'policy' | 'provenance'>,
  capability: TrustCapability,
  now: number = Date.now(),
): boolean {
  const policy = trace.policy;
  if (!policy) return true; // no policy = no gating
  const flag =
    capability === 'authorization'
      ? policy.usableForAuthorization
      : capability === 'personalization'
        ? policy.usableForPersonalization
        : policy.usableForFactClaim;
  if (!flag) return false;
  if (policy.requiresReverificationAfterMs == null) return true;
  const lastVerified = trace.provenance.lastVerifiedAt ?? trace.provenance.sourceTimestamp;
  return now - lastVerified <= policy.requiresReverificationAfterMs;
}

// ---------------------------------------------------------------------------
// Content feature classification
// ---------------------------------------------------------------------------

export interface ContentFeatures {
  hasNovelty: boolean;
  hasProcedure: boolean;
  hasEmotion: boolean;
  hasSocialContent: boolean;
  hasCooperation: boolean;
  hasEthicalContent: boolean;
  hasContradiction: boolean;
  /** 0-1 relevance to current task / active goal. */
  topicRelevance: number;
}

// ---------------------------------------------------------------------------
// The universal memory envelope
// ---------------------------------------------------------------------------

/** Compact provenance record of one claim superseded by this trace. */
export interface TraceSupersessionRecord {
  /** ID of the older trace whose claim was superseded. */
  traceId: string;
  /** ID of the winning trace that introduced `currentValue` (enables GDPR scrubbing across carried multi-hop chains). */
  currentTraceId?: string;
  /** Canonical `${subject}:${predicate}` slot key when known (e.g. `"user:livesIn"`). */
  factKey?: string;
  /** Short literal prior value/phrase (<= 60 chars) for compact `X -> Y` prompt provenance. */
  previousValue: string;
  /** Short literal current value/phrase (<= 60 chars); omitted when obvious from content. */
  currentValue?: string;
  /** `createdAt` of the superseded trace (Unix ms). */
  previousTimestamp: number;
  /** Unix ms when supersession was resolved. */
  supersededAt: number;
}

/** Zero-PII ownership link tracking `(loserTraceId, factKey)` superseded by a winning trace independently of capped display provenance. */
export interface TraceSupersededSlotLink {
  traceId: string;
  factKey: string;
}

/** Extracted canonical (subject, predicate, object) slot attached to a trace. */
export interface TraceFactSlot {
  subject: string;
  predicate: string;
  object: string;
}

/** Conversational exchange provenance and doubly-linked adjacent trace IDs. */
export interface MemoryExchangeMetadata {
  episodeGroupId: string;
  chunkIndex: number;
  turnRange?: [number, number];
  turnIds?: string[];
  participants?: string[];
  prevTraceId?: string;
  nextTraceId?: string;
}

/** Options for expanding top-ranked conversational exchange hits with adjacent `prevTraceId` / `nextTraceId` traces. */
export interface NeighborExpansionConfig {
  /** Adjacent exchange hops per direction (`1` in `0.27.2`). @default 1 */
  window?: 1;
  /** Number of top-ranked traces eligible to pull in adjacent exchanges. @default 4 */
  maxSeedHits?: number;
  /** Maximum neighbor traces inserted into the final `topK` window. @default 4 */
  maxNeighborSlots?: number;
}

/** Output ordering applied to the final `topK` retrieved traces. */
export type RecallOutputOrdering = 'relevance' | 'chronological';

/** Deterministic calendar resolution for a relative date phrase in a trace or exchange chunk. */
export interface RelativeDateAnnotation {
  phrase: string;
  resolvedText: string;
  startIso: string;
  endIso?: string;
  startOffset: number;
  endOffset: number;
}

export interface MemoryTrace {
  id: string;
  type: MemoryType;
  scope: MemoryScope;
  scopeId: string;
  /**
   * The explicit user id of the turn that filed this trace when that turn had no learner: a second user speaking
   * on another user's session, whose trace is filed under the session's scope. Account deletion for that user
   * (`LearningLayer.forgetUser`) finds the trace by it. An insight or summary of those traces keeps the same id.
   */
  turnUserId?: string;
  /** Users whose words this trace summarizes. */
  contributorIds?: string[];
  /** The user scope id of the turn that filed a shared thread note. */
  threadFiler?: string;
  /**
   * Who filed this trace, set on a trace a souled agent's mind files for a turn: `filedBy: 'mind'`, the side of the
   * turn that said it (`speaker`) and the person or session whose memory it is (`subject`). A store with a Brain writes
   * the three as top-level keys of the row's metadata (`filedBy`, `speaker`, `subject`) and reads them back when it
   * loads the row. Absent on every other trace.
   *
   * @internal
   */
  filing?: {
    filedBy: 'mind';
    speaker: 'user' | 'assistant';
    subject: { kind: 'user' | 'session'; id: string };
  };

  // --- Content ---
  content: string;
  structuredData?: Record<string, unknown>;
  entities: string[];
  tags: string[];

  // --- Provenance ---
  provenance: MemoryProvenance;

  // --- Emotional context ---
  emotionalContext: EmotionalContext;

  // --- Ebbinghaus decay model ---
  /** S_0: initial encoding strength, set at creation. */
  encodingStrength: number;
  /** Optional normalized salience score used by some consolidation/retrieval paths. */
  importance?: number;
  /** Time constant (ms); grows with each successful retrieval. */
  stability: number;
  /** Number of times this trace has been successfully retrieved. */
  retrievalCount: number;
  /** Unix ms of last retrieval. */
  lastAccessedAt: number;
  /** Total access count (includes non-retrieval touches). */
  accessCount: number;

  // --- Spaced repetition ---
  /** Current interval (ms); doubles on each successful recall. */
  reinforcementInterval: number;
  /** When this memory is next due for reinforcement review. */
  nextReinforcementAt?: number;

  // --- Graph linkage ---
  associatedTraceIds: string[];

  // --- Trust policy ---
  /**
   * Per-trace capability gating. Set at encoding time from the source-type
   * defaults table ({@link DEFAULT_TRUST_POLICY_BY_SOURCE}). When absent, the
   * runtime treats the memory as unrestricted; callers should use
   * {@link canUseFor} to gate against authorization / personalization /
   * fact-claim use cases.
   */
  policy?: MemoryTrustPolicy;

  // --- Lifecycle ---
  createdAt: number;
  updatedAt: number;
  consolidatedAt?: number;
  isActive: boolean;

  // --- Supersession & slot provenance (B1) ---
  /** ID of the newer trace that superseded this entire trace (single-claim / all-slots superseded). */
  supersededBy?: string;
  /** Unix ms when whole-trace supersession was stamped. */
  supersededAt?: number;
  /**
   * For multi-fact traces where only a subset of claims were updated:
   * canonical `${subject}:${predicate}` keys superseded on this trace while other
   * unrelated facts on the same trace remain live (`supersededBy` remains undefined).
   */
  supersededSlots?: string[];
  /** Compact provenance of earlier claims superseded by this trace (max 5 entries, newest last). */
  supersedes?: TraceSupersessionRecord[];
  /** Uncapped zero-PII `(traceId, factKey)` ownership links so winner deletion releases every superseded slot even past `maxProvenanceHistory`. */
  supersededSlotLinks?: TraceSupersededSlotLink[];
  /** Extracted canonical fact slots for O(1) post-turn supersession matching. */
  factSlots?: TraceFactSlot[];
}

// ---------------------------------------------------------------------------
// Working memory slot (Baddeley's model)
// ---------------------------------------------------------------------------

export interface WorkingMemorySlot {
  slotId: string;
  /** Reference to the underlying MemoryTrace (or a transient key). */
  traceId: string;
  /** 0-1 activation level; determines if slot is "in focus". */
  activationLevel: number;
  /** When this trace entered working memory (Unix ms). */
  enteredAt: number;
  /** Maintenance rehearsal counter. */
  rehearsalCount: number;
  /** How much attention is allocated to this slot (0-1). */
  attentionWeight: number;
}

// ---------------------------------------------------------------------------
// Encoding weights (HEXACO → attention modulation)
// ---------------------------------------------------------------------------

export interface EncodingWeights {
  noveltyAttention: number;
  proceduralAttention: number;
  emotionalSensitivity: number;
  socialAttention: number;
  cooperativeAttention: number;
  ethicalAttention: number;
}

// ---------------------------------------------------------------------------
// Encoding result
// ---------------------------------------------------------------------------

export interface EncodingResult {
  initialStrength: number;
  stability: number;
  importance: number;
  isFlashbulb: boolean;
}

// ---------------------------------------------------------------------------
// Retrieval types
// ---------------------------------------------------------------------------

export interface CognitiveRetrievalOptions {
  topK?: number;
  types?: MemoryType[];
  scopes?: Array<{ scope: MemoryScope; scopeId: string }>;
  tags?: string[];
  entities?: string[];
  minConfidence?: number;
  /**
   * Restrict results to traces whose trust policy permits the listed
   * capabilities. Pass a single capability or an array (AND semantics: a
   * trace must permit every requested capability). Applies the same
   * staleness check as {@link canUseFor} when the policy declares
   * `requiresReverificationAfterMs`.
   */
  usableFor?: TrustCapability | TrustCapability[];
  timeRange?: { after?: number; before?: number };
  /**
   * If true, skip emotional congruence bias (useful for factual lookups). Unset, a recall whose manager sets
   * `recall.order: 'relevance'` reads it as true in its dense leg.
   */
  neutralMood?: boolean;
  /** Optional clamped [0.85, 1.35] relationship salience multiplier supplied by RelationshipEngine. */
  relationshipSalience?: number;
  /**
   * If true, the traces this call reads are not reconsolidated: their emotional context stays as stored and no drift
   * record is written, whatever the `reconsolidation` mechanism is set to. The access is still counted, and strength
   * and stability update as on any recall. A souled agent sets it for a person who objects to profiling and for a
   * minor.
   *
   * @default false
   */
  skipReconsolidation?: boolean;
  /**
   * Optional visibility ceiling for prospective alerts. Items registered with a
   * `tierRank` greater than this are withheld from the assembled "Reminders"
   * section. Used only for prospective gating in `assembleForPrompt`;
   * `retrieve` ignores it.
   */
  maxTierRank?: number;
  /**
   * Enable HyDE (Hypothetical Document Embedding) for memory retrieval.
   *
   * When `true` and a HyDE retriever is configured on the memory manager,
   * the system generates a hypothetical memory trace matching the query
   * before embedding. This produces embeddings that are closer to actual
   * stored memories, improving recall — especially for vague or abstract
   * recall prompts (e.g. "that thing we discussed about deployment").
   *
   * Adds one LLM call per retrieval. Use for important lookups where
   * recall quality matters more than latency.
   *
   * @default false
   */
  hyde?: boolean;
  /** Shared retrieval profile and confidence policy. */
  policy?: MemoryRetrievalPolicy;
  /**
   * Override the 6-signal retrieval weights for this call. Missing
   * keys fall back to {@link DEFAULT_SCORING_WEIGHTS}. Useful for
   * ablation studies (zero one weight at a time and measure
   * Δaccuracy) and for A/B testing alternate weight configurations
   * without mutating global defaults. The store's ranking and the
   * memory graph's re-score of the traces its activation reaches both
   * read them. Unset, a recall whose manager sets
   * `recall.order: 'relevance'` ranks its dense leg on similarity
   * alone; a call's own weights win over that order, which still sets `neutralMood: true` unless the call sets
   * `neutralMood` itself.
   */
  scoringWeights?: Partial<import('./decay/RetrievalPriorityScorer.js').ScoringWeights>;
  /**
   * Candidates the caller adds to the recall pool for this call (account facts, attachments): data, not a second
   * recall. Read under `retrieval: 'hybrid'`; under `'dense'` they are counted as `ineligible` and not read. `scope`
   * is required and must equal one of this call's `scopes`, both fields as passed; a candidate outside them, and every
   * candidate on a call with no scopes, is dropped before the pool and counted, never named. A candidate has no type,
   * confidence or trust policy, so a call that sets `types`, `minConfidence` or `usableFor` drops them all; so does a
   * blank id or text, an id given twice, a `createdAt` before `timeRange.after`, and every one past the first
   * `topK × overFetch`, the best-scored first. One whose id names a memory the pool or the store holds is that memory
   * and is not added. `score` is on the caller's own scale and is compared with fused scores as it is (those are at
   * most about 0.0164, `1 / 61`, at the starting constants); unset, it is the pool's lowest. A retrieval `policy` reads
   * the recalled memories alone, and a recall it suppresses returns the supplied candidates alone. `createdAt`
   * (milliseconds) sets the line's age; unset, the line reads as written now. Nothing supplied is stored, recorded as
   * accessed or focused in working memory.
   */
  supplied?: Array<{ id: string; text: string; scope: { scope: MemoryScope; scopeId: string }; score?: number; createdAt?: number }>;
  /**
   * When the question was asked, in Unix milliseconds; unset is `Date.now()`. A host that replays a past conversation
   * passes each turn's own time. The recall reads it as its clock: the store's scoring (strength and recency) and its
   * tip-of-the-tongue check, hybrid's legs and the time of a supplied candidate with no `createdAt`, the dense leg's
   * trust-policy check (`usableFor`), the access it records on its five best traces, and, in `assembleForPrompt()`,
   * the age of every line of the block (kept for a rendering again at a smaller budget). An access at a time before a
   * trace's last access leaves `lastAccessedAt` where it is, so a replay never moves a trace's clock back; its
   * strength at that time reads no decay. `updatedAt`, timings, working memory, prospective memory and the mechanisms
   * stay on the wall clock. A value that is not a finite number is refused with a `TypeError` naming `at`, and one
   * that is not a whole number of milliseconds, is at or before the epoch, or lies more than a day after the wall
   * clock with a `RangeError` naming it: a recall at a far-future time would set its traces' last access there, for
   * good. A memory filed at a time after this one reads as ahead of it in the block (`in 5d, 2023-05-30`).
   */
  at?: number;
  /**
   * Whose turn the block of `assembleForPrompt()` is for, which decides the lines that may say `They said: `
   * ({@link MemoryBlockPerson}); kept for a rendering again at a smaller budget. A GMI's memory bridge sets it on every
   * turn of a learning layer. `retrieve()` does not read it. Unset: a trace filed for a second user (`turnUserId`)
   * carries no label, and what the person said otherwise does.
   */
  person?: MemoryBlockPerson;
  /** Include traces stamped with `supersededBy` (for historical-prior queries / audits). @default false */
  includeSuperseded?: boolean;
  /**
   * Optional post-rerank adjacent exchange neighbor expansion (`prevTraceId` / `nextTraceId`).
   * Overrides manager-level `recall.neighborExpansion` for this call (`false` disables expansion).
   */
  neighborExpansion?: false | NeighborExpansionConfig;
  /**
   * Ordering applied to the final `topK` returned traces (`'relevance'` keeps score rank;
   * `'chronological'` sorts ascending by `(createdAt, chunkIndex)` and marks `isMostRecentInSet` on the latest trace).
   * @default 'relevance'
   */
  orderOutput?: RecallOutputOrdering;
  /** Forwarded to `MemoryPromptAssembler` for strict-prefix spill isolation. */
  isolateStaticPrefix?: boolean;
  /** Pinned deterministic ceiling for `persistentMemory` under `isolateStaticPrefix: true`. */
  staticPrefixMaxTokens?: number;
}

/**
 * Whose turn a memory block is rendered for. A line of what a person said (sourceType `user_statement`, first tag
 * `user`) starts `They said: ` only when the words are this turn's person's: a trace filed for a second user
 * (`MemoryTrace.turnUserId`) only when `turnUserId` names that user, and, where `sharedScope` is true, a trace with
 * no second user on no turn.
 */
export interface MemoryBlockPerson {
  /**
   * True when the turn reads a user scope that more than one person's turns file under: a learning layer's turn with
   * no learner, which files and reads under its session's form. An anonymous turn there, and the session's own user's
   * turn once its learner is off, file their words with no second user, so such words are labelled on no turn.
   */
  sharedScope: boolean;
  /** The turn's own user where the turn names one apart from the scope's learner: the learning layer's `turnUserId`. */
  turnUserId?: string;
}

export interface ScoredMemoryTrace extends MemoryTrace {
  /** Composite retrieval score (0-1). */
  retrievalScore: number;
  /** Optional normalized [0, 1] Reciprocal Rank Fusion score populated by hybrid retrieval paths. */
  rrfScore?: number;
  /** When inserted via neighbor expansion, ID of the ranked seed trace that pulled in this adjacent exchange. */
  expandedFrom?: string;
  /** Populated under `orderOutput: 'chronological'` on the latest-dated trace in the returned `topK` set. */
  isMostRecentInSet?: boolean;
  /** Individual score components for debugging. */
  scoreBreakdown: {
    strengthScore: number;
    similarityScore: number;
    recencyScore: number;
    emotionalCongruenceScore: number;
    graphActivationScore: number;
    importanceScore: number;
  };
}

export interface PartiallyRetrievedTrace {
  traceId: string;
  confidence: number;
  partialContent: string;
  suggestedCues: string[];
}

export interface CognitiveRetrievalResult {
  retrieved: ScoredMemoryTrace[];
  partiallyRetrieved: PartiallyRetrievedTrace[];
  diagnostics: {
    candidatesScanned: number;
    vectorSearchTimeMs: number;
    scoringTimeMs: number;
    totalTimeMs: number;
    policyProfile?: MemoryRetrievalProfile;
    suppressed?: 'weak_hits';
    confidence?: RetrievalConfidenceSummary;
    escalations?: string[];
    /**
     * Step-4: when a `HybridRetriever` runs with a `hydeRetriever`
     * attached, the first ~120 chars of the generated hypothesis
     * are surfaced here for post-hoc analysis of which queries
     * benefited from expansion.
     */
    hyde?: { hypothesis: string };
    /**
     * Step-5: post-retrieve FactSupersession pass diagnostics.
     * Populated only when a bench adapter or downstream consumer
     * ran `FactSupersession.resolve()` over the retrieved traces.
     */
    factSupersession?: {
      droppedIds: string[];
      parseOk: boolean;
      llmLatencyMs: number;
      notes?: string[];
    };
    /**
     * Step-6: when `HybridRetriever` runs with `splitAmbiguousThreshold`
     * set, the bottom fraction of traces by first-pass rerank score
     * are split at sentence boundaries and rescored. Replacements are
     * recorded here for post-hoc analysis.
     */
    splitOnAmbiguous?: {
      threshold: number;
      candidateCount: number;
      replacedIds: string[];
    };
    /**
     * Per-stage ranked trace IDs for the hybrid retrieval pipeline
     * (dense → sparse → merged → reranked → final). Populated by
     * `HybridRetriever` so downstream consumers can compute per-stage
     * retrieval-quality metrics (Recall@K, NDCG@K, MRR) and attribute
     * losses to the stage that caused them. Absent for non-hybrid
     * retrieval paths.
     */
    stageIds?: {
      dense: string[];
      sparse: string[];
      merged: string[];
      reranked: string[];
      final: string[];
    };
    /**
     * Stage E: optional Hindsight typed-network output as canonical-shaped
     * scored traces. When the manager is configured with `typedNetwork` and
     * the variant supports retrieval-side activation (`'full'`), the manager
     * delegates to a `TypedNetworkRetriever` which performs seed-finding
     * (proper-noun + quoted-string entity extraction, case-insensitive
     * intersection), spreading activation, and top-K ranking. Top-K results
     * are surfaced as `ScoredMemoryTrace[]` for drop-in compatibility with
     * the canonical retrieval pipeline (bank-prefixed content, namespaced
     * IDs `typed-network:<factId>`, sourceType `'typed_network'`).
     *
     * Absent when typed-network is not configured. Empty when the retriever
     * found no seed matches in the typed-network store.
     *
     * Phase 4.3 MVP: surfaced in diagnostics but NOT merged into the primary
     * `retrieved` ranking. Phase 4.4 fusion lands when consumers wire the
     * merged ranking. See `2026-04-26-hindsight-4network-observer-design.md`.
     */
    retrievedTypedTraces?: ScoredMemoryTrace[];
    /**
     * The rerank of this retrieval, when the manager's `recall.rerank` names
     * a provider: `local` or `llm` with its model, the candidates it was sent
     * and the time it took, or `provider: 'none'` with the reason when no
     * scores were applied. Absent with no `recall.rerank`, and under
     * `recall.capture: 'off'`.
     */
    reranker?: import('../retrieval/recall/capture.js').MemoryRecallReranker;
    /**
     * Set by `CognitiveMemoryManager`: each returned trace's dense rank from
     * before any rerank, the dense leg's time, and the reranker's own scores,
     * which the recall capture reports.
     */
    recall?: import('../retrieval/recall/capture.js').RetrievalRecallReport;
  };
}

// ---------------------------------------------------------------------------
// Prompt assembly types
// ---------------------------------------------------------------------------

/**
 * Each memory-block section's share of the budget, as a fraction. A share is
 * a floor for a section with content, not a ceiling: budget other sections
 * leave unused flows to it (see `assembleMemoryContext`).
 */
export interface MemoryBudgetAllocation {
  workingMemory: number;
  semanticRecall: number;
  recentEpisodic: number;
  prospectiveAlerts: number;
  graphAssociations: number;
  observationNotes: number;
  persistentMemory: number;
  /**
   * The share of the one Relevant Memories section `retrieval: 'hybrid'`
   * renders in place of Semantic Recall and Recent Episodic. Unset, it is
   * `semanticRecall + recentEpisodic`. Read only under `'hybrid'`; a hybrid
   * block's returned allocation sets it, with `semanticRecall` and
   * `recentEpisodic` at 0.
   */
  recall?: number;
}

/**
 * What became of one line of the memory block that shows a memory: a
 * retrieved trace's line, a graph association that carries the id of the
 * trace it leads to, or the involuntary memory. Such a line renders whole or
 * not at all.
 */
export interface AssembledLineOutcome {
  /** The id of the trace the line shows, or leads to. */
  id: string;
  /**
   * The section the line belongs to: the one that shows it, or, for a line
   * left out, the first section in the block's order that had a line for its
   * trace. `involuntary` is the involuntary memory's own section.
   */
  section: keyof MemoryBudgetAllocation | 'involuntary';
  /** Whether the block shows the line. */
  outcome: 'included' | 'left_out';
  /**
   * Set for a line left out, and only then: `budget` when its section was
   * offered no tokens at all (its share is 0, or the budget had none for it),
   * `section_full` when the whole line did not fit what the section was
   * offered.
   */
  reason?: 'budget' | 'section_full';
  /**
   * Tokens of the line with its newline, about 4 characters a token: as
   * rendered when included, as it would render whole when left out.
   */
  tokens: number;
}

export interface AssembledMemoryContext {
  /** Immutable usage instructions, the only memory text eligible for system authority. */
  staticMemoryPreambleText?: string;
  /** Writable markdown section. Always user data. */
  persistentMemoryPrefixText?: string;
  /** Preamble and persistent notes joined for legacy consumers. Never a system message. */
  staticPrefixText?: string;
  /** Combined charge for the preamble and persistent section. */
  staticPrefixTokens?: number;
  /** A smaller hop budget forced the persistent section below its pinned grant. */
  staticPrefixClamped?: boolean;
  /** Remaining sections, including all recall and observations. */
  volatileSuffixText?: string;
  /** Charge for all volatile sections. */
  volatileSuffixTokens?: number;
  /** Unix milliseconds used for every relative age in this turn. */
  assembledAt?: number;
  contextText: string;
  /** Estimated tokens of `contextText` (about 4 characters a token), headers included; never above the budget. */
  tokensUsed: number;
  /**
   * Normalized configuration before grants. Nonpositive or nonfinite shares
   * count as zero and totals above one scale down. With an isolated prefix,
   * persistent notes have a separate ceiling. The remaining shares are
   * relative weights within the volatile pool after that charge.
   */
  allocation: MemoryBudgetAllocation;
  /**
   * The ids of the retrieved traces rendered in Relevant Memories and Recent
   * Experiences, then the involuntary memory's when the block shows one. A
   * trace the block shows only through its graph association is not listed
   * here; `lineOutcomes` reports it as included under `graphAssociations`.
   */
  includedMemoryIds: string[];
  /**
   * What became of each line that shows a memory, one entry a trace, in the
   * block's order: the retrieved traces of Relevant Memories and Recent
   * Experiences, the graph associations that carry a trace id, then the
   * involuntary memory. A trace is reported under the section that shows it,
   * so one shown through its association is reported once, under
   * `graphAssociations`, and an association left out because the block
   * already holds its trace adds no entry. `assembleMemoryContext` always
   * sets it; a memory manager that builds its context another way may leave
   * it out.
   */
  lineOutcomes?: AssembledLineOutcome[];
  /**
   * The recall capture of this assembly: every candidate with its ranks,
   * scores and outcome, the legs, the reranker, the budget and the timings,
   * with no memory text and no query text. `CognitiveMemoryManager` sets it
   * unless its `recall.capture` is `'off'`; a memory manager that builds its
   * context another way may leave it out.
   */
  capture?: import('../retrieval/recall/capture.js').MemoryRecallCapture;
  /** Candidate text and attribution for the block's renderings, available with `recall.capture: 'metadata+text'`. */
  shownTexts?: Array<{ id: string; text: string; speaker?: 'user' | 'assistant'; createdAt: number }>;
  /** The exact rendered entries and their sections, available with `recall.capture: 'metadata+text'`. @internal */
  renderedRecallSections?: Array<{ header: string; entries: Array<{ id?: string; text: string }> }>;
}

// ---------------------------------------------------------------------------
// Health / diagnostics
// ---------------------------------------------------------------------------

export interface MemoryHealthReport {
  totalTraces: number;
  activeTraces: number;
  avgStrength: number;
  weakestTraceStrength: number;
  workingMemoryUtilization: number;
  lastConsolidationAt?: number;
  tracesPerType: Record<MemoryType, number>;
  tracesPerScope: Record<MemoryScope, number>;
}

// ---------------------------------------------------------------------------
// API surface types (for downstream visualization, stats, and export)
// ---------------------------------------------------------------------------

/**
 * Serializable snapshot of the full memory graph for visualization.
 * Contains nodes (traces), edges (associations), clusters, and aggregate stats.
 * Used by wilds-ai companion sidebar, memory graph view, and devtools.
 */
export interface MemoryGraphSnapshot {
  nodes: Array<{
    id: string;
    type: MemoryType;
    content: string;
    strength: number;
    isFlashbulb: boolean;
    createdAt: number;
    lastAccessedAt: number;
    retrievalCount: number;
  }>;
  edges: Array<{
    sourceId: string;
    targetId: string;
    type: string;
    weight: number;
  }>;
  clusters: Array<{ clusterId: string; memberIds: string[]; density: number }>;
  stats: {
    nodeCount: number;
    edgeCount: number;
    clusterCount: number;
  };
}

/**
 * Observation pipeline health stats for devtools/monitoring.
 * Exposes the state of the 3-tier pipeline: notes → compressed → reflected.
 */
export interface ObservationPipelineStats {
  /** Number of raw observation notes pending compression. */
  pendingNotes: number;
  /** Number of compressed observations pending reflection. */
  pendingCompressed: number;
  /** Total observation notes produced since initialization. */
  totalNotesProduced: number;
  /** Total reflection cycles completed. */
  totalReflectionsProduced: number;
  /** Timestamp of last reflection cycle, or null if none. */
  lastReflectionAt: number | null;
  /** Average compression ratio (input tokens / output tokens). */
  avgCompressionRatio: number;
}

/**
 * Full exportable memory state for character portability across worlds.
 * Used for companion export/import in wilds-ai.
 */
export interface CognitiveMemorySnapshot {
  /** Snapshot format version. */
  version: string;
  /** Agent/entity ID that owns this memory. */
  agentId: string;
  /** Plain scope ids, except where a namespace or session has no plain spelling. */
  traces: Array<MemoryTrace & { scopeIdForm?: 'encoded' }>;
  /** Graph edges between traces. */
  graphEdges: Array<{ sourceId: string; targetId: string; type: string; weight: number; createdAt: number }>;
  /** Active prospective memory items. */
  prospectiveItems: Array<{
    id: string;
    scope?: MemoryScope;
    scopeId?: string;
    /** Set only when the owner has no plain spelling. */
    scopeIdForm?: 'encoded';
    sourceTraceId?: string;
    heard?: boolean;
    content: string;
    triggerType: string;
    triggerAt?: number;
    triggerEvent?: string;
    cueText?: string;
    similarityThreshold?: number;
    recurring?: boolean;
    importance: number;
    triggered: boolean;
    createdAt: number;
    tierRank?: number;
  }>;
  /** Snapshot metadata for import validation. */
  metadata: {
    exportedAt: number;
    traceCount: number;
    typeDistribution: Record<MemoryType, number>;
  };
}

/** Strength distribution stats per memory type. */
export interface MemoryTypeStats {
  /** Total traces of this type. */
  count: number;
  /** Average encoding strength across traces. */
  avgStrength: number;
  /** Number of traces below 0.3 strength (fading). */
  decaying: number;
  /** Number of flashbulb-strength traces (above 0.8). */
  flashbulb: number;
}

export type {
  EmbeddingConfig,
  ExtendedConsolidationConfig,
  IngestionConfig,
  MemoryConfig,
  RememberOptions,
  RecallOptions,
  IngestOptions,
  IngestResult,
  ExportOptions,
  ExportResult,
  RefusedExportTrace,
  ImportOptions,
  ImportResult,
  ConsolidationResult,
  MemoryHealth,
  LoadOptions,
  LoadedDocument,
  DocumentMetadata,
  DocumentChunk,
  ExtractedImage,
  ExtractedTable,
} from '../io/facade/types.js';

export type {
  CompactionEntry,
  CompactionInput,
  CompactionResult,
  ContextMessage,
  ICompactionStrategy,
  InfiniteContextConfig,
  SummaryChainNode,
} from '../pipeline/context/types.js';
