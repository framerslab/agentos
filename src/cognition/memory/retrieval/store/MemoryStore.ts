/**
 * @fileoverview Unified memory store wrapping IVectorStore + IKnowledgeGraph.
 *
 * Handles:
 * - Embedding and storing memory traces in vector store
 * - Recording as episodic memories in knowledge graph
 * - Querying with decay-aware scoring
 * - Access tracking for spaced repetition
 *
 * @module agentos/memory/store/MemoryStore
 */

import type { StorageAdapter } from '@framers/sql-storage-adapter';
import { activeTransactionOf, runWithSavepoint } from './adapterTransactionLock.js';
import { heldBarrier, onBarrierEnd, runInBarrierSavepoint } from './barrierSpan.js';
import { brainTableNames, type BrainTableNames } from './brain-tables.js';
import type {
  IVectorStore,
  VectorDocument,
  QueryOptions,
  MetadataFilter,
  MetadataScanResult,
  RetrievedVectorDocument,
} from '../../../../core/vector-store/IVectorStore.js';
import type { IEmbeddingManager } from '../../../../core/embeddings/IEmbeddingManager.js';
import { safeWord } from '../../../../core/logging/events.js';
import { isValidPredicate } from '../fact-graph/canonicalization.js';
import type { IKnowledgeGraph } from '../graph/knowledge/IKnowledgeGraph.js';
import type { LiveCoOccursNeighborsOptions, ScopedLiveNeighborsResult } from './SqlKnowledgeGraph.js';
import { EntityGraphBatchInTransactionError } from '../graph/knowledge/EntityGraphBatchInTransactionError.js';
import type {
  MemoryTrace,
  MemoryType,
  MemoryScope,
  CognitiveRetrievalOptions,
  ScoredMemoryTrace,
  PartiallyRetrievedTrace,
  TraceSupersessionRecord,
  TraceSupersededSlotLink,
  TraceFactSlot,
} from '../../core/types.js';
import { isQuarantinedFromSemanticPromotion, PREMISE_QUARANTINE_TAG } from '../../core/types.js';
import type { PADState, DecayConfig } from '../../core/config.js';
import { DEFAULT_DECAY_CONFIG } from '../../core/config.js';
import {
  computeCurrentStrength,
  updateOnRetrieval,
  type RetrievalUpdateResult,
} from '../../core/decay/DecayModel.js';
import {
  scoreAndRankTraces,
  detectPartiallyRetrieved,
  DEFAULT_SCORING_WEIGHTS,
  type CandidateTrace,
  type ScoringContext,
  type ScoringWeights,
} from '../../core/decay/RetrievalPriorityScorer.js';
import {
  extractEntities,
  slugifyEntityId,
} from '../graph/extraction/index.js';
import { spreadActivation, SPREADING_ACTIVATION_DEFAULTS } from '../graph/SpreadingActivation.js';
import type { SpreadingActivationConfig } from '../graph/IMemoryGraph.js';
import {
  collectSlotOwnershipFromMetadata,
  deleteTraceRows,
  parseTraceMetadata,
  readPersistedDecayFields,
  scrubSupersessionFromMetadataObject,
  traceNamesUser,
  withPersistedDecayState,
  type DeleteTraceRowsScrubReport,
  type PersistedDecayState,
} from './tracePersistence.js';
import { fillScopeIds } from './migrations/v2-to-v3.js';
import { encodePlainScopeId, onBrainRefiled, refileBrainScopeIds, type RefiledTrace } from './scopeIdForm.js';
import { copyKey } from '../graph/knowledge/memoryCopies.js';
import { memoryLog } from '../../log.js';
import { parseConversationScopeKey } from './conversationScopeKey.js';
import { MIND_FILER, filedByMindCondition } from './mindFiled.js';

// ---------------------------------------------------------------------------
// Embedding guard (CR4)
// ---------------------------------------------------------------------------

/**
 * A usable embedding is a non-empty numeric vector.
 *
 * The embedding manager returns `[]` for any text it fails to embed (a
 * per-text fallback rather than a thrown error). Persisting or querying with
 * such a zero-length vector silently corrupts recall: the vector-store
 * collection dimension collapses to 0, and cosine similarity against an empty
 * vector degenerates to meaningless scores. MemoryStore therefore refuses an
 * unusable embedding everywhere it touches the vector store instead of writing
 * or searching with garbage.
 */
export function isUsableEmbedding(embedding: number[] | undefined): embedding is number[] {
  return Array.isArray(embedding) && embedding.length > 0;
}

/** Whether a value can be the size of a vector: a positive integer. */
function isVectorSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface MemoryStoreConfig {
  vectorStore: IVectorStore;
  embeddingManager: IEmbeddingManager;
  knowledgeGraph: IKnowledgeGraph;
  /** Collection name prefix. @default 'cogmem' */
  collectionPrefix: string;
  /**
   * The size of the vectors in this store's collections. Unset, a collection is created with the size of the first
   * embedding filed into it, and a read that matches no text (`getByScope()` with no trace of the scope cached)
   * queries with the embedding model's size: the embedding manager's `getEmbeddingDimension()`, else the length of
   * one probe embedding.
   */
  embeddingDimension?: number;
  decayConfig?: DecayConfig;
  /** Optional cognitive mechanisms engine for retrieval-time hooks. */
  mechanismsEngine?: import('../../mechanisms/CognitiveMechanismsEngine.js').CognitiveMechanismsEngine;
  /** Optional mood provider for reconsolidation drift during recordAccess. */
  moodProvider?: () => PADState;
  /**
   * Step 13: enable graph activation. When true, `store` upserts entity
   * nodes and `co_occurs` edges at ingest (from `trace.entities`), and
   * `query` seeds Anderson spreading activation from query-extracted
   * entities to compute the per-candidate `graphActivation` score
   * (weight 0.10 in `RetrievalPriorityScorer`). Default: false, which
   * preserves the legacy `graphActivation: 0` behavior for all
   * candidates.
   */
  enableGraphActivation?: boolean;
  /**
   * Bounds on the spreading-activation walk that graph activation runs on each query, so a query's cost does not
   * grow with the stored graph. `maxNodes` caps the entity nodes one walk expands (default 64),
   * `maxNeighborsPerNode` caps the distinct neighbours one node spreads to (default 16), and `maxNodeDegree` stops
   * the walk spreading from a hub entity with more distinct neighbours than that (default 256). A graph inside all
   * three bounds is walked exactly as without them. `Infinity` turns a bound off.
   *
   * With `SqlKnowledgeGraph` on the same `Brain`, each expanded node runs one SQL query across all recalled scopes
   * (`queryLiveCoOccursNeighbors`), joining `knowledge_edges` with live `memory_traces` rows so deleted traces,
   * out-of-scope legacy edges, and recurring trace pairs are filtered, deduplicated, and aggregated in SQL before
   * hub degree checks and per-node capping. Other knowledge graphs fall back to `getRelations` with lean
   * edge-trace validation (`id, scope, scope_id, metadata, deleted`).
   */
  graphActivationWalk?: Pick<SpreadingActivationConfig, 'maxNodes' | 'maxNeighborsPerNode' | 'maxNodeDegree'>;
  /**
   * Keeps a trace's stability, access count, reinforcement interval and next
   * reinforcement time across a restart. With a Brain attached, `store()` and
   * every access write them into the row's metadata JSON under `decay` (the
   * object the `Memory` facade, its consolidation and the memory tools read
   * and write; the row's other keys are kept), and a load reads them back.
   * An access that finds the row's `decay` changed since the store took the
   * trace or last wrote it (the facade's recall or feedback, another store on
   * the same Brain) counts on top of the row's state.
   * The vector metadata carries the interval and the next reinforcement time
   * as well, so a store with no Brain restores them with a trace; a document
   * that holds no interval restores with one hour. Default `true`.
   * `false` writes and loads as before, for one release of before-and-after
   * measurement: an access writes the row's `last_accessed`,
   * `retrieval_count` and `strength` alone, and a load gives the access count
   * 0, the interval one hour and the stability as stored; with no Brain, a
   * trace restored from the vector store has no next reinforcement time and
   * the interval 0 through `getByScope()` or one hour through `query()`.
   */
  persistAccessState?: boolean;
  /**
   * The Brain rows this store loads, reads and files. `'all'`: every row. `'mind'`: only the rows a souled agent's
   * mind filed, whose metadata holds `filedBy: 'mind'` ({@link MemoryTrace.filing}): no load ({@link hydrateScope},
   * the whole-brain hydration, {@link loadTracesForRecall}) and no recall leg's read of the Brain takes another row,
   * and {@link store} refuses a trace that is not a `conversation` trace with a filing, filed under the conversation
   * key of the filing's subject ({@link mindFilingRefusal}); no read of its vector index takes another writer's
   * document. Such a store also leaves out
   * of its index a stored vector whose size is not its embedding model's (`embeddingDimension`, else the size the
   * embedding manager reports), with one `memory.vectors_unfit` line a load: the row stays in the Brain and is read by
   * its words, and its text is never embedded again.
   *
   * @default 'all'
   * @internal
   */
  rows?: 'all' | 'mind';
  /**
   * When the store loads its Brain's rows into its cache and index. `'brain'`: the brain's newest 1,000 rows at the
   * first read, and a scope's when a caller loads it ({@link hydrateScope}). `'scopes'`: a scope's alone, when a caller
   * loads it, and the rows a recall leg reads by their words or their age.
   *
   * @default 'brain'
   * @internal
   */
  hydration?: 'brain' | 'scopes';
}

/** Options for {@link MemoryStore.applySupersession}. */
export interface ApplySupersessionOptions {
  /**
   * - `'whole-trace'` (default): marks `loser.supersededBy = winnerId` and `loser.supersededAt = record.supersededAt`.
   * - `'slot-only'`: keeps `loser.supersededBy` unset so surviving live facts on `loser` remain recallable,
   *   appending `record.factKey` to `loser.supersededSlots`.
   */
  mode?: 'whole-trace' | 'slot-only';
  /** Maximum provenance entries retained on `winner.supersedes` (oldest dropped first). @default 5 */
  maxProvenanceHistory?: number;
  /** Extracted canonical fact slots for `winner` to persist alongside `supersedes`, when it has none saved. */
  winnerFactSlots?: TraceFactSlot[];
  /** Extracted canonical fact slots for `loser` to persist alongside `supersededBy` / `supersededSlots`, when it has none saved. */
  loserFactSlots?: TraceFactSlot[];
  /**
   * Permit `winner.createdAt < loser.createdAt` (used only by explicit confidence-based
   * contradiction resolution when personality honesty <= 0.6). @default false
   */
  allowOlderWinner?: boolean;
  /** Optional expected content guard for `winner` so stale background adjudications reject rewritten traces. */
  expectedWinnerContent?: string;
  /** Optional expected content guard for `loser` so stale background adjudications reject rewritten traces. */
  expectedLoserContent?: string;
  /** Optional reciprocal contradiction/verification audit committed atomically with supersession. */
  provenanceAudit?: {
    contradictedByEachOther?: boolean;
    verifiedAt?: number;
  };
}

/** Result returned by {@link MemoryStore.applySupersession}. */
export interface ApplySupersessionResult {
  applied: boolean;
  reason?:
    | 'same_trace'
    | 'deleted_or_missing'
    | 'scope_mismatch'
    | 'user_mismatch'
    | 'subject_mismatch'
    | 'chronology_violation'
    | 'missing_fact_key'
    | 'winner_superseded'
    | 'content_changed';
}

/** Options for {@link MemoryStore.storeBatch}. */
export interface StoreBatchOptions {
  /** Maximum texts sent per `embeddingManager.generateEmbeddings` request. @default 64 */
  batchSize?: number;
  /**
   * Skip recording episodic memory copies in `knowledgeGraph` (`knowledge_nodes`).
   * Avoids redundant Float32 embedding BLOB duplication during bulk history ingestion
   * when `enableGraphActivation` is false.
   * @default false
   */
  skipGraphCopy?: boolean;
}

/** Maximum rows per multi-row `INSERT ... ON CONFLICT` statement (`40 * 14 = 560 < 999` SQLite bind limit). */
const STORE_BATCH_SQL_ROW_CHUNK = 40;

/** The reinforcement interval a trace loads with when none was persisted: one hour. */
const DEFAULT_REINFORCEMENT_INTERVAL_MS = 3_600_000;

/** How many documents of a scope's collection a store with no Brain reads at once while it deletes the scope. */
const SCOPE_DELETE_PAGE_SIZE = 500;

/** How many documents of moved traces one delete takes from the collection a Brain's re-file moved them out of. */
const MOVED_DOCUMENT_DELETE_PAGE_SIZE = 500;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function collectionName(prefix: string, scope: MemoryScope, scopeId: string): string {
  return `${prefix}_${scope}_${scopeId}`;
}

function scopeKey(scope: MemoryScope, scopeId: string): string {
  return `${scope}:${scopeId}`;
}

/**
 * Whether a trace this store holds is filed under another scope than the collection one of its documents sits in:
 * a document `refileScope` could not delete from the collection the trace moved out of. Such a document is not read
 * as the trace's.
 */
function filedElsewhere(trace: MemoryTrace, scope: MemoryScope, scopeId: string): boolean {
  return typeof trace.scope === 'string' && typeof trace.scopeId === 'string' && (trace.scope !== scope || trace.scopeId !== scopeId);
}

/**
 * The scope id a trace's Brain row is filed under: its `scope_id`, or, for a row that holds `''` there (a release
 * older than the column wrote it), its metadata's `scopeId`; `''` for a row that names none.
 */
function rowScopeId(row: Pick<MemoryTraceRow, 'scope_id' | 'metadata'>): string {
  if (row.scope_id) return row.scope_id;
  const { scopeId } = parseTraceMetadata(row.metadata);
  return typeof scopeId === 'string' ? scopeId : '';
}

/**
 * Whether a trace's Brain row is filed under another scope than the one a read reaches the trace under: a row a move
 * filed under another scope id (a Brain's re-file or `refileScope`, in this process or another) while this store holds
 * the trace, or its vector document sits, under the old one, or a trace stored again under another scope. The read
 * does not return the trace there. A row that names no scope id is read as filed where the read reaches it.
 */
function rowFiledElsewhere(
  row: Pick<MemoryTraceRow, 'scope' | 'scope_id' | 'metadata'>,
  scope: MemoryScope,
  scopeId: string,
): boolean {
  if (row.scope !== scope) return true;
  const filed = rowScopeId(row);
  return filed !== '' && filed !== scopeId;
}

/**
 * A trace's metadata in the vector store.
 *
 * @param trace - The trace.
 * @param accessState - Whether the store persists access state (`persistAccessState`). With it,
 *   the metadata also carries the reinforcement interval and the next reinforcement time, so a
 *   store with no Brain restores the trace's schedule with the trace.
 */
function traceToMetadata(trace: MemoryTrace, accessState: boolean): Record<string, any> {
  return {
    ...(accessState ? reinforcementSchedule(trace) : {}),
    type: trace.type,
    scope: trace.scope,
    scopeId: trace.scopeId,
    encodingStrength: trace.encodingStrength,
    stability: trace.stability,
    retrievalCount: trace.retrievalCount,
    lastAccessedAt: trace.lastAccessedAt,
    accessCount: trace.accessCount,
    emotionalValence: trace.emotionalContext.valence,
    emotionalArousal: trace.emotionalContext.arousal,
    emotionalIntensity: trace.emotionalContext.intensity,
    confidence: trace.provenance.confidence,
    sourceType: trace.provenance.sourceType,
    importance: trace.provenance.confidence, // use confidence as proxy
    // Provenance audit fields. Persisted into the vector store metadata so
    // verification events and contradiction records survive process restarts;
    // without these, every reload of a trace would reset the audit trail.
    verificationCount: trace.provenance.verificationCount ?? 0,
    lastVerifiedAt: trace.provenance.lastVerifiedAt,
    contradictedBy: trace.provenance.contradictedBy,
    // Trust policy. Persisted as a JSON-serialised string because the
    // vector-store metadata layer cannot represent nested objects with
    // mixed types portably across backends (Pinecone, Qdrant, Postgres).
    // Read back via metadataToTracePartial.
    ...(trace.structuredData?.premiseGuard
      ? { premiseGuardJson: JSON.stringify(trace.structuredData.premiseGuard) }
      : {}),
    ...(trace.structuredData?.exchange
      ? { exchangeJson: JSON.stringify(trace.structuredData.exchange) }
      : {}),
    ...(Array.isArray(trace.structuredData?.temporalAnnotations) &&
    trace.structuredData.temporalAnnotations.length > 0
      ? { temporalAnnotationsJson: JSON.stringify(trace.structuredData.temporalAnnotations) }
      : {}),
    policyJson: trace.policy ? JSON.stringify(trace.policy) : undefined,
    createdAt: trace.createdAt,
    isActive: trace.isActive ? 1 : 0,
    tags: trace.tags.join(','),
    entities: trace.entities.join(','),
    // With no Brain the index is the trace's only record, so `deleteScope` with `turnUserId` reads the user here.
    ...(trace.turnUserId ? { turnUserId: trace.turnUserId } : {}),
    // A mind-filed trace's filing, as a JSON string for the reason the policy is one; read back with the trace.
    ...(isMindFiling(trace.filing) ? { filingJson: JSON.stringify(filingMetadataOf(trace)) } : {}),
    // B1 supersession state & canonical fact slots.
    ...(trace.supersededBy ? { supersededBy: trace.supersededBy } : {}),
    ...(typeof trace.supersededAt === 'number' ? { supersededAt: trace.supersededAt } : {}),
    ...(trace.supersededSlots && trace.supersededSlots.length > 0
      ? { supersededSlotsJson: JSON.stringify(trace.supersededSlots) }
      : {}),
    ...(trace.supersedes && trace.supersedes.length > 0
      ? { supersedesJson: JSON.stringify(trace.supersedes) }
      : {}),
    ...(trace.supersededSlotLinks && trace.supersededSlotLinks.length > 0
      ? { supersededSlotLinksJson: JSON.stringify(trace.supersededSlotLinks) }
      : {}),
    ...(trace.factSlots && trace.factSlots.length > 0
      ? { factSlotsJson: JSON.stringify(trace.factSlots) }
      : {}),
  };
}

/** Whether a row's metadata holds a trust policy ({@link MemoryTrace.policy}) of the shape `store()` writes. */
function isTrustPolicy(value: unknown): value is NonNullable<MemoryTrace['policy']> {
  if (!isJsonObject(value)) return false;
  return (
    typeof value.usableForAuthorization === 'boolean' &&
    typeof value.usableForPersonalization === 'boolean' &&
    typeof value.usableForFactClaim === 'boolean'
  );
}

/** Whether two trust policies allow the same uses. */
function sameTrustPolicy(a: MemoryTrace['policy'], b: MemoryTrace['policy']): boolean {
  if (!a || !b) return a === b;
  return (
    a.usableForAuthorization === b.usableForAuthorization &&
    a.usableForPersonalization === b.usableForPersonalization &&
    a.usableForFactClaim === b.usableForFactClaim &&
    a.requiresReverificationAfterMs === b.requiresReverificationAfterMs
  );
}

/** Whether a row's metadata holds a provenance ({@link MemoryTrace.provenance}) of the shape `store()` writes. */
function isStoredProvenance(value: unknown): value is MemoryTrace['provenance'] {
  if (!isJsonObject(value)) return false;
  return typeof value.sourceType === 'string' && typeof value.sourceTimestamp === 'number' && typeof value.confidence === 'number';
}

/**
 * Whether two provenances record the same statement: the fields a `store()` writes. A verification a process records
 * after it (`lastVerifiedAt`, `contradictedBy`) is not compared.
 */
function sameStatement(a: MemoryTrace['provenance'], b: MemoryTrace['provenance']): boolean {
  return (
    a.sourceType === b.sourceType &&
    a.sourceId === b.sourceId &&
    a.sourceTimestamp === b.sourceTimestamp &&
    a.confidence === b.confidence &&
    (a.verificationCount ?? 0) === (b.verificationCount ?? 0)
  );
}

/** The trust policy and provenance a Brain row's metadata holds, each where it has the shape `store()` writes. */
interface RowStatement {
  policy?: NonNullable<MemoryTrace['policy']>;
  provenance?: MemoryTrace['provenance'];
}

function rowStatementOf(row: Pick<MemoryTraceRow, 'metadata'>): RowStatement {
  const { policy, provenance } = parseTraceMetadata(row.metadata);
  return {
    policy: isTrustPolicy(policy) ? policy : undefined,
    provenance: isStoredProvenance(provenance) ? provenance : undefined,
  };
}

/**
 * Whether a row names another trust policy or another statement than `trace` holds, so the trace was stored again
 * after `trace` was. A row that differs only in `lastVerifiedAt` or `contradictedBy` does not: those are what a
 * process records after its own store, and `persistTraceMetadata` writes them to the vector store, not the row.
 */
function rowRestatesTrace(row: RowStatement, trace: MemoryTrace): boolean {
  return Boolean(
    (row.policy && !sameTrustPolicy(row.policy, trace.policy)) ||
      (row.provenance && !sameStatement(row.provenance, trace.provenance)),
  );
}

/** The columns of a row a recall leg selects by or returns: its words, its type and its creation time. */
interface RowFields {
  content: string;
  type: string;
  createdAt: number;
}

/** What a row held for a trace when a store last wrote or read it: its words, type, creation time, policy, statement, supersession digest, and structuredData digest, copied. */
interface SeenRow extends RowStatement, RowFields {
  supersessionDigest: string;
  structuredDataDigest: string;
}

function isSupersessionRecord(value: unknown): value is TraceSupersessionRecord {
  if (!isJsonObject(value)) return false;
  return (
    typeof value.traceId === 'string' &&
    value.traceId.length > 0 &&
    (value.currentTraceId === undefined || typeof value.currentTraceId === 'string') &&
    typeof value.previousValue === 'string' &&
    typeof value.previousTimestamp === 'number' &&
    Number.isFinite(value.previousTimestamp) &&
    typeof value.supersededAt === 'number' &&
    Number.isFinite(value.supersededAt) &&
    (value.factKey === undefined || typeof value.factKey === 'string') &&
    (value.currentValue === undefined || typeof value.currentValue === 'string')
  );
}

function isSupersededSlotLink(value: unknown): value is TraceSupersededSlotLink {
  if (!isJsonObject(value)) return false;
  return (
    typeof value.traceId === 'string' &&
    value.traceId.length > 0 &&
    typeof value.factKey === 'string' &&
    value.factKey.length > 0
  );
}

function isFactSlot(value: unknown): value is TraceFactSlot {
  if (!isJsonObject(value)) return false;
  return (
    typeof value.subject === 'string' &&
    value.subject.length > 0 &&
    typeof value.predicate === 'string' &&
    value.predicate.length > 0 &&
    typeof value.object === 'string' &&
    value.object.length > 0
  );
}

interface ParsedSupersessionFields {
  supersededBy?: string;
  supersededAt?: number;
  supersededSlots?: string[];
  supersedes?: TraceSupersessionRecord[];
  supersededSlotLinks?: TraceSupersededSlotLink[];
  factSlots?: TraceFactSlot[];
}

function parseSupersessionMetadata(meta: Record<string, unknown>): ParsedSupersessionFields {
  const supersededBy =
    typeof meta.supersededBy === 'string' && meta.supersededBy.length > 0
      ? meta.supersededBy
      : undefined;
  const supersededAt =
    typeof meta.supersededAt === 'number' && Number.isFinite(meta.supersededAt)
      ? meta.supersededAt
      : undefined;
  const rawSlots = Array.isArray(meta.supersededSlots)
    ? meta.supersededSlots.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : undefined;
  const supersededSlots = rawSlots && rawSlots.length > 0 ? rawSlots : undefined;
  const rawSupersedes = Array.isArray(meta.supersedes)
    ? meta.supersedes.filter(isSupersessionRecord).map((entry) => ({
        traceId: entry.traceId,
        ...(entry.currentTraceId !== undefined ? { currentTraceId: entry.currentTraceId } : {}),
        ...(entry.factKey !== undefined ? { factKey: entry.factKey } : {}),
        previousValue: entry.previousValue,
        ...(entry.currentValue !== undefined ? { currentValue: entry.currentValue } : {}),
        previousTimestamp: entry.previousTimestamp,
        supersededAt: entry.supersededAt,
      }))
    : undefined;
  const supersedes = rawSupersedes && rawSupersedes.length > 0 ? rawSupersedes : undefined;
  const rawSlotLinks = Array.isArray(meta.supersededSlotLinks)
    ? meta.supersededSlotLinks.filter(isSupersededSlotLink).map((link) => ({
        traceId: link.traceId,
        factKey: link.factKey,
      }))
    : undefined;
  const supersededSlotLinks = rawSlotLinks && rawSlotLinks.length > 0 ? rawSlotLinks : undefined;
  const rawFactSlots = Array.isArray(meta.factSlots)
    ? meta.factSlots.filter(isFactSlot).map((slot) => ({
        subject: slot.subject,
        predicate: slot.predicate,
        object: slot.object,
      }))
    : undefined;
  const factSlots = rawFactSlots && rawFactSlots.length > 0 ? rawFactSlots : undefined;
  return {
    ...(supersededBy !== undefined ? { supersededBy } : {}),
    ...(supersededAt !== undefined ? { supersededAt } : {}),
    ...(supersededSlots !== undefined ? { supersededSlots } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    ...(supersededSlotLinks !== undefined ? { supersededSlotLinks } : {}),
    ...(factSlots !== undefined ? { factSlots } : {}),
  };
}

function supersessionDigestFromFields(fields: ParsedSupersessionFields): string {
  const hasAny =
    Boolean(fields.supersededBy) ||
    fields.supersededAt !== undefined ||
    Boolean(fields.supersededSlots && fields.supersededSlots.length > 0) ||
    Boolean(fields.supersedes && fields.supersedes.length > 0) ||
    Boolean(fields.supersededSlotLinks && fields.supersededSlotLinks.length > 0) ||
    Boolean(fields.factSlots && fields.factSlots.length > 0);
  if (!hasAny) return '';
  return JSON.stringify([
    fields.supersededBy ?? null,
    fields.supersededAt ?? null,
    fields.supersededSlots && fields.supersededSlots.length > 0 ? fields.supersededSlots : null,
    fields.supersedes && fields.supersedes.length > 0 ? fields.supersedes : null,
    fields.supersededSlotLinks && fields.supersededSlotLinks.length > 0 ? fields.supersededSlotLinks : null,
    fields.factSlots && fields.factSlots.length > 0 ? fields.factSlots : null,
  ]);
}

function supersessionDigestOfTrace(
  trace: Pick<
    MemoryTrace,
    'supersededBy' | 'supersededAt' | 'supersededSlots' | 'supersedes' | 'supersededSlotLinks' | 'factSlots'
  >,
): string {
  return supersessionDigestFromFields({
    supersededBy: trace.supersededBy,
    supersededAt: trace.supersededAt,
    supersededSlots: trace.supersededSlots,
    supersedes: trace.supersedes,
    supersededSlotLinks: trace.supersededSlotLinks,
    factSlots: trace.factSlots,
  });
}

function supersessionDigestOfRow(row: Pick<MemoryTraceRow, 'metadata'>): string {
  return supersessionDigestFromFields(parseSupersessionMetadata(parseTraceMetadata(row.metadata)));
}

function structuredDataDigestFromObject(sd: unknown): string {
  if (!isJsonObject(sd)) return '';
  const premiseGuard = sd.premiseGuard;
  const exchange = sd.exchange;
  const temporalAnnotations = sd.temporalAnnotations;
  if (
    premiseGuard === undefined &&
    exchange === undefined &&
    temporalAnnotations === undefined
  ) {
    return '';
  }
  return JSON.stringify({
    ...(premiseGuard !== undefined ? { premiseGuard } : {}),
    ...(exchange !== undefined ? { exchange } : {}),
    ...(temporalAnnotations !== undefined ? { temporalAnnotations } : {}),
  });
}

function structuredDataDigestOfTrace(trace: Pick<MemoryTrace, 'structuredData'>): string {
  return structuredDataDigestFromObject(trace.structuredData);
}

function structuredDataDigestOfRow(row: Pick<MemoryTraceRow, 'metadata'>): string {
  return structuredDataDigestFromObject(parseTraceMetadata(row.metadata).structuredData);
}

function applySupersessionFieldsToTrace(target: MemoryTrace, fields: ParsedSupersessionFields): void {
  if (fields.supersededBy !== undefined) target.supersededBy = fields.supersededBy;
  else delete target.supersededBy;

  if (fields.supersededAt !== undefined) target.supersededAt = fields.supersededAt;
  else delete target.supersededAt;

  if (fields.supersededSlots && fields.supersededSlots.length > 0) {
    target.supersededSlots = [...fields.supersededSlots];
  } else {
    delete target.supersededSlots;
  }

  if (fields.supersedes && fields.supersedes.length > 0) {
    target.supersedes = fields.supersedes.map((entry) => ({ ...entry }));
  } else {
    delete target.supersedes;
  }

  if (fields.supersededSlotLinks && fields.supersededSlotLinks.length > 0) {
    target.supersededSlotLinks = fields.supersededSlotLinks.map((link) => ({ ...link }));
  } else {
    delete target.supersededSlotLinks;
  }

  if (fields.factSlots && fields.factSlots.length > 0) {
    target.factSlots = fields.factSlots.map((slot) => ({ ...slot }));
  } else {
    delete target.factSlots;
  }
}

function writeSupersessionFieldsToMetadata(
  meta: Record<string, unknown>,
  fields: ParsedSupersessionFields,
): void {
  if (fields.supersededBy !== undefined) meta.supersededBy = fields.supersededBy;
  else delete meta.supersededBy;

  if (fields.supersededAt !== undefined) meta.supersededAt = fields.supersededAt;
  else delete meta.supersededAt;

  if (fields.supersededSlots && fields.supersededSlots.length > 0) {
    meta.supersededSlots = [...fields.supersededSlots];
  } else {
    delete meta.supersededSlots;
  }

  if (fields.supersedes && fields.supersedes.length > 0) {
    meta.supersedes = fields.supersedes.map((entry) => ({ ...entry }));
  } else {
    delete meta.supersedes;
  }

  if (fields.supersededSlotLinks && fields.supersededSlotLinks.length > 0) {
    meta.supersededSlotLinks = fields.supersededSlotLinks.map((link) => ({ ...link }));
  } else {
    delete meta.supersededSlotLinks;
  }

  if (fields.factSlots && fields.factSlots.length > 0) {
    meta.factSlots = fields.factSlots.map((slot) => ({ ...slot }));
  } else {
    delete meta.factSlots;
  }
}

function rowFieldsOf(row: Pick<MemoryTraceRow, 'content' | 'type' | 'created_at'>): RowFields {
  return { content: row.content, type: row.type, createdAt: Number(row.created_at) };
}

/** Whether two rows hold the same words, type and creation time. */
function sameRowFields(a: RowFields, b: RowFields): boolean {
  return a.content === b.content && a.type === b.type && a.createdAt === b.createdAt;
}

function seenRowOf(
  fields: RowFields,
  statement: RowStatement,
  supersessionDigest = '',
  structuredDataDigest = '',
): SeenRow {
  return {
    content: fields.content,
    type: fields.type,
    createdAt: fields.createdAt,
    ...(statement.policy ? { policy: { ...statement.policy } } : {}),
    ...(statement.provenance ? { provenance: { ...statement.provenance } } : {}),
    supersessionDigest,
    structuredDataDigest,
  };
}

/** Whether two rows hold the same words, type, creation time, policy, statement, supersession state, and structuredData. */
function sameSeenRow(a: SeenRow, b: SeenRow): boolean {
  return (
    sameRowFields(a, b) &&
    (a.policy && b.policy ? sameTrustPolicy(a.policy, b.policy) : !a.policy && !b.policy) &&
    (a.provenance && b.provenance ? sameStatement(a.provenance, b.provenance) : !a.provenance && !b.provenance) &&
    a.supersessionDigest === b.supersessionDigest &&
    a.structuredDataDigest === b.structuredDataDigest
  );
}

/**
 * The order a hydration reads a Brain's traces in: newest first, and traces filed in the same millisecond by id in
 * character-code order, so every load of the same rows, on either engine, files them into the index in one order. On
 * PostgreSQL the id compares under the `C` collation: the database's default collates by language, which puts `a`
 * before `B`, where SQLite's binary comparison and a JavaScript sort put `B` first.
 */
function hydrationOrder(brain: import('./Brain.js').Brain): string {
  return brain.features.dialect.name === 'postgres'
    ? 'ORDER BY created_at DESC, id COLLATE "C" ASC'
    : 'ORDER BY created_at DESC, id ASC';
}

/** The live row of one trace, read again where a write may have run since the first read. */
const liveTraceRowSql = (table: string): string => `SELECT id, type, scope, content, embedding, strength, created_at,
        last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id
   FROM ${table}
  WHERE brain_id = ? AND id = ? AND deleted = 0`;

/** Parse a JSON string and return `undefined` on any failure. */
function safeParseJson<T>(raw: string): T | undefined {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/** Whether a parsed JSON value is an object whose keys a merge can keep. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a value is a filing of the shape {@link MemoryTrace.filing} names. */
function isMindFiling(value: unknown): value is NonNullable<MemoryTrace['filing']> {
  if (!isJsonObject(value)) return false;
  const { filedBy, speaker, subject } = value;
  return (
    filedBy === MIND_FILER &&
    (speaker === 'user' || speaker === 'assistant') &&
    isJsonObject(subject) &&
    (subject.kind === 'user' || subject.kind === 'session') &&
    typeof subject.id === 'string' &&
    subject.id !== ''
  );
}

/**
 * The filing a Brain row's metadata names in its top-level `filedBy`, `speaker` and `subject` keys; undefined for a
 * row that names none, or names one of another shape.
 */
function filingInMetadata(meta: Record<string, unknown>): MemoryTrace['filing'] {
  const candidate = { filedBy: meta.filedBy, speaker: meta.speaker, subject: meta.subject };
  if (!isMindFiling(candidate)) return undefined;
  return { filedBy: candidate.filedBy, speaker: candidate.speaker, subject: { kind: candidate.subject.kind, id: candidate.subject.id } };
}

/** The top-level metadata keys a Brain row of a trace with a filing holds; none for a trace without one. */
function filingMetadataOf(trace: MemoryTrace): Record<string, unknown> {
  const filing = trace.filing;
  if (!isMindFiling(filing)) return {};
  return { filedBy: filing.filedBy, speaker: filing.speaker, subject: { kind: filing.subject.kind, id: filing.subject.id } };
}

/** Whether a Brain row is one a souled agent's mind filed: its metadata holds `filedBy: 'mind'`. */
function isMindRow(row: Pick<MemoryTraceRow, 'metadata'>): boolean {
  return parseTraceMetadata(row.metadata).filedBy === MIND_FILER;
}

/**
 * Why a store of a souled agent's mind ({@link MemoryStoreConfig.rows} `'mind'`) refuses a trace, or undefined when it
 * files it. It files a trace under scope `'conversation'` with a filing ({@link MemoryTrace.filing}) whose scope id is
 * the conversation key of the filing's subject (`conversationScopeKey`), so nothing a person said is filed under a key
 * another person's turn reads, or under one that is no person's.
 *
 * @internal
 */
export function mindFilingRefusal(scope: unknown, scopeId: unknown, filing: unknown): string | undefined {
  if (scope !== 'conversation' || !isMindFiling(filing)) {
    return (
      "a souled agent's mind files a trace under scope 'conversation' with a filing " +
      "(filedBy 'mind', a speaker and a subject) alone"
    );
  }
  const subject = typeof scopeId === 'string' ? parseConversationScopeKey(scopeId)?.subject : undefined;
  if (
    !subject ||
    subject.kind === 'operator' ||
    subject.kind !== filing.subject.kind ||
    subject.id !== filing.subject.id
  ) {
    return "a souled agent's mind files a trace under the conversation key of its filing's subject alone";
  }
  return undefined;
}

/**
 * The reinforcement schedule of a trace or of a vector document's metadata: the interval and the
 * next reinforcement time, each only where it is a finite number.
 */
function reinforcementSchedule(
  source: { reinforcementInterval?: unknown; nextReinforcementAt?: unknown },
): Partial<Pick<MemoryTrace, 'reinforcementInterval' | 'nextReinforcementAt'>> {
  const { reinforcementInterval, nextReinforcementAt } = source;
  return {
    ...(typeof reinforcementInterval === 'number' && Number.isFinite(reinforcementInterval)
      ? { reinforcementInterval }
      : {}),
    ...(typeof nextReinforcementAt === 'number' && Number.isFinite(nextReinforcementAt)
      ? { nextReinforcementAt }
      : {}),
  };
}

/** A trace's decay state, as a Brain row's `metadata.decay` holds it. */
function decayStateOf(trace: MemoryTrace): PersistedDecayState {
  return {
    stability: trace.stability,
    accessCount: trace.accessCount,
    reinforcementInterval: trace.reinforcementInterval,
    ...(typeof trace.nextReinforcementAt === 'number'
      ? { nextReinforcementAt: trace.nextReinforcementAt }
      : {}),
  };
}

/**
 * The decay state of a Brain row, as a store loads a trace from the row: each field the row's `decay` lacks from the
 * store's defaults (the stability the row's metadata names, else 0.5; no access; a one-hour interval).
 *
 * @param meta - The row's metadata object.
 * @param accessState - Whether the store persists access state (`persistAccessState`). Without it, the row's `decay`
 *   is not read.
 */
function rowDecayState(meta: Record<string, any>, accessState: boolean): PersistedDecayState {
  const decay: Partial<PersistedDecayState> = accessState ? readPersistedDecayFields(meta) : {};
  return {
    stability: decay.stability ?? (typeof meta.stability === 'number' ? meta.stability : 0.5),
    accessCount: decay.accessCount ?? 0,
    reinforcementInterval: decay.reinforcementInterval ?? DEFAULT_REINFORCEMENT_INTERVAL_MS,
    ...(decay.nextReinforcementAt !== undefined ? { nextReinforcementAt: decay.nextReinforcementAt } : {}),
  };
}

/** Whether two decay states hold the same stability, access count, interval and next reinforcement time. */
function sameDecayState(a: PersistedDecayState, b: PersistedDecayState): boolean {
  return (
    a.stability === b.stability &&
    a.accessCount === b.accessCount &&
    a.reinforcementInterval === b.reinforcementInterval &&
    a.nextReinforcementAt === b.nextReinforcementAt
  );
}

/**
 * For each trace object a store holds, the decay state its Brain row held when the store took the trace (from the
 * row, from the trace's vector document, or from a caller through `store()`) or last wrote the row. An access that
 * finds another decay state in the row, which another writer gave it in between (the `Memory` facade's recall or
 * feedback, another store on the same Brain, a consolidation merge), counts on top of the row's state.
 */
const syncedDecayStates = new WeakMap<MemoryTrace, PersistedDecayState>();

/** A Brain row's access columns, which an access counted on top of the row's state reads. */
interface AccessColumns {
  strength: number | null;
  retrieval_count: number | null;
  last_accessed: number | null;
  created_at: number | null;
}

/** The number, where it is a finite one; else the fallback. */
function finiteOr(value: unknown, fallback: number): number {
  const number = typeof value === 'string' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : fallback;
}

/**
 * The trace after `accesses` accesses at the time of its last access, counted on top of the state its Brain row
 * holds: the row's decay state and its `strength`, `retrieval_count` and `last_accessed` columns.
 */
function accessedOnTopOf(
  trace: MemoryTrace,
  decay: PersistedDecayState,
  columns: AccessColumns,
  accesses: number,
): MemoryTrace {
  let state: MemoryTrace = {
    ...trace,
    stability: decay.stability,
    accessCount: decay.accessCount,
    reinforcementInterval: decay.reinforcementInterval,
    nextReinforcementAt: decay.nextReinforcementAt,
    encodingStrength: finiteOr(columns.strength, trace.encodingStrength),
    retrievalCount: finiteOr(columns.retrieval_count, 0),
    lastAccessedAt: finiteOr(columns.last_accessed, finiteOr(columns.created_at, trace.lastAccessedAt)),
  };
  for (let made = 0; made < accesses; made += 1) {
    state = { ...state, ...updateOnRetrieval(state, trace.lastAccessedAt) };
  }
  return state;
}

/**
 * The SET clause of an access's write to `memory_traces.last_accessed`, taking the time twice as parameters: the later
 * of the row's value and that time, so an access recorded at an earlier time (a replay) never moves the row's last
 * access back. A CASE, so SQLite and Postgres read it alike and a null column takes the time.
 */
const LATER_LAST_ACCESSED = 'last_accessed = CASE WHEN last_accessed IS NULL OR last_accessed < ? THEN ? ELSE last_accessed END';

/** Gives a cached trace the access state of `from`: its strength, stability, counts and reinforcement schedule. */
function takeAccessState(trace: MemoryTrace, from: MemoryTrace): void {
  trace.encodingStrength = from.encodingStrength;
  trace.stability = from.stability;
  trace.retrievalCount = from.retrievalCount;
  trace.lastAccessedAt = from.lastAccessedAt;
  trace.accessCount = from.accessCount;
  trace.reinforcementInterval = from.reinforcementInterval;
  trace.nextReinforcementAt = from.nextReinforcementAt;
}

/**
 * The part of a trace a vector document's metadata holds.
 *
 * @param metadata - The document's metadata.
 * @param accessState - Whether the store persists access state (`persistAccessState`). With it,
 *   the reinforcement interval and the next reinforcement time come back too, where the metadata
 *   holds them.
 */
function metadataToTracePartial(metadata: Record<string, any>, accessState: boolean): Partial<MemoryTrace> {
  const premiseGuard = typeof metadata.premiseGuardJson === 'string'
    ? safeParseJson<Record<string, unknown>>(metadata.premiseGuardJson)
    : undefined;
  const exchange = typeof metadata.exchangeJson === 'string'
    ? safeParseJson<Record<string, unknown>>(metadata.exchangeJson)
    : undefined;
  const temporalAnnotations = typeof metadata.temporalAnnotationsJson === 'string'
    ? safeParseJson<unknown[]>(metadata.temporalAnnotationsJson)
    : undefined;
  const structuredData =
    premiseGuard ||
    exchange ||
    (Array.isArray(temporalAnnotations) && temporalAnnotations.length > 0)
      ? {
          ...(premiseGuard ? { premiseGuard } : {}),
          ...(exchange ? { exchange } : {}),
          ...(Array.isArray(temporalAnnotations) && temporalAnnotations.length > 0
            ? { temporalAnnotations }
            : {}),
        }
      : undefined;
  return {
    ...(structuredData ? { structuredData } : {}),
    ...(accessState ? reinforcementSchedule(metadata) : {}),
    type: metadata.type as MemoryType,
    scope: metadata.scope as MemoryScope,
    scopeId: metadata.scopeId as string,
    encodingStrength: metadata.encodingStrength as number,
    stability: metadata.stability as number,
    retrievalCount: metadata.retrievalCount as number,
    lastAccessedAt: metadata.lastAccessedAt as number,
    accessCount: metadata.accessCount as number,
    emotionalContext: {
      valence: metadata.emotionalValence as number,
      arousal: metadata.emotionalArousal as number,
      dominance: 0,
      intensity: metadata.emotionalIntensity as number,
      gmiMood: '',
    },
    provenance: {
      sourceType: metadata.sourceType as any,
      confidence: metadata.confidence as number,
      verificationCount:
        typeof metadata.verificationCount === 'number' ? metadata.verificationCount : 0,
      lastVerifiedAt:
        typeof metadata.lastVerifiedAt === 'number' ? metadata.lastVerifiedAt : undefined,
      contradictedBy: Array.isArray(metadata.contradictedBy)
        ? (metadata.contradictedBy as string[])
        : undefined,
      sourceTimestamp: metadata.createdAt as number,
    },
    policy: typeof metadata.policyJson === 'string'
      ? safeParseJson<import('../../core/types.js').MemoryTrustPolicy>(metadata.policyJson)
      : undefined,
    createdAt: metadata.createdAt as number,
    isActive: metadata.isActive === 1,
    tags: typeof metadata.tags === 'string' ? metadata.tags.split(',').filter(Boolean) : [],
    entities:
      typeof metadata.entities === 'string' ? metadata.entities.split(',').filter(Boolean) : [],
    ...(typeof metadata.turnUserId === 'string' && metadata.turnUserId ? { turnUserId: metadata.turnUserId } : {}),
    ...filingOfDocument(metadata.filingJson),
    ...parseSupersessionMetadata({
      supersededBy: metadata.supersededBy,
      supersededAt: metadata.supersededAt,
      supersededSlots:
        typeof metadata.supersededSlotsJson === 'string'
          ? safeParseJson<unknown[]>(metadata.supersededSlotsJson)
          : undefined,
      supersedes:
        typeof metadata.supersedesJson === 'string'
          ? safeParseJson<unknown[]>(metadata.supersedesJson)
          : undefined,
      supersededSlotLinks:
        typeof metadata.supersededSlotLinksJson === 'string'
          ? safeParseJson<unknown[]>(metadata.supersededSlotLinksJson)
          : undefined,
      factSlots:
        typeof metadata.factSlotsJson === 'string'
          ? safeParseJson<unknown[]>(metadata.factSlotsJson)
          : undefined,
    }),
  };
}

/** The filing a vector document's `filingJson` holds, as a part of a trace; none when it holds none. */
function filingOfDocument(filingJson: unknown): Pick<MemoryTrace, 'filing'> {
  if (typeof filingJson !== 'string') return {};
  const parsed = safeParseJson<unknown>(filingJson);
  const filing = isJsonObject(parsed) ? filingInMetadata(parsed) : undefined;
  return filing ? { filing } : {};
}

/** A row of the Brain's durable `memory_traces` table. */
interface MemoryTraceRow {
  id: string;
  type: string;
  scope: string;
  content: string;
  /** BLOB (little-endian Float32 bytes), or null for legacy rows. */
  embedding: unknown;
  strength: number;
  created_at: number;
  last_accessed: number;
  retrieval_count: number;
  tags: string | null;
  emotions: string | null;
  metadata: string | null;
  /** Present only when a query selects it (softDelete's cleanup lookup). */
  deleted?: number;
  /** Present only when a query selects it (the check of traces against their Brain rows). */
  scope_id?: string | null;
}

/** What a check of traces against their Brain rows found (`reconcileDurableTraceStates`). */
interface DurableTraceStates {
  /** Whether the rows could be read: a read that fails recalls none of the traces. */
  ok: boolean;
  /** Each checked trace's row by trace id, as the check first read it: none for a trace with no row, or with no Brain. */
  rows: Map<string, MemoryTraceRow>;
  /**
   * Whether `rows.get(traceId)` was read with no concurrent or subsequent in-process mutation on `traceId`,
   * so reconciling a warm cached trace against `rows.get(traceId)` cannot roll back a newer committed write.
   */
  isRowFresh?: (traceId: string, trace?: MemoryTrace) => boolean;
}

/**
 * Serialise an embedding to the Brain's documented BLOB format (raw
 * little-endian Float32 bytes). Symmetric with {@link blobToEmbedding}.
 */
function embeddingToBlob(embedding: number[]): Buffer {
  const f32 = Float32Array.from(embedding);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

/**
 * Decode a Brain `embedding` BLOB back into a number[]. Returns null for an
 * absent/empty/malformed blob (e.g. a legacy row persisted before durable
 * embeddings, which stored null). Accepts the Buffer/Uint8Array shape every
 * SQL backend returns for a BLOB/bytea column.
 */
function blobToEmbedding(blob: unknown): number[] | null {
  if (blob == null) return null;
  let bytes: Uint8Array | null = null;
  if (blob instanceof Uint8Array) bytes = blob; // Buffer extends Uint8Array
  else if (blob instanceof ArrayBuffer) bytes = new Uint8Array(blob);
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) return null;
  return Array.from(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));
}

/**
 * A trace deleted for good, as a store keeps it once its row is gone: where it was filed, so a later delete can evict
 * a document that stayed in the index, and none of what it said (its content, entities, tags, structured data and
 * linked traces). It stays inactive.
 */
function withoutWords(trace: MemoryTrace): MemoryTrace {
  return {
    ...trace,
    content: '',
    structuredData: undefined,
    entities: [],
    tags: [],
    associatedTraceIds: [],
    provenance: {
      sourceType: trace.provenance.sourceType,
      sourceTimestamp: trace.provenance.sourceTimestamp,
      confidence: trace.provenance.confidence,
      verificationCount: 0,
    },
    policy: undefined,
    supersededBy: undefined,
    supersededAt: undefined,
    supersededSlots: undefined,
    supersedes: undefined,
    supersededSlotLinks: undefined,
    factSlots: undefined,
    isActive: false,
  };
}

type TraceOperationKind = 'normal' | 'delete';

interface TraceOperationState {
  tail: Promise<void>;
  pending: number;
  pendingDeletes: number;
}

interface TraceOperationContext {
  blockedByDelete: boolean;
  isDeletePending: () => boolean;
}

interface StoreCoordinationTarget {
  isDeleted: (traceId: string) => boolean;
  isDeleteAuthoritative: (traceId: string) => boolean;
  markDeleted: (traceId: string, authoritative: boolean) => void;
  releaseDeleteAuthority: (traceId: string) => void;
  evictDeleted: (traceId: string, fallback?: MemoryTrace) => Promise<boolean>;
  revive: (trace: MemoryTrace, embedding: number[], source: boolean) => Promise<boolean>;
  /** Drops the words of a trace deleted for good from the store's cache ({@link withoutWords}). */
  forgetDeleted: (traceId: string) => void;
  /** Scrubs deleted trace IDs & released slot keys from surviving traces' supersession records across sibling stores. */
  scrubDeletedSupersession: (
    deletedIds: ReadonlySet<string>,
    releasedSlotsByLoser: ReadonlyMap<string, ReadonlySet<string>>,
    durableStillHeldSlotsByLoser?: ReadonlyMap<string, ReadonlySet<string>>,
    scrubbedColdSurvivorIds?: ReadonlySet<string>,
  ) => Promise<void>;
  /** Moves what the store holds of the traces a Brain's re-file moved ({@link followBrainRefile}). */
  followRefile: (traces: readonly RefiledTrace[]) => Promise<void>;
}

interface ReferenceLike<T extends object> {
  deref(): T | undefined;
}

interface FinalizerLike<T> {
  register(target: object, heldValue: T, unregisterToken?: object): void;
  unregister(unregisterToken: object): boolean;
}

interface StoreRegistration {
  namespace: object;
  reference: ReferenceLike<StoreCoordinationTarget>;
}

interface NamespaceCoordinator {
  deleteEpoch: number;
  /**
   * Counts the moves of Brain rows (`refileScope`, a Brain's re-file), so a hydration reads a row again that a move
   * changed since its read.
   */
  refileEpoch: number;
  /** Counts in-process durable trace row/metadata writes so unlocked bulk reads never clobber newer cached mutations. */
  metadataEpoch: number;
  pendingOperations: number;
  operations: Map<string, TraceOperationState>;
  stores: Set<ReferenceLike<StoreCoordinationTarget>>;
}

const WeakRefImplementation =
  typeof WeakRef === 'function' ? WeakRef : undefined;
const FinalizationRegistryImplementation =
  typeof FinalizationRegistry === 'function' ? FinalizationRegistry : undefined;

function createReference<T extends object>(target: T): ReferenceLike<T> {
  if (WeakRefImplementation) return new WeakRefImplementation(target);
  // Compatibility fallback for runtimes without WeakRef. MemoryStore.dispose
  // deterministically removes the strong registration.
  return { deref: () => target };
}

const namespaceCoordinators = new WeakMap<object, NamespaceCoordinator>();
const vectorStoreNamespaces = new WeakMap<object, Map<string, object>>();

function getNamespaceCoordinator(namespace: object): NamespaceCoordinator {
  let coordinator = namespaceCoordinators.get(namespace);
  if (!coordinator) {
    coordinator = {
      deleteEpoch: 0,
      refileEpoch: 0,
      metadataEpoch: 0,
      pendingOperations: 0,
      operations: new Map(),
      stores: new Set(),
    };
    namespaceCoordinators.set(namespace, coordinator);
  }
  return coordinator;
}

function compactNamespaceCoordinator(
  namespace: object,
  coordinator: NamespaceCoordinator,
): void {
  for (const reference of coordinator.stores) {
    if (!reference.deref()) coordinator.stores.delete(reference);
  }
  if (
    coordinator.stores.size === 0 &&
    coordinator.pendingOperations === 0 &&
    coordinator.operations.size === 0 &&
    namespaceCoordinators.get(namespace) === coordinator
  ) {
    namespaceCoordinators.delete(namespace);
  }
}

const storeFinalizer: FinalizerLike<StoreRegistration> | null =
  FinalizationRegistryImplementation
    ? new FinalizationRegistryImplementation<StoreRegistration>((registration) => {
        const coordinator = namespaceCoordinators.get(registration.namespace);
        if (!coordinator) return;
        coordinator.stores.delete(registration.reference);
        compactNamespaceCoordinator(registration.namespace, coordinator);
      })
    : null;

function registerCoordinationTarget(
  namespace: object,
  target: StoreCoordinationTarget,
): StoreRegistration {
  const coordinator = getNamespaceCoordinator(namespace);
  const reference = createReference(target);
  const registration = { namespace, reference };
  coordinator.stores.add(reference);
  storeFinalizer?.register(target, registration, reference);
  return registration;
}

function unregisterCoordinationTarget(registration: StoreRegistration): void {
  storeFinalizer?.unregister(registration.reference);
  const coordinator = namespaceCoordinators.get(registration.namespace);
  if (!coordinator) return;
  coordinator.stores.delete(registration.reference);
  compactNamespaceCoordinator(registration.namespace, coordinator);
}

function vectorStoreNamespace(vectorStore: IVectorStore, collectionPrefix: string): object {
  let namespaces = vectorStoreNamespaces.get(vectorStore as object);
  if (!namespaces) {
    namespaces = new Map();
    vectorStoreNamespaces.set(vectorStore as object, namespaces);
  }
  let namespace = namespaces.get(collectionPrefix);
  if (!namespace) {
    namespace = {};
    namespaces.set(collectionPrefix, namespace);
  }
  return namespace;
}

function markTraceDeleted(
  namespace: object,
  traceId: string,
  authoritative = true,
): void {
  const coordinator = getNamespaceCoordinator(namespace);
  for (const reference of coordinator.stores) {
    const target = reference.deref();
    if (target) target.markDeleted(traceId, authoritative);
    else coordinator.stores.delete(reference);
  }
}

function releaseDeleteAuthority(namespace: object, traceId: string): void {
  const coordinator = getNamespaceCoordinator(namespace);
  for (const reference of coordinator.stores) {
    const target = reference.deref();
    if (target) target.releaseDeleteAuthority(traceId);
    else coordinator.stores.delete(reference);
  }
}

/**
 * Ends the authority of a delete whose row is marked deleted: from here on, a row that reads as live is a revival. A
 * delete made in a holder of a PostgreSQL store's write barrier is marked in the holder's transaction, and every other
 * connection reads its row as live until that transaction ends. So does its authority, and a load that read its rows
 * before then reads them again.
 */
function confirmDelete(namespace: object, traceId: string, brain: import('./Brain.js').Brain): void {
  const deferred = onBarrierEnd(brain.adapter, () => {
    getNamespaceCoordinator(namespace).deleteEpoch += 1;
    releaseDeleteAuthority(namespace, traceId);
  });
  if (!deferred) releaseDeleteAuthority(namespace, traceId);
}

/** Drops the words of a trace deleted for good from every live store on the backing resource, `source` included. */
function forgetDeletedTrace(namespace: object, traceId: string, source: StoreCoordinationTarget): void {
  const coordinator = getNamespaceCoordinator(namespace);
  const targets = new Set<StoreCoordinationTarget>([source]);
  for (const reference of coordinator.stores) {
    const target = reference.deref();
    if (target) targets.add(target);
    else coordinator.stores.delete(reference);
  }
  for (const target of targets) target.forgetDeleted(traceId);
}

/** Scrubs deleted trace IDs from surviving traces' supersession metadata across every live store on the resource. */
async function scrubDeletedSupersessionAcrossNamespace(
  namespace: object,
  deletedIds: ReadonlySet<string>,
  releasedSlotsByLoser: ReadonlyMap<string, ReadonlySet<string>>,
  source: StoreCoordinationTarget,
  durableStillHeldSlotsByLoser?: ReadonlyMap<string, ReadonlySet<string>>,
  scrubbedColdSurvivorIds?: ReadonlySet<string>,
): Promise<void> {
  const coordinator = getNamespaceCoordinator(namespace);
  const targets = new Set<StoreCoordinationTarget>([source]);
  for (const reference of coordinator.stores) {
    const target = reference.deref();
    if (target) targets.add(target);
    else coordinator.stores.delete(reference);
  }
  await Promise.all(
    [...targets].map((target) =>
      target.scrubDeletedSupersession(
        deletedIds,
        releasedSlotsByLoser,
        durableStillHeldSlotsByLoser,
        target === source ? scrubbedColdSurvivorIds : undefined,
      ),
    ),
  );
}

async function evictDeletedTrace(
  namespace: object,
  traceId: string,
  fallback?: MemoryTrace,
  requiredTarget?: StoreCoordinationTarget,
): Promise<boolean> {
  const coordinator = getNamespaceCoordinator(namespace);
  const targets = new Set<StoreCoordinationTarget>();
  for (const reference of coordinator.stores) {
    const target = reference.deref();
    if (target) targets.add(target);
    else coordinator.stores.delete(reference);
  }
  if (requiredTarget) targets.add(requiredTarget);
  const outcomes = await Promise.all(
    [...targets].map((target) => target.evictDeleted(traceId, fallback)),
  );
  return outcomes.every(Boolean);
}

function hasDeletedTrace(namespace: object, traceId: string): boolean {
  const coordinator = getNamespaceCoordinator(namespace);
  for (const reference of coordinator.stores) {
    const target = reference.deref();
    if (target?.isDeleted(traceId)) return true;
    if (!target) coordinator.stores.delete(reference);
  }
  return false;
}

function hasAuthoritativeDelete(namespace: object, traceId: string): boolean {
  const coordinator = getNamespaceCoordinator(namespace);
  for (const reference of coordinator.stores) {
    const target = reference.deref();
    if (target?.isDeleteAuthoritative(traceId)) return true;
    if (!target) coordinator.stores.delete(reference);
  }
  return false;
}

async function reviveTrace(
  namespace: object,
  trace: MemoryTrace,
  embedding: number[],
  source: StoreCoordinationTarget,
  sourceAlreadyWritten = true,
): Promise<boolean> {
  const coordinator = getNamespaceCoordinator(namespace);
  const targets: StoreCoordinationTarget[] = [];
  for (const reference of coordinator.stores) {
    const target = reference.deref();
    if (target) targets.push(target);
    else coordinator.stores.delete(reference);
  }
  // Fan-out is intentionally limited to deletion-to-active transitions.
  // General active-update cache coherence has different latency and provider
  // cost semantics and remains outside this deletion-safety coordinator.
  if (!targets.some((target) => target.isDeleted(trace.id))) {
    return source.revive(trace, embedding, sourceAlreadyWritten);
  }
  const outcomes = await Promise.all(
    targets.map((target) =>
      target.revive(
        trace,
        embedding,
        sourceAlreadyWritten && target === source,
      ),
    ),
  );
  return outcomes.every(Boolean);
}

/** The delete and refile counts of a namespace, taken when a hydration reads its rows. */
interface HydrationEpochs {
  deletes: number;
  refiles: number;
}

function hydrationEpochs(namespace: object): HydrationEpochs {
  const coordinator = getNamespaceCoordinator(namespace);
  return { deletes: coordinator.deleteEpoch, refiles: coordinator.refileEpoch };
}

/**
 * Tells every live store on a re-filed Brain in this process which traces the re-file moved, once it has committed
 * ({@link refileBrainScopeIds}): a hydration that read a row before the re-file reads it again before it loads it, and
 * each store moves what it holds of those traces. A store whose move fails is reported; a read of an old id does not
 * return a moved trace meanwhile, since its row is filed under the new id, and the store follows the Brain's rows
 * again when `ensureEncodedScopeIds` is called on it.
 */
async function followBrainRefile(coordinationToken: object, traces: readonly RefiledTrace[]): Promise<void> {
  const coordinator = namespaceCoordinators.get(coordinationToken);
  if (!coordinator) return;
  coordinator.refileEpoch += 1;
  const targets: StoreCoordinationTarget[] = [];
  for (const reference of coordinator.stores) {
    const target = reference.deref();
    if (target) targets.push(target);
    else coordinator.stores.delete(reference);
  }
  const outcomes = await Promise.allSettled(targets.map((target) => target.followRefile(traces)));
  const failed = outcomes.filter((outcome) => outcome.status === 'rejected').length;
  if (failed > 0) {
    console.warn(
      `[MemoryStore] ${failed} of ${targets.length} stores on a re-filed Brain could not move what they hold of the ` +
        `${traces.length} traces it moved; a read of an old scope id does not return them, and ensureEncodedScopeIds ` +
        'on such a store follows the Brain again',
    );
  }
}

onBrainRefiled(followBrainRefile);

function isTraceDeletePending(namespace: object, traceId: string): boolean {
  const coordinator = namespaceCoordinators.get(namespace);
  return (coordinator?.operations.get(traceId)?.pendingDeletes ?? 0) > 0;
}

function pendingDeleteTraceIds(namespace: object): string[] {
  const coordinator = namespaceCoordinators.get(namespace);
  if (!coordinator) return [];
  const ids: string[] = [];
  for (const [traceId, state] of coordinator.operations) {
    if (state.pendingDeletes > 0) ids.push(traceId);
  }
  return ids;
}

async function withTraceOperation<T>(
  namespace: object,
  traceId: string,
  kind: TraceOperationKind,
  operation: (context: TraceOperationContext) => Promise<T>,
): Promise<T> {
  const coordinator = getNamespaceCoordinator(namespace);
  let state = coordinator.operations.get(traceId);
  if (!state) {
    state = { tail: Promise.resolve(), pending: 0, pendingDeletes: 0 };
    coordinator.operations.set(traceId, state);
  }
  const operationState = state;
  const blockedByDelete = kind === 'normal' && operationState.pendingDeletes > 0;

  if (kind === 'delete') {
    operationState.pendingDeletes += 1;
    coordinator.deleteEpoch += 1;
    markTraceDeleted(namespace, traceId);
  }

  const previous = operationState.tail;
  let release: (() => void) | undefined;
  const completion = new Promise<void>((resolve) => {
    release = resolve;
  });
  operationState.tail = previous.then(() => completion, () => completion);
  operationState.pending += 1;
  coordinator.pendingOperations += 1;

  await previous.catch(() => undefined);
  try {
    return await operation({
      blockedByDelete,
      isDeletePending: () => kind === 'normal' && operationState.pendingDeletes > 0,
    });
  } finally {
    if (kind === 'delete') operationState.pendingDeletes -= 1;
    operationState.pending -= 1;
    coordinator.pendingOperations -= 1;
    release?.();
    if (
      operationState.pending === 0 &&
      coordinator.operations.get(traceId) === operationState
    ) {
      coordinator.operations.delete(traceId);
    }
    compactNamespaceCoordinator(namespace, coordinator);
  }
}

/**
 * Acquire normal trace-operation slots for a sorted list of unique `traceIds` without recursive stack frames,
 * preventing deadlocks across concurrent multi-trace operations while respecting pending delete fences.
 */
async function withBatchTraceOperations<T>(
  namespace: object,
  sortedUniqueTraceIds: readonly string[],
  operation: (isDeletePendingFor: (traceId: string) => boolean) => Promise<T>,
): Promise<T> {
  const coordinator = getNamespaceCoordinator(namespace);
  const acquired: Array<{
    traceId: string;
    state: TraceOperationState;
    release: (() => void) | undefined;
  }> = [];

  try {
    for (const traceId of sortedUniqueTraceIds) {
      let state = coordinator.operations.get(traceId);
      if (!state) {
        state = { tail: Promise.resolve(), pending: 0, pendingDeletes: 0 };
        coordinator.operations.set(traceId, state);
      }
      const operationState = state;
      const blockedByDelete = operationState.pendingDeletes > 0;
      const previous = operationState.tail;
      let release: (() => void) | undefined;
      const completion = new Promise<void>((resolve) => {
        release = resolve;
      });
      operationState.tail = previous.then(
        () => completion,
        () => completion,
      );
      operationState.pending += 1;
      coordinator.pendingOperations += 1;
      acquired.push({ traceId, state: operationState, release });

      await previous.catch(() => undefined);
      if (blockedByDelete || operationState.pendingDeletes > 0) {
        throw new Error('MemoryStore.storeBatch: trace deletion is already in progress');
      }
    }

    const stateById = new Map<string, TraceOperationState>(
      acquired.map((entry) => [entry.traceId, entry.state]),
    );
    return await operation((traceId: string) => (stateById.get(traceId)?.pendingDeletes ?? 0) > 0);
  } finally {
    for (let i = acquired.length - 1; i >= 0; i--) {
      const { traceId, state, release } = acquired[i];
      state.pending -= 1;
      coordinator.pendingOperations -= 1;
      release?.();
      if (state.pending === 0 && coordinator.operations.get(traceId) === state) {
        coordinator.operations.delete(traceId);
      }
    }
    compactNamespaceCoordinator(namespace, coordinator);
  }
}

// ---------------------------------------------------------------------------
// MemoryStore
// ---------------------------------------------------------------------------

/**
 * Sync one durable trace row into the Brain's full-text index.
 *
 * On SQLite, `memory_traces_fts` is an external-content index with no
 * triggers, so it only covers rows a writer syncs explicitly (the Memory
 * facade and MemoryAddTool do). Without this, every trace written through
 * `MemoryStore.store()` (the whole cognitive pipeline) was invisible to
 * lexical recall and MemorySearchTool. The rowid lookup is scoped by
 * `(brain_id, id)`: several brains may share one database, and a trace id
 * alone can match another brain's row.
 *
 * On Postgres the index is the row's own `_tsv` column, which the upsert in
 * `store()` writes as null. The sync fills it from the content and tags the
 * row holds, through the brain's rebuild statement narrowed to this brain's
 * row: the adapter's `syncInsert` there can only target `WHERE id = $1`,
 * which is not brain-scoped on the table every brain shares.
 *
 * The index is secondary: a sync failure never fails the durable write. On
 * SQLite, any row the index misses, and the stale entry a revival leaves
 * behind under its old rowid (see `moveTraceToFreshRowid`), is repaired the
 * next time the Brain opens (see `Brain._repairFullTextIndex`); on Postgres,
 * every open fills a `_tsv` left null. The read, the write, the move and the
 * sync are separate statements, so two processes storing the SAME trace id
 * at once could in principle leave one revision's tokens under the other's
 * row; that race needs same-id writes across processes and is not caught by
 * the open-time check, which compares row sets rather than content.
 */
async function syncTraceFullTextIndex(
  brain: import('./Brain.js').Brain,
  trace: MemoryTrace,
): Promise<void> {
  try {
    const write = brain.fullTextSyncForTrace(trace.id, trace.content, JSON.stringify(trace.tags));
    await brain.run(write.sql, write.params);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A database the index was never created in has nothing to sync.
    if (fullTextIndexMissing(message, brain.tables.memory_traces_fts)) {
      return;
    }
    console.warn(`[MemoryStore] full-text index sync failed for trace ${trace.id}: ${message}`);
  }
}

/**
 * Whether a full-text statement failed because the database has no index.
 * sql.js and the IndexedDB adapter get an FTS4 index (sql-storage-adapter
 * 0.7.5 and later), every other SQLite adapter FTS5; a SQLite build without
 * the module has none.
 */
function fullTextIndexMissing(message: string, table: string): boolean {
  return message.includes('no such module: fts5') || message.includes(`no such table: ${table}`);
}

/**
 * Whether the brain holds a row for `traceId`, read before `store()` writes
 * it. Only a row the brain held is rewritten in place, under the rowid its
 * index entry names, and has to move (see `moveTraceToFreshRowid`); a new row
 * gets a fresh rowid from its insert. A read takes no write lock, so a new
 * trace's store writes nothing it does not need. A failed read counts as
 * held: moving a new row is harmless, and leaving a revived one in place
 * would keep its old words in the index.
 */
async function traceRowHeld(
  brain: import('./Brain.js').Brain,
  traceId: string,
): Promise<boolean> {
  try {
    const row = await brain.get<{ held: number }>(
      `SELECT 1 AS held FROM ${brain.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
      [brain.brainId, traceId],
    );
    return row !== null && row !== undefined;
  } catch {
    return true;
  }
}

/**
 * Move a revived trace's row to a fresh rowid once its rewrite has committed.
 *
 * A revival stores new content under a trace id the brain already holds. The
 * dialect's upsert rewrites that row in place and keeps its rowid, so the
 * entry the full-text index holds under the rowid would go on matching the
 * old words: the external-content index holds no text of its own. Moved, the
 * row leaves that entry pointing at no row, which a search's join drops, and
 * the next open's repair finds the row sets apart and rebuilds; the sync after
 * the move indexes the row under its new rowid. Nothing else keys on a
 * trace's rowid: the HNSW sidecar maps its labels to trace ids.
 *
 * After the write, not before it: a failed write then leaves the row and its
 * index entry as they were, and the trace stays found by the words it holds.
 *
 * A move, not a delete from the index: an index delete reads the text to
 * forget from the content row, and a row rewritten in place without a rebuild
 * would hand it the wrong text.
 *
 * SQLite only, and only for a row the brain held before the write (see
 * `traceRowHeld`). Throws when the move fails; `indexStoredTrace` then
 * rebuilds the index instead of syncing the row.
 */
async function moveTraceToFreshRowid(
  brain: import('./Brain.js').Brain,
  traceId: string,
): Promise<void> {
  await brain.run(
    `UPDATE ${brain.tables.memory_traces} SET rowid = (SELECT max(rowid) + 1 FROM ${brain.tables.memory_traces})
      WHERE brain_id = ? AND id = ?`,
    [brain.brainId, traceId],
  );
}

/**
 * Bring the full-text index in step with the row `store()` has just written:
 * a revived row moves to a fresh rowid (see `moveTraceToFreshRowid`), then
 * the row is synced (see `syncTraceFullTextIndex`).
 *
 * When the move fails (another writer holds the database: SQLITE_BUSY), the
 * row was rewritten in place under the rowid whose entry holds its old words,
 * and a sync would add the new words beside them. The open-time check
 * compares row sets, not content, so no open would clear the old ones. The
 * sync is skipped and the index rebuilt from the content table instead
 * (`Brain.fullTextRebuild`), and one line names the path taken. When the
 * rebuild fails as well, the line says so: the old words then match until a
 * later rebuild.
 *
 * @param revived - Whether the brain held the row before the write (see `traceRowHeld`).
 */
async function indexStoredTrace(
  brain: import('./Brain.js').Brain,
  trace: MemoryTrace,
  revived: boolean,
): Promise<void> {
  if (revived) {
    try {
      await moveTraceToFreshRowid(brain, trace.id);
    } catch (moveError) {
      const reason = moveError instanceof Error ? moveError.message : String(moveError);
      let outcome = 'rebuilt the full-text index from the traces instead of syncing the row';
      try {
        const rebuild = brain.fullTextRebuild();
        await brain.run(rebuild.sql, rebuild.params);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        outcome = fullTextIndexMissing(message, brain.tables.memory_traces_fts)
          ? 'the database has no full-text index to rebuild'
          : `the full-text index rebuild failed too, so its old words match until a later rebuild: ${message}`;
      }
      console.warn(`[MemoryStore] trace ${trace.id} kept its rowid through its rewrite (${reason}); ${outcome}`);
      return;
    }
  }
  await syncTraceFullTextIndex(brain, trace);
}

/** What a store tells its listeners: a trace it now serves, or one it no longer serves. */
export type MemoryStoreTraceEvent = { kind: 'filed'; trace: MemoryTrace } | { kind: 'removed'; traceId: string };

/** The errors a `MemoryStore.query` embedding call threw, as thrown: the same objects, so their identity is kept. */
const queryEmbeddingFailures = new WeakSet<object>();

/**
 * Whether `error` was thrown by the embedding call of a {@link MemoryStore.query}: the embedder failed, not the store.
 * The error is the embedder's own object, rethrown unchanged.
 */
export function isQueryEmbeddingFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && queryEmbeddingFailures.has(error);
}

const DEFAULT_BRAIN_TABLES = brainTableNames();

export class MemoryStore {
  private get tables(): BrainTableNames {
    return this.brain?.tables ?? DEFAULT_BRAIN_TABLES;
  }

  /** Max traces hydrated from the Brain per instance (most-recent first); bounds the per-request load. */
  private static readonly HYDRATION_LIMIT = 1000;
  /**
   * Maximum `co_occurs` relation pairs buffered in one `upsertEntityGraphBatch` call.
   * Covers every trace produced by `HeuristicEntityExtractor` (up to 50 entities = 1,225 pairs,
   * and up to 63 entities = 1,953 pairs) in a single transaction. Larger caller-supplied entity
   * lists flush entities first and stream relation chunks of at most this size so peak heap stays
   * bounded instead of growing quadratically with caller-supplied entity counts.
   */
  private static readonly ENTITY_GRAPH_RELATION_BATCH_BUDGET = 2_000;
  private config: MemoryStoreConfig;
  private decay: DecayConfig;
  /** Cache of full MemoryTrace objects by ID. */
  private traceCache: Map<string, MemoryTrace> = new Map();
  /** Cache embeddings by trace ID to avoid re-generating on metadata-only updates. */
  private embeddingCache: Map<string, number[]> = new Map();
  /**
   * Vectors worked out before a store of their text began, by text, each with the number of stores that still hold it
   * ({@link holdPreparedEmbedding}): a store of one of these texts takes its vector here and calls no embedding model.
   */
  private readonly preparedEmbeddings = new Map<string, { embedding: number[]; holds: number }>();
  /** Process-local deletion barrier for asynchronous vector refreshes and hydration. */
  private tombstonedTraceIds: Set<string> = new Set();
  /** Tombstones whose local delete has not been durably confirmed. */
  private authoritativeTombstoneIds: Set<string> = new Set();
  /** Track concrete scopes we have seen, so retrieval never falls back to a fake wildcard scope. */
  private knownScopes: Map<string, { scope: MemoryScope; scopeId: string }> = new Map();
  /** Optional cognitive mechanisms engine for retrieval-time hooks. */
  private mechanismsEngine?: import('../../mechanisms/CognitiveMechanismsEngine.js').CognitiveMechanismsEngine;
  /**
   * Optional Brain for durable write-through persistence.
   * When set, store/softDelete/recordAccess also write to the brain's SQL tables.
   * The in-memory vector index remains the hot read path (fast); the brain is
   * the durable backing store that survives process restarts.
   */
  private brain: import('./Brain.js').Brain | null = null;
  /**
   * Single-flight hydration from the attached Brain: null until the first
   * reader arrives, then the one shared load every later (and concurrent)
   * reader awaits. See {@link MemoryStore.ensureHydratedFromBrain}.
   */
  private brainHydration: Promise<void> | null = null;
  /** The per-scope hydrations under way ({@link hydrateScope}), which a Brain's re-file waits for before it follows. */
  private readonly scopeHydrations = new Set<Promise<number>>();
  /** Namespace shared by stores that address the same backing resource. */
  private coordinationNamespace: object;
  /** Lifecycle-registered callbacks used to invalidate sibling store caches. */
  private readonly coordinationTarget: StoreCoordinationTarget;
  private coordinationRegistration: StoreRegistration | null;
  private disposed = false;
  /** Brain attachment is immutable once any memory operation has started. */
  private brainAttachmentLocked = false;
  /**
   * The embedding model's vector size, once {@link resolveVectorSize} has measured it; unset until then, and again
   * after a measurement that failed.
   */
  private measuredVectorSize: Promise<number | undefined> | undefined;
  /**
   * What each trace's row held when this store last wrote or read it, by the trace object it cached. A row that
   * still holds it was not written since: the cached trace, with what this process changed on it (a verification,
   * a gist of its words), stands.
   */
  private readonly rowSeen = new WeakMap<MemoryTrace, SeenRow>();
  /** Monotonic namespace `metadataEpoch` recorded when this store last mutated `trace` in process. */
  private readonly localMutationEpoch = new WeakMap<MemoryTrace, number>();
  /** Reverse lookup `loserId -> Set<winnerId>` for fast O(1) GDPR supersession scrubbing on `deleteTraces`. */
  private readonly supersededByWinners = new Map<string, Set<string>>();
  /** The callers told when this store files or stops serving a trace ({@link addTraceListener}). */
  private readonly traceListeners = new Set<(event: MemoryStoreTraceEvent) => void>();
  /** Callbacks notified when a trace is tombstoned or hard-deleted on this store or any sibling store on the same Brain. */
  private readonly hardDeleteListeners = new Set<(traceId: string) => void>();
  /** Callbacks notified when a Brain is attached via {@link setBrain}. */
  private readonly brainListeners = new Set<(brain: import('./Brain.js').Brain) => void>();

  constructor(config: MemoryStoreConfig) {
    this.config = config;
    this.decay = config.decayConfig ?? DEFAULT_DECAY_CONFIG;
    this.mechanismsEngine = config.mechanismsEngine;
    this.coordinationTarget = {
      isDeleted: (traceId) => this.tombstonedTraceIds.has(traceId),
      isDeleteAuthoritative: (traceId) => this.authoritativeTombstoneIds.has(traceId),
      markDeleted: (traceId, authoritative) =>
        this.markDeletedLocally(traceId, authoritative),
      releaseDeleteAuthority: (traceId) => this.authoritativeTombstoneIds.delete(traceId),
      evictDeleted: (traceId, fallback) => this.evictDeletedLocally(traceId, fallback),
      revive: (trace, embedding, source) => this.reviveLocally(trace, embedding, source),
      forgetDeleted: (traceId) => this.forgetDeletedLocally(traceId),
      scrubDeletedSupersession: (
        deletedIds,
        releasedSlotsByLoser,
        durableStillHeldSlotsByLoser,
        scrubbedColdSurvivorIds,
      ) =>
        this.scrubDeletedSupersessionLocally(
          deletedIds,
          releasedSlotsByLoser,
          durableStillHeldSlotsByLoser,
          scrubbedColdSurvivorIds,
        ),
      followRefile: (traces) => this.followRefileLocally(traces),
    };
    this.coordinationNamespace = vectorStoreNamespace(
      config.vectorStore,
      config.collectionPrefix,
    );
    this.coordinationRegistration = registerCoordinationTarget(
      this.coordinationNamespace,
      this.coordinationTarget,
    );
  }

  /** Whether access state is kept across restarts ({@link MemoryStoreConfig.persistAccessState}). */
  private get persistsAccessState(): boolean {
    return this.config.persistAccessState !== false;
  }

  /** Whether this store loads, reads and files the rows a souled agent's mind filed alone ({@link MemoryStoreConfig.rows}). */
  private get mindRowsOnly(): boolean {
    return this.config.rows === 'mind';
  }

  /**
   * The condition a read of this store's Brain rows adds, with its bindings: with `rows: 'mind'`, that the row's
   * metadata names the mind as its filer (`filedBy: 'mind'`), written with the dialect's JSON read so it runs on SQLite
   * and PostgreSQL; none for a store of every row or with no Brain. A recall leg that reads the Brain adds it to its
   * query.
   *
   * @param metadataColumn - The metadata column as the read names it (`metadata`, `mt.metadata`).
   * @internal
   */
  rowsCondition(metadataColumn: string): { sql: string; params: unknown[] } | undefined {
    const brain = this.brain;
    if (!this.mindRowsOnly || !brain) return undefined;
    // Only a row whose metadata text holds the key is read as JSON, so another writer's row whose metadata is not JSON
    // fails no read of the rows beside it.
    return filedByMindCondition(brain.features.dialect, metadataColumn);
  }

  /**
   * Whether this store reads a document of its vector index: with `rows: 'mind'`, one whose Brain row names the mind as
   * its filer, or, with no row to read, whose trace or document holds a filing. A store of every row reads each one.
   * An index another store on the Brain writes to holds that store's documents beside this one's.
   */
  private readsDocument(
    row: Pick<MemoryTraceRow, 'metadata'> | undefined,
    cached: MemoryTrace | undefined,
    metadata: Record<string, unknown> | undefined,
  ): boolean {
    if (!this.mindRowsOnly) return true;
    if (row) return isMindRow(row);
    return isMindFiling(cached?.filing ?? filingOfDocument(metadata?.filingJson).filing);
  }

  /**
   * The size a stored vector has to have to load into this store's index: with `rows: 'mind'`, the configured
   * `embeddingDimension`, else the embedding model's as its manager reports it or one probe embedding measures it; none
   * for a store of every row, or while the size cannot be told, and every vector loads then.
   */
  private async loadableVectorSize(): Promise<number | undefined> {
    if (!this.mindRowsOnly) return undefined;
    const configured = this.config.embeddingDimension;
    if (isVectorSize(configured)) return configured;
    this.measuredVectorSize ??= this.measureVectorSize();
    const measuring = this.measuredVectorSize;
    const measured = await measuring;
    if (measured === undefined && this.measuredVectorSize === measuring) this.measuredVectorSize = undefined;
    return measured;
  }

  /**
   * Attach a Brain for durable write-through persistence.
   * Once attached, all store/softDelete/recordAccess operations also
   * write to the brain's `memory_traces` table. Initial attachment must happen
   * before any memory operation; after that, only another handle with the same
   * coordination token can be supplied.
   *
   * @param brain - Brain instance (already initialized with schema)
   * @throws When attachment is late or would switch backing resources.
   */
  setBrain(brain: import('./Brain.js').Brain): void {
    this.assertNotDisposed();
    if (this.brain) {
      if (this.brain.coordinationToken !== brain.coordinationToken) {
        throw new Error(
          'MemoryStore.setBrain: cannot switch to a different backing resource',
        );
      }
      this.brain = brain;
      return;
    }
    if (this.brainAttachmentLocked) {
      throw new Error(
        'MemoryStore.setBrain: attach a Brain before starting memory operations',
      );
    }

    const previousRegistration = this.coordinationRegistration;
    this.brain = brain;
    this.coordinationNamespace = brain.coordinationToken;
    this.coordinationRegistration = registerCoordinationTarget(
      this.coordinationNamespace,
      this.coordinationTarget,
    );
    if (previousRegistration) {
      unregisterCoordinationTarget(previousRegistration);
    }
    for (const listener of [...this.brainListeners]) {
      try {
        listener(brain);
      } catch {
        // A listener never breaks Brain attachment.
      }
    }
  }

  /**
   * Registers a callback invoked when a Brain is attached via {@link setBrain}.
   * Returns an unsubscribe handle.
   * @internal
   */
  addBrainListener(listener: (brain: import('./Brain.js').Brain) => void): () => void {
    this.brainListeners.add(listener);
    return () => {
      this.brainListeners.delete(listener);
    };
  }

  /**
   * Access the attached Brain for export/import operations.
   * Returns null when no brain is attached (in-memory only mode).
   */
  getBrain(): import('./Brain.js').Brain | null {
    return this.brain;
  }

  /**
   * Remove this store from sibling coordination. Recall and mutation methods
   * reject after disposal; diagnostic cache accessors remain available.
   */
  dispose(): void {
    if (this.disposed) return;
    if (this.coordinationRegistration) {
      unregisterCoordinationTarget(this.coordinationRegistration);
      this.coordinationRegistration = null;
    }
    this.traceListeners.clear();
    this.hardDeleteListeners.clear();
    this.brainListeners.clear();
    this.disposed = true;
  }

  /**
   * Registers a callback invoked whenever a trace is tombstoned or hard-deleted on this store
   * or any sibling store coordinated on the same Brain/vectorStore resource.
   * @internal
   */
  addHardDeleteListener(listener: (traceId: string) => void): () => void {
    this.hardDeleteListeners.add(listener);
    return () => {
      this.hardDeleteListeners.delete(listener);
    };
  }

  /** Whether a delete operation is currently pending or tombstoned for `traceId`. */
  isDeletePending(traceId: string): boolean {
    return (
      this.tombstonedTraceIds.has(traceId) ||
      isTraceDeletePending(this.coordinationNamespace, traceId) ||
      hasDeletedTrace(this.coordinationNamespace, traceId)
    );
  }

  /**
   * Calls `listener` whenever this store files an active trace in its cache (a store, a revival, a hydration, a read
   * that loads it, a move to another scope id by {@link refileScope} or a Brain's re-file, which files it again under
   * the new id, a {@link persistTraceMetadata} of a trace a caller changed) or stops serving one (a soft delete, a delete, a delete in a sibling store on the same backing
   * resource). A listener that throws is ignored.
   *
   * @returns The call that removes the listener.
   */
  addTraceListener(listener: (event: MemoryStoreTraceEvent) => void): () => void {
    this.traceListeners.add(listener);
    return () => {
      this.traceListeners.delete(listener);
    };
  }

  private notify(event: MemoryStoreTraceEvent): void {
    for (const listener of this.traceListeners) {
      try {
        listener(event);
      } catch {
        // A listener never breaks a write.
      }
    }
  }

  /** Files `trace` in the cache and tells the listeners whether the store now serves it. */
  private cacheTrace(trace: MemoryTrace): void {
    this.applyDurableQuarantine(trace);
    this.traceCache.set(trace.id, trace);
    this.indexSupersessionLinks(trace);
    this.notifyServing(trace);
  }

  /** Keeps `supersededByWinners` synchronized with `trace`'s `supersedes` and `supersededBy` references. */
  private indexSupersessionLinks(trace: MemoryTrace): void {
    if (trace.supersededBy) {
      let bucket = this.supersededByWinners.get(trace.id);
      if (!bucket) {
        bucket = new Set();
        this.supersededByWinners.set(trace.id, bucket);
      }
      bucket.add(trace.supersededBy);
    }
    if (trace.supersedes && trace.supersedes.length > 0) {
      for (const entry of trace.supersedes) {
        let bucket = this.supersededByWinners.get(entry.traceId);
        if (!bucket) {
          bucket = new Set();
          this.supersededByWinners.set(entry.traceId, bucket);
        }
        bucket.add(trace.id);
      }
    }
    if (trace.supersededSlotLinks && trace.supersededSlotLinks.length > 0) {
      for (const link of trace.supersededSlotLinks) {
        let bucket = this.supersededByWinners.get(link.traceId);
        if (!bucket) {
          bucket = new Set();
          this.supersededByWinners.set(link.traceId, bucket);
        }
        bucket.add(trace.id);
      }
    }
  }

  /** A policy refresh can change personalization, but a held episode cannot establish facts or permissions. */
  private applyDurableQuarantine(trace: MemoryTrace, row?: MemoryTraceRow): void {
    if (!isQuarantinedFromSemanticPromotion(trace)) {
      if (!row || !isQuarantinedFromSemanticPromotion(row)) return;
      // Graph and supersession passes read this same object by ID.
      trace.tags = [...trace.tags, PREMISE_QUARANTINE_TAG];
    }
    if (trace.policy?.usableForAuthorization === false && trace.policy.usableForFactClaim === false) return;
    trace.policy = {
      usableForPersonalization: false,
      ...trace.policy,
      usableForAuthorization: false,
      usableForFactClaim: false,
    };
  }

  /**
   * Reconciles quarantine and durable supersession fields (`supersededBy`, `supersededAt`, `supersededSlots`,
   * `supersedes`, `factSlots`) from a Brain row onto a warm cached trace when another store/process
   * updated supersession metadata without rewriting the trace's words, type, or creation time.
   */
  /**
   * Reconciles durable `structuredData` (such as `exchange` neighbor pointers, `temporalAnnotations`,
   * and `premiseGuard`) from a Brain row onto a hydrated or cached trace while preserving any
   * in-memory `mechanismMetadata` fields and any unpersisted local edits relative to `seenStructuredDataDigest`.
   */
  private applyDurableStructuredData(
    trace: MemoryTrace,
    row: MemoryTraceRow | undefined,
    basis: RowFields = trace,
    seenStructuredDataDigest?: string,
  ): void {
    if (row && Number(row.deleted ?? 0) === 0 && sameRowFields(rowFieldsOf(row), basis)) {
      const rowMeta = parseTraceMetadata(row.metadata);
      const existingSd = isJsonObject(trace.structuredData) ? trace.structuredData : undefined;
      const existingMechanism = existingSd?.mechanismMetadata;
      const preservePremiseGuard =
        isQuarantinedFromSemanticPromotion(row) && isJsonObject(existingSd?.premiseGuard)
          ? existingSd.premiseGuard
          : undefined;

      if (seenStructuredDataDigest !== undefined) {
        const seenSd = seenStructuredDataDigest
          ? parseTraceMetadata(seenStructuredDataDigest)
          : {};
        const rowSd = isJsonObject(rowMeta.structuredData) ? rowMeta.structuredData : {};
        const localSd = existingSd ?? {};
        const merged: Record<string, unknown> = { ...localSd };
        delete merged.mechanismMetadata;
        const candidateKeys = new Set<string>([
          ...Object.keys(seenSd),
          ...Object.keys(rowSd),
          ...Object.keys(localSd),
        ]);
        for (const key of candidateKeys) {
          if (
            key === 'mechanismMetadata' ||
            key === '__proto__' ||
            key === 'constructor' ||
            key === 'prototype'
          ) {
            continue;
          }
          const seenValJson =
            seenSd[key] !== undefined ? JSON.stringify(seenSd[key]) : undefined;
          const rowValJson =
            rowSd[key] !== undefined ? JSON.stringify(rowSd[key]) : undefined;
          const localValJson =
            localSd[key] !== undefined ? JSON.stringify(localSd[key]) : undefined;
          if (rowValJson !== seenValJson) {
            if (
              localValJson !== seenValJson &&
              isJsonObject(rowSd[key]) &&
              isJsonObject(localSd[key])
            ) {
              const seenSub = isJsonObject(seenSd[key]) ? seenSd[key] : {};
              const rowSub = rowSd[key];
              const subMerged: Record<string, unknown> = { ...localSd[key] };
              for (const subKey of new Set([
                ...Object.keys(seenSub),
                ...Object.keys(rowSub),
              ])) {
                if (
                  subKey === '__proto__' ||
                  subKey === 'constructor' ||
                  subKey === 'prototype'
                ) {
                  continue;
                }
                const prevSub =
                  seenSub[subKey] !== undefined ? JSON.stringify(seenSub[subKey]) : undefined;
                const nextSub =
                  rowSub[subKey] !== undefined ? JSON.stringify(rowSub[subKey]) : undefined;
                if (nextSub !== prevSub) {
                  if (rowSub[subKey] === undefined) delete subMerged[subKey];
                  else subMerged[subKey] = rowSub[subKey];
                }
              }
              merged[key] = subMerged;
            } else if (rowSd[key] === undefined) {
              delete merged[key];
            } else {
              merged[key] = rowSd[key];
            }
          }
        }
        if (preservePremiseGuard !== undefined && merged.premiseGuard === undefined) {
          merged.premiseGuard = preservePremiseGuard;
        }
        if (existingMechanism !== undefined && merged.mechanismMetadata === undefined) {
          merged.mechanismMetadata = existingMechanism;
        }
        trace.structuredData = Object.keys(merged).length > 0 ? merged : undefined;
      } else if (isJsonObject(rowMeta.structuredData)) {
        trace.structuredData = {
          ...rowMeta.structuredData,
          ...(preservePremiseGuard !== undefined &&
          rowMeta.structuredData.premiseGuard === undefined
            ? { premiseGuard: preservePremiseGuard }
            : {}),
          ...(existingMechanism !== undefined &&
          rowMeta.structuredData.mechanismMetadata === undefined
            ? { mechanismMetadata: existingMechanism }
            : {}),
        };
      } else {
        const retained: Record<string, unknown> = {};
        if (preservePremiseGuard !== undefined) retained.premiseGuard = preservePremiseGuard;
        if (existingMechanism !== undefined) retained.mechanismMetadata = existingMechanism;
        trace.structuredData = Object.keys(retained).length > 0 ? retained : undefined;
      }
    }
    this.applyDurableQuarantine(trace, row);
  }

  private reconcileCachedState(trace: MemoryTrace, row: MemoryTraceRow): void {
    this.applyDurableQuarantine(trace, row);
    const seen = this.rowSeen.get(trace);
    if (!sameRowFields(rowFieldsOf(row), seen ?? trace)) return;
    const rowDigest = supersessionDigestOfRow(row);
    const cachedDigest = seen ? seen.supersessionDigest : supersessionDigestOfTrace(trace);
    const rowSdDigest = structuredDataDigestOfRow(row);
    const cachedSdDigest = seen ? seen.structuredDataDigest : structuredDataDigestOfTrace(trace);
    if (rowDigest === cachedDigest && rowSdDigest === cachedSdDigest) return;

    const meta = parseTraceMetadata(row.metadata);
    if (rowSdDigest !== cachedSdDigest) {
      this.applyDurableStructuredData(
        trace,
        row,
        seen ?? trace,
        seen?.structuredDataDigest,
      );
    }
    if (rowDigest !== cachedDigest) {
      const fields = parseSupersessionMetadata(meta);
      applySupersessionFieldsToTrace(trace, fields);
      this.indexSupersessionLinks(trace);
    }
    const statement = seen
      ? { policy: seen.policy, provenance: seen.provenance }
      : rowStatementOf(row);
    this.rowSeen.set(trace, seenRowOf(rowFieldsOf(row), statement, rowDigest, rowSdDigest));
  }

  /**
   * Scrubs deleted trace IDs & released slot keys from all surviving traces in `this.traceCache`
   * (plus cold uncached Brain survivors reported in `scrubbedColdSurvivorIds`) and best-effort
   * refreshes modified vector documents so zero deleted `previousValue` / `currentValue` strings
   * survive in cache or vector metadata.
   */
  private async scrubDeletedSupersessionLocally(
    deletedIds: ReadonlySet<string>,
    releasedSlotsByLoser: ReadonlyMap<string, ReadonlySet<string>>,
    durableStillHeldSlotsByLoser?: ReadonlyMap<string, ReadonlySet<string>>,
    scrubbedColdSurvivorIds?: ReadonlySet<string>,
  ): Promise<void> {
    if (deletedIds.size === 0) return;

    for (const deletedId of deletedIds) {
      this.supersededByWinners.delete(deletedId);
    }
    for (const [loserId, winners] of [...this.supersededByWinners.entries()]) {
      for (const deletedId of deletedIds) winners.delete(deletedId);
      if (winners.size === 0) this.supersededByWinners.delete(loserId);
    }

    let stillHeldSlotsByLoser: ReadonlyMap<string, ReadonlySet<string>>;
    if (durableStillHeldSlotsByLoser) {
      stillHeldSlotsByLoser = durableStillHeldSlotsByLoser;
    } else {
      const localHeld = new Map<string, Set<string>>();
      for (const trace of this.traceCache.values()) {
        if (deletedIds.has(trace.id) || !trace.isActive) continue;
        collectSlotOwnershipFromMetadata(
          {
            supersedes: trace.supersedes,
            supersededSlotLinks: trace.supersededSlotLinks,
          },
          deletedIds,
          localHeld,
        );
      }
      stillHeldSlotsByLoser = localHeld;
    }

    const modifiedTraces: MemoryTrace[] = [];
    const refreshedIds = new Set<string>();
    for (const trace of this.traceCache.values()) {
      if (deletedIds.has(trace.id) || this.tombstonedTraceIds.has(trace.id)) continue;
      const syntheticMeta: Record<string, unknown> = {
        ...(trace.supersededBy ? { supersededBy: trace.supersededBy } : {}),
        ...(trace.supersededAt !== undefined ? { supersededAt: trace.supersededAt } : {}),
        ...(trace.supersededSlots && trace.supersededSlots.length > 0
          ? { supersededSlots: [...trace.supersededSlots] }
          : {}),
        ...(trace.supersedes && trace.supersedes.length > 0
          ? { supersedes: trace.supersedes.map((e) => ({ ...e })) }
          : {}),
        ...(trace.supersededSlotLinks && trace.supersededSlotLinks.length > 0
          ? { supersededSlotLinks: trace.supersededSlotLinks.map((l) => ({ ...l })) }
          : {}),
        ...(trace.factSlots && trace.factSlots.length > 0
          ? { factSlots: trace.factSlots.map((s) => ({ ...s })) }
          : {}),
        provenance: { ...trace.provenance },
      };
      if (
        scrubSupersessionFromMetadataObject(
          trace.id,
          syntheticMeta,
          deletedIds,
          releasedSlotsByLoser,
          stillHeldSlotsByLoser,
        )
      ) {
        applySupersessionFieldsToTrace(trace, parseSupersessionMetadata(syntheticMeta));
        if (isJsonObject(syntheticMeta.provenance)) {
          if (Array.isArray(syntheticMeta.provenance.contradictedBy)) {
            trace.provenance.contradictedBy = syntheticMeta.provenance.contradictedBy as string[];
          } else {
            delete trace.provenance.contradictedBy;
          }
        }
        const prevSeen = this.rowSeen.get(trace);
        if (prevSeen) {
          this.rowSeen.set(
            trace,
            seenRowOf(
              prevSeen,
              { policy: prevSeen.policy, provenance: prevSeen.provenance },
              supersessionDigestOfTrace(trace),
              prevSeen.structuredDataDigest,
            ),
          );
        }
        modifiedTraces.push(trace);
        refreshedIds.add(trace.id);
      }
    }

    for (const trace of modifiedTraces) {
      await withTraceOperation(
        this.coordinationNamespace,
        trace.id,
        'normal',
        async ({ blockedByDelete, isDeletePending }) => {
          if (blockedByDelete || isDeletePending()) return;
          await this.refreshVectorMetadataBestEffort(trace, isDeletePending);
        },
      );
    }

    // Reconcile and refresh Brain survivors scrubbed in SQL that were either uncached or cached
    // without the scrubbed supersession references so vector metadata never retains deleted literals.
    if (this.brain && scrubbedColdSurvivorIds && scrubbedColdSurvivorIds.size > 0) {
      const brain = this.brain;
      for (const survivorId of scrubbedColdSurvivorIds) {
        if (
          refreshedIds.has(survivorId) ||
          deletedIds.has(survivorId) ||
          this.tombstonedTraceIds.has(survivorId)
        ) {
          continue;
        }
        await withTraceOperation(
          this.coordinationNamespace,
          survivorId,
          'normal',
          async ({ blockedByDelete, isDeletePending }) => {
            if (
              blockedByDelete ||
              isDeletePending() ||
              this.tombstonedTraceIds.has(survivorId) ||
              hasDeletedTrace(this.coordinationNamespace, survivorId)
            ) {
              return;
            }
            try {
              const row = await brain.get<MemoryTraceRow>(
                liveTraceRowSql(brain.tables.memory_traces),
                [brain.brainId, survivorId],
              );
              if (
                !row ||
                (this.mindRowsOnly && !isMindRow(row)) ||
                isDeletePending() ||
                this.tombstonedTraceIds.has(survivorId) ||
                hasDeletedTrace(this.coordinationNamespace, survivorId)
              ) {
                return;
              }
              const cachedSurvivor = this.traceCache.get(survivorId);
              if (
                cachedSurvivor &&
                cachedSurvivor.isActive &&
                sameRowFields(
                  rowFieldsOf(row),
                  this.rowSeen.get(cachedSurvivor) ?? cachedSurvivor,
                )
              ) {
                this.reconcileCachedState(cachedSurvivor, row);
                await this.refreshVectorMetadataBestEffort(cachedSurvivor, isDeletePending);
                return;
              }
              const coldTrace = this.rowToTrace(row);
              const decoded = blobToEmbedding(row.embedding);
              if (
                coldTrace.isActive &&
                decoded &&
                isUsableEmbedding(decoded) &&
                !isDeletePending() &&
                !this.tombstonedTraceIds.has(survivorId) &&
                !hasDeletedTrace(this.coordinationNamespace, survivorId)
              ) {
                const collection = collectionName(
                  this.config.collectionPrefix,
                  coldTrace.scope,
                  coldTrace.scopeId,
                );
                await this.config.vectorStore.upsert(collection, [
                  {
                    id: coldTrace.id,
                    textContent: coldTrace.content,
                    embedding: decoded,
                    metadata: traceToMetadata(coldTrace, this.persistsAccessState),
                  },
                ]);
              }
            } catch {
              // Best-effort cold vector refresh.
            }
          },
        );
      }
    }
  }

  /**
   * Refreshes a trace's vector-store document metadata without re-embedding when possible.
   * Callers MUST hold `withTraceOperation(this.coordinationNamespace, trace.id, ...)` so an
   * in-flight refresh cannot restore a concurrently deleted document.
   */
  private async refreshVectorMetadataBestEffort(
    trace: MemoryTrace,
    isDeletePending?: () => boolean,
  ): Promise<void> {
    const isCanceledOrDeleted = (): boolean =>
      !trace.isActive ||
      this.traceCache.get(trace.id) !== trace ||
      this.tombstonedTraceIds.has(trace.id) ||
      isTraceDeletePending(this.coordinationNamespace, trace.id) ||
      hasDeletedTrace(this.coordinationNamespace, trace.id) ||
      Boolean(isDeletePending?.());

    if (isCanceledOrDeleted()) return;
    const collection = collectionName(this.config.collectionPrefix, trace.scope, trace.scopeId);
    let embedding = this.embeddingCache.get(trace.id);
    if (!embedding && this.brain) {
      try {
        const row = await this.brain.get<{ embedding: unknown }>(
          `SELECT embedding FROM ${this.brain.tables.memory_traces} WHERE brain_id = ? AND id = ? AND deleted = 0`,
          [this.brain.brainId, trace.id],
        );
        if (isCanceledOrDeleted()) return;
        const decoded = blobToEmbedding(row?.embedding);
        if (decoded && isUsableEmbedding(decoded)) {
          embedding = decoded;
          this.embeddingCache.set(trace.id, decoded);
        }
      } catch {
        // Best-effort lookup.
      }
    }
    if (!embedding && !this.brain) {
      if (typeof this.config.vectorStore.patchPassages === 'function') {
        try {
          if (isCanceledOrDeleted()) return;
          const patched = await this.config.vectorStore.patchPassages(collection, [
            {
              id: trace.id,
              textContent: trace.content,
              metadata: traceToMetadata(trace, this.persistsAccessState),
            },
          ]);
          if (patched.updatedCount > 0) return;
        } catch {
          // Fall through to vector lookup / embed + upsert.
        }
      }
      if (typeof this.config.vectorStore.fetchVectors === 'function') {
        try {
          const fetched = await this.config.vectorStore.fetchVectors(collection, [trace.id], {});
          if (isCanceledOrDeleted()) return;
          const vec = fetched.find((v) => v.id === trace.id)?.embedding;
          if (vec && isUsableEmbedding(vec)) {
            embedding = [...vec];
            this.embeddingCache.set(trace.id, embedding);
          }
        } catch {
          // Fall through to embedText.
        }
      }
      if (!embedding) {
        try {
          const generated = await this.embedText(trace.content);
          if (isCanceledOrDeleted()) return;
          if (generated && isUsableEmbedding(generated)) {
            embedding = generated;
            this.embeddingCache.set(trace.id, generated);
          }
        } catch {
          // Best-effort embedding recovery.
        }
      }
    }
    if (!embedding || !isUsableEmbedding(embedding) || isCanceledOrDeleted()) return;
    try {
      await this.config.vectorStore.upsert(collection, [
        {
          id: trace.id,
          textContent: trace.content,
          embedding,
          metadata: traceToMetadata(trace, this.persistsAccessState),
        },
      ]);
    } catch {
      // Best-effort vector refresh.
    }
  }

  /** Tells the listeners whether the store serves `trace` as its cache now holds it. */
  private notifyServing(trace: MemoryTrace): void {
    this.notify(
      trace.isActive && !this.tombstonedTraceIds.has(trace.id)
        ? { kind: 'filed', trace }
        : { kind: 'removed', traceId: trace.id },
    );
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('MemoryStore: operation attempted after dispose');
    }
  }

  private beginOperation(): void {
    this.assertNotDisposed();
    this.brainAttachmentLocked = true;
  }

  private markDeletedLocally(traceId: string, authoritative = true): void {
    // Passive sibling coordination is still resource-specific state. Once it
    // arrives, this store cannot safely migrate that state to another Brain.
    this.brainAttachmentLocked = true;
    this.tombstonedTraceIds.add(traceId);
    if (authoritative) this.authoritativeTombstoneIds.add(traceId);
    this.embeddingCache.delete(traceId);
    const trace = this.traceCache.get(traceId);
    if (trace) {
      trace.isActive = false;
      trace.updatedAt = Date.now();
    }
    this.notify({ kind: 'removed', traceId });
    for (const listener of this.hardDeleteListeners) {
      try {
        listener(traceId);
      } catch {
        // A listener never breaks tombstone propagation.
      }
    }
  }

  private async evictDeletedLocally(
    traceId: string,
    fallback?: MemoryTrace,
  ): Promise<boolean> {
    this.markDeletedLocally(traceId, false);
    const trace = this.traceCache.get(traceId) ?? fallback;
    this.embeddingCache.delete(traceId);
    if (!trace) return true;

    const collection = collectionName(
      this.config.collectionPrefix,
      trace.scope,
      trace.scopeId,
    );
    try {
      const result = await this.config.vectorStore.delete(collection, [traceId]);
      return (result.failedCount ?? 0) === 0;
    } catch {
      return false;
    }
  }

  /**
   * Keeps of a trace deleted for good only where it was filed ({@link withoutWords}). A trace revived since, which is
   * active again and no longer tombstoned, keeps what it holds.
   */
  private forgetDeletedLocally(traceId: string): void {
    if (!this.tombstonedTraceIds.has(traceId)) return;
    for (const listener of this.hardDeleteListeners) {
      try {
        listener(traceId);
      } catch {
        // A listener never breaks hard-delete cleanup.
      }
    }
    const trace = this.traceCache.get(traceId);
    if (trace?.isActive) return;
    this.embeddingCache.delete(traceId);
    if (trace) this.cacheTrace(withoutWords(trace));
  }

  private async reviveLocally(
    trace: MemoryTrace,
    embedding: number[],
    source: boolean,
  ): Promise<boolean> {
    this.brainAttachmentLocked = true;
    // A store of the mind's rows never takes another writer's trace into its cache: a revival of one clears the
    // tombstone a sibling's delete left here, and files nothing.
    if (!source && this.mindRowsOnly && !isMindFiling(trace.filing)) {
      this.tombstonedTraceIds.delete(trace.id);
      this.authoritativeTombstoneIds.delete(trace.id);
      return true;
    }
    if (source) {
      const cached = this.traceCache.get(trace.id);
      if (cached) cached.isActive = true;
      this.tombstonedTraceIds.delete(trace.id);
      this.authoritativeTombstoneIds.delete(trace.id);
      if (cached) this.notify({ kind: 'filed', trace: cached });
      return true;
    }

    const collection = collectionName(
      this.config.collectionPrefix,
      trace.scope,
      trace.scopeId,
    );
    try {
      const result = await this.config.vectorStore.upsert(collection, [{
        id: trace.id,
        textContent: trace.content,
        embedding,
        metadata: traceToMetadata(trace, this.persistsAccessState),
      }]);
      if ((result?.failedCount ?? 0) > 0) return false;
      const revivedTrace: MemoryTrace = {
        ...trace,
        entities: [...trace.entities],
        tags: [...trace.tags],
        provenance: { ...trace.provenance },
        emotionalContext: { ...trace.emotionalContext },
        associatedTraceIds: [...trace.associatedTraceIds],
      };
      const synced = syncedDecayStates.get(trace);
      if (synced) syncedDecayStates.set(revivedTrace, synced);
      this.tombstonedTraceIds.delete(trace.id);
      this.authoritativeTombstoneIds.delete(trace.id);
      this.cacheTrace(revivedTrace);
      this.embeddingCache.set(trace.id, [...embedding]);
      this.registerScope(trace.scope, trace.scopeId);
      return true;
    } catch {
      // Keep the sibling tombstone when its vector index cannot be revived.
      return false;
    }
  }

  private async getDurableTraceRows(
    traceIds: string[],
    brain: import('./Brain.js').Brain | null = this.brain,
  ): Promise<{ ok: boolean; rows: Map<string, MemoryTraceRow> }> {
    const rowsById = new Map<string, MemoryTraceRow>();
    if (!brain || traceIds.length === 0) return { ok: true, rows: rowsById };

    try {
      const uniqueIds = [...new Set(traceIds)];
      for (let offset = 0; offset < uniqueIds.length; offset += 400) {
        const chunk = uniqueIds.slice(offset, offset + 400);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = await brain.all<MemoryTraceRow>(
          `SELECT id, type, scope, content, embedding, strength, created_at,
                  last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id
             FROM ${brain.tables.memory_traces}
            WHERE brain_id = ? AND id IN (${placeholders})`,
          [brain.brainId, ...chunk],
        );
        for (const row of rows) rowsById.set(row.id, row);
      }
      return { ok: true, rows: rowsById };
    } catch {
      return { ok: false, rows: new Map() };
    }
  }

  /**
   * Reads the columns that decide whether a trace's Brain row is live and where it is filed: `deleted`, `scope`,
   * `scope_id`, and `metadata` (for a row with no scope id, and for {@link isMindRow}). Graph activation validates the
   * traces of every edge it walks with this read, so it skips the content and embedding columns
   * {@link getDurableTraceRows} reads.
   */
  private async getTraceValidationRows(
    traceIds: string[],
    brain: import('./Brain.js').Brain | null = this.brain,
  ): Promise<{ ok: boolean; rows: Map<string, Pick<MemoryTraceRow, 'id' | 'scope' | 'scope_id' | 'metadata' | 'deleted'>> }> {
    const rowsById = new Map<string, Pick<MemoryTraceRow, 'id' | 'scope' | 'scope_id' | 'metadata' | 'deleted'>>();
    if (!brain || traceIds.length === 0) return { ok: true, rows: rowsById };

    try {
      const uniqueIds = [...new Set(traceIds)];
      for (let offset = 0; offset < uniqueIds.length; offset += 400) {
        const chunk = uniqueIds.slice(offset, offset + 400);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = await brain.all<Pick<MemoryTraceRow, 'id' | 'scope' | 'scope_id' | 'metadata' | 'deleted'>>(
          `SELECT id, scope, scope_id, metadata, deleted
             FROM ${brain.tables.memory_traces}
            WHERE brain_id = ? AND id IN (${placeholders})`,
          [brain.brainId, ...chunk],
        );
        for (const row of rows) rowsById.set(row.id, row);
      }
      return { ok: true, rows: rowsById };
    } catch {
      return { ok: false, rows: new Map() };
    }
  }

  /**
   * Checks traces against their Brain rows: a trace whose row is gone or deleted is fenced in every store on the
   * backing resource, and one whose row shows it revived is revived.
   *
   * @returns Whether the rows could be read, and the rows read, by trace id.
   */
  private recordLocalTraceMutation(trace?: MemoryTrace): void {
    const coordinator = getNamespaceCoordinator(this.coordinationNamespace);
    coordinator.metadataEpoch += 1;
    if (trace) {
      this.localMutationEpoch.set(trace, coordinator.metadataEpoch);
    }
  }

  private async reconcileDurableTraceStates(
    traceIds: string[],
    namespace: object,
    brain: import('./Brain.js').Brain | null,
  ): Promise<DurableTraceStates> {
    if (!brain || traceIds.length === 0) return { ok: true, rows: new Map(), isRowFresh: () => true };

    const coordinator = getNamespaceCoordinator(namespace);
    const epochAtStart = coordinator.metadataEpoch;
    const uniqueTraceIds = [...new Set(traceIds)];
    const inFlightAtStart = new Set(
      uniqueTraceIds.filter((id) => (coordinator.operations.get(id)?.pending ?? 0) > 0),
    );
    const initial = await this.getDurableTraceRows(uniqueTraceIds, brain);
    if (!initial.ok) return { ok: false, rows: new Map() };

    let validationAvailable = true;
    const stateChanges = new Set<string>();
    for (const traceId of uniqueTraceIds) {
      const row = initial.rows.get(traceId);
      if (!row || row.deleted === 1 || hasDeletedTrace(namespace, traceId)) {
        stateChanges.add(traceId);
      }
    }
    await Promise.all(
      [...stateChanges].map((traceId) =>
        withTraceOperation(
          namespace,
          traceId,
          'normal',
          async ({ blockedByDelete }) => {
            if (blockedByDelete) return;
            // Asked before the read: a delete still open here may commit while the row it left live is on its way.
            const deleteOpen = hasAuthoritativeDelete(namespace, traceId);
            const confirmed = await this.getDurableTraceRows([traceId], brain);
            if (!confirmed.ok) {
              validationAvailable = false;
              return;
            }
            const row = confirmed.rows.get(traceId);
            if (!row) {
              // Once a Brain is attached, provider-only documents are
              // unvalidated. Re-read while holding the per-trace queue before
              // fencing so a concurrent store cannot publish its durable row
              // between validation and this local tombstone.
              markTraceDeleted(namespace, traceId, false);
              return;
            }

            const trace = this.rowToTrace(row);
            if (row.deleted === 1) {
              markTraceDeleted(namespace, row.id, false);
              confirmDelete(namespace, row.id, brain);
              // Cross-process validation is deliberately non-destructive.
              // A concurrent revival can write its new vector before its
              // active SQL row; deleting here based on the older tombstone
              // would erase that fresh vector. Explicit softDelete/retry owns
              // provider cleanup, while this durable fence blocks recall.
              return;
            }

            if (
              deleteOpen ||
              !hasDeletedTrace(namespace, row.id) ||
              hasAuthoritativeDelete(namespace, row.id)
            ) {
              return;
            }
            const embedding = blobToEmbedding(row.embedding);
            if (!embedding || !isUsableEmbedding(embedding)) return;
            await reviveTrace(
              namespace,
              trace,
              embedding,
              this.coordinationTarget,
              false,
            );
          },
        ),
      ),
    );
    const isRowFresh = (traceId: string, trace?: MemoryTrace): boolean => {
      if (inFlightAtStart.has(traceId)) return false;
      if ((coordinator.operations.get(traceId)?.pending ?? 0) > 0) return false;
      if (coordinator.metadataEpoch === epochAtStart) return true;
      return trace !== undefined && (this.localMutationEpoch.get(trace) ?? 0) <= epochAtStart;
    };
    return { ok: validationAvailable, rows: initial.rows, isRowFresh };
  }

  /**
   * Return the subset of cached trace IDs that remain recallable after a
   * fail-closed durable-state check. Used by non-vector recall paths such as
   * graph association injection so a tombstone cannot bypass vector filters.
   * A trace whose Brain row a move filed under another scope id than the one
   * this store holds it under is not recallable until the store follows it.
   *
   * @param traceIds - The candidate trace IDs.
   * @param scopes - When given and non-empty, only traces filed under one of
   *   these scopes are recallable, as in {@link query}: a graph association
   *   never brings in a trace of a scope the caller does not read.
   */
  async filterRecallableTraceIds(
    traceIds: string[],
    scopes?: ReadonlyArray<{ scope: MemoryScope; scopeId: string }>,
    options?: { includeSuperseded?: boolean },
  ): Promise<Set<string>> {
    this.beginOperation();
    const uniqueIds = [...new Set(traceIds)];
    const durable = await this.reconcileDurableTraceStates(
      uniqueIds,
      this.coordinationNamespace,
      this.brain,
    );
    if (!durable.ok) return new Set();
    const readable = scopes?.length
      ? new Set(scopes.map(({ scope, scopeId }) => scopeKey(scope, scopeId)))
      : null;
    const includeSuperseded = options?.includeSuperseded === true;
    return new Set(
      uniqueIds.filter((traceId) => {
        const trace = this.traceCache.get(traceId);
        const row = durable.rows.get(traceId);
        let durableSupersededBy: string | undefined;
        if (row && Number(row.deleted ?? 0) === 0) {
          durableSupersededBy = parseSupersessionMetadata(parseTraceMetadata(row.metadata)).supersededBy;
          if (trace && (!durable.isRowFresh || durable.isRowFresh(traceId, trace))) {
            this.reconcileCachedState(trace, row);
          }
        }
        return Boolean(
          trace?.isActive &&
          (includeSuperseded || (!trace.supersededBy && !durableSupersededBy)) &&
          !this.tombstonedTraceIds.has(traceId) &&
          !isTraceDeletePending(this.coordinationNamespace, traceId) &&
          !(row && rowFiledElsewhere(row, trace.scope, trace.scopeId)) &&
          (!readable || readable.has(scopeKey(trace.scope, trace.scopeId))),
        );
      }),
    );
  }

  /**
   * Scores traces the vector query did not return, for a recall pool that holds them beside the ones it did: the
   * six-signal composite the query ranks by, with similarity and graph activation 0, under this store's decay
   * settings. It is the trace's `retrievalScore`, so a candidate found by its words or its age alone carries its
   * strength, recency, mood congruence and importance, never a rank-fusion score. Returned in the order
   * given; nothing is recorded, written or embedded.
   *
   * @param traces - The traces, as the store loaded them.
   * @param currentMood - The current mood, for the mood-congruence signal.
   * @param options - The turn's `neutralMood` and `scoringWeights`, and its clock (`now`, default `Date.now()`).
   */
  scoreForRecall(
    traces: readonly MemoryTrace[],
    currentMood: PADState,
    options: Pick<CognitiveRetrievalOptions, 'neutralMood' | 'scoringWeights' | 'relationshipSalience'> & { now?: number } = {},
  ): ScoredMemoryTrace[] {
    if (traces.length === 0) return [];
    const context: ScoringContext = {
      currentMood,
      now: options.now ?? Date.now(),
      neutralMood: options.neutralMood,
      decayConfig: this.decay,
      weights: options.scoringWeights ? { ...DEFAULT_SCORING_WEIGHTS, ...options.scoringWeights } : undefined,
      relationshipSalience: options.relationshipSalience,
    };
    const byId = new Map(
      scoreAndRankTraces(
        traces.map((trace) => ({ trace, vectorSimilarity: 0, graphActivation: 0 })),
        context,
      ).map((scored) => [scored.id, scored]),
    );
    return traces.flatMap((trace) => {
      const scored = byId.get(trace.id);
      return scored ? [scored] : [];
    });
  }

  /**
   * The traces with these ids, for a recall leg that found them outside the vector index (the Brain's full-text index,
   * its newest rows). Without a Brain they come from the cache. With one, every id is checked against its row first,
   * as a vector query checks its hits: a trace whose row is gone or deleted, by this process or another, is left out
   * (and fenced in every store on the Brain), and a cached trace whose row a move filed under another scope id is left
   * out until this store follows the move.
   *
   * A cached trace whose row holds what this store last wrote or read for it is answered from the cache, with what
   * this process changed on it since (a verification `persistTraceMetadata` kept beside the row, a gist of its
   * words). A row written since with another trust policy or statement (source, time, confidence, verification
   * count) gives the cached trace its policy (none, when the row holds none) and provenance; a row written since with other words, type or creation
   * time (stored again, or edited by `memory_update`) is returned as the row holds it, those and its trust together,
   * for this call only, and the cached copy keeps what it held. Such a row is read again inside the trace's turn before it is used, so a
   * `store()` of this process that wrote a newer row after the first read keeps what it wrote.
   *
   * A durable quarantine rules out a stale, unmarked cache entry. Marked episodes remain available for ordinary
   * recall, with their markers intact so callers that require evidence can exclude them.
   *
   * A live row with a usable embedding is filed in the cache and the vector index as the store's hydration files
   * one; a row without one is returned for this call only and not cached, since the store holds no vector for it,
   * and is read again when a delete or a move ran after the first read (a `store()` of the same id that ran first
   * answers with the trace it filed). A trace that is inactive, tombstoned or delete-pending is left out, and so is
   * one a delete reached while this call waited on a later id.
   *
   * Never throws: when the Brain cannot be read, no trace is returned and `unread` counts the ids.
   *
   * @param traceIds - The ids, in any order; repeats are read once.
   * @returns The traces found, by id, and how many ids a failed read left out.
   */
  async loadTracesForRecall(
    traceIds: readonly string[],
    options?: { scopes?: ReadonlyArray<{ scope: MemoryScope; scopeId: string }> },
  ): Promise<{ traces: Map<string, MemoryTrace>; unread: number }> {
    this.beginOperation();
    const namespace = this.coordinationNamespace;
    const brain = this.brain;
    const ids = [...new Set(traceIds)];
    const traces = new Map<string, MemoryTrace>();
    const served = (id: string): MemoryTrace | undefined => {
      if (this.tombstonedTraceIds.has(id) || isTraceDeletePending(namespace, id) || hasDeletedTrace(namespace, id)) {
        return undefined;
      }
      const trace = this.traceCache.get(id);
      return trace?.isActive ? trace : undefined;
    };
    if (!brain) {
      const missingIds: string[] = [];
      for (const id of ids) {
        const trace = served(id);
        if (trace) {
          traces.set(id, trace);
        } else if (
          !this.traceCache.has(id) &&
          !this.tombstonedTraceIds.has(id) &&
          !isTraceDeletePending(namespace, id) &&
          !hasDeletedTrace(namespace, id)
        ) {
          missingIds.push(id);
        }
      }
      if (missingIds.length === 0) {
        return { traces, unread: 0 };
      }
      const unread = await this.loadColdVectorTracesById(
        missingIds,
        options?.scopes,
        namespace,
        served,
        traces,
      );
      return { traces, unread };
    }
    if (ids.length === 0) return { traces, unread: 0 };

    const epochs = hydrationEpochs(namespace);
    // The rows decide, as they do for a vector query's hits: a delete or a move another process made reaches no cache.
    const durable = await this.reconcileDurableTraceStates(ids, namespace, brain);
    if (!durable.ok) return { traces, unread: ids.length };
    const uncached: MemoryTraceRow[] = [];
    const copiedRowIds = new Set<string>();
    const refilesAtRecord = new Map<string, number>();
    // Neither tag-only nor premise-only updates change the trust fields compared by rowChangedSince.
    const missingHold = (row: MemoryTraceRow, trace: MemoryTrace) =>
      isQuarantinedFromSemanticPromotion(row) && !isQuarantinedFromSemanticPromotion(trace);
    const recordTrace = (row: MemoryTraceRow, trace: MemoryTrace, isCopiedSnapshot: boolean, refileEpoch: number): void => {
      if (missingHold(row, trace)) return;
      const { id } = row;
      traces.set(id, trace);
      refilesAtRecord.set(id, refileEpoch);
      if (isCopiedSnapshot) copiedRowIds.add(id);
      else copiedRowIds.delete(id);
    };
    let unread = 0;
    const mindOnly = this.mindRowsOnly;
    for (const id of ids) {
      const row = durable.rows.get(id);
      if (!row || Number(row.deleted ?? 0) !== 0) continue;
      // A store of the mind's rows reads no other row.
      if (mindOnly && !isMindRow(row)) continue;
      const cached = served(id);
      if (cached) {
        if (rowFiledElsewhere(row, cached.scope, cached.scopeId)) continue;
        // A row that holds what this store last wrote or read for the trace was not written since: the cached trace,
        // with what this process changed on it, stands. A row written since with another policy or statement is the
        // trace's now, so neither a confidence nor a verification of the earlier copy carries over.
        if (!this.rowChangedSince(cached, row)) {
          recordTrace(row, cached, false, epochs.refiles);
          continue;
        }
        // The row was read outside the trace's turn, so a store() of this process may have written a newer row and
        // filed its trace since. Inside the turn, behind any store() in flight, the row is read again and the trace
        // the cache holds then takes what that row holds.
        try {
          await withTraceOperation(namespace, id, 'normal', async ({ blockedByDelete }) => {
            if (blockedByDelete) return;
            const beforeGetRefiles = hydrationEpochs(namespace).refiles;
            const current = await brain.get<MemoryTraceRow>(liveTraceRowSql(this.tables.memory_traces), [brain.brainId, id]);
            const trace = served(id);
            if (!current || !trace || rowFiledElsewhere(current, trace.scope, trace.scopeId)) return;
            if (mindOnly && !isMindRow(current)) return;
            if (!this.rowChangedSince(trace, current)) {
              recordTrace(current, trace, false, beforeGetRefiles);
              return;
            }
            if (!sameRowFields(rowFieldsOf(current), this.rowSeen.get(trace) ?? trace)) {
              // Written again with other words, type or creation time (stored again, or edited by `memory_update`):
              // the row's fields and its trust go together, for this call only, so the gate reads what the leg's query
              // selected. The cached copy and its vector hold what this store wrote or read, with the trust it came with.
              recordTrace(current, this.rowToTrace(current), true, beforeGetRefiles);
              return;
            }
            // A durable tag or premiseGuard quarantine added since this episode was cached rules out the stale
            // unmarked cache entry for this recall load; scope reconciliation updates the cached copy later.
            if (missingHold(current, trace)) return;
            const prevSeen = this.rowSeen.get(trace);
            const statement = rowStatementOf(current);
            // The row replaces the old policy. A hold still restricts even a row with no policy.
            if (statement.policy) trace.policy = { ...statement.policy };
            else delete trace.policy;
            this.applyDurableStructuredData(
              trace,
              current,
              prevSeen ?? trace,
              prevSeen?.structuredDataDigest,
            );
            if (statement.provenance) trace.provenance = { ...statement.provenance };
            const currentMeta = parseTraceMetadata(current.metadata);
            applySupersessionFieldsToTrace(trace, parseSupersessionMetadata(currentMeta));
            this.indexSupersessionLinks(trace);
            this.rowSeen.set(
              trace,
              seenRowOf(
                rowFieldsOf(current),
                statement,
                supersessionDigestOfRow(current),
                structuredDataDigestOfRow(current),
              ),
            );
            recordTrace(current, trace, false, beforeGetRefiles);
          });
        } catch {
          unread += 1;
        }
        continue;
      }
      if (!this.traceCache.has(id) && !this.tombstonedTraceIds.has(id)) uncached.push(row);
    }
    const withVector = uncached.filter((row) => {
      const embedding = blobToEmbedding(row.embedding);
      return embedding != null && isUsableEmbedding(embedding);
    });
    try {
      await this.hydrateRows(withVector, brain, namespace, epochs);
    } catch {
      // A row that did not file is read below as one with no vector.
    }
    for (const row of uncached) {
      const filed = served(row.id);
      if (filed) {
        recordTrace(row, filed, false, hydrationEpochs(namespace).refiles);
        continue;
      }
      if (this.traceCache.has(row.id)) continue;
      try {
        await withTraceOperation(namespace, row.id, 'normal', async ({ blockedByDelete }) => {
          if (blockedByDelete || this.tombstonedTraceIds.has(row.id) || hasDeletedTrace(namespace, row.id)) return;
          // A store() of this id that held the turn before this one has filed its own trace and row: that is the trace.
          const stored = served(row.id);
          if (stored) {
            recordTrace(row, stored, false, hydrationEpochs(namespace).refiles);
            return;
          }
          // A delete or a move may have run since the read: the row is read again, as hydration reads one.
          let current: MemoryTraceRow | null = row;
          const now = hydrationEpochs(namespace);
          let snapshotRefiles = epochs.refiles;
          if (now.deletes !== epochs.deletes || now.refiles !== epochs.refiles) {
            snapshotRefiles = now.refiles;
            current = await brain.get<MemoryTraceRow>(liveTraceRowSql(this.tables.memory_traces), [brain.brainId, row.id]);
          }
          if (current && (!mindOnly || isMindRow(current))) {
            recordTrace(current, this.rowToTrace(current), true, snapshotRefiles);
          }
        });
      } catch {
        unread += 1;
      }
    }
    // If a refile ran while this call awaited later IDs in the batch, re-read any affected traces so
    // an uncached row snapshot copied earlier (or a cross-store moved trace) never returns a stale scope.
    const latestRefiles = hydrationEpochs(namespace).refiles;
    const staleRefileIds = [...traces.keys()].filter((id) => refilesAtRecord.get(id) !== latestRefiles);
    if (staleRefileIds.length > 0) {
      const durableAfter = await this.getDurableTraceRows(staleRefileIds, brain);
      for (const id of staleRefileIds) {
        if (!durableAfter.ok) {
          traces.delete(id);
          unread += 1;
          continue;
        }
        const fresh = durableAfter.rows.get(id);
        if (!fresh || Number(fresh.deleted ?? 0) !== 0 || (mindOnly && !isMindRow(fresh))) {
          traces.delete(id);
          continue;
        }
        if (copiedRowIds.has(id)) {
          traces.set(id, this.rowToTrace(fresh));
        } else {
          const existing = traces.get(id);
          if (existing && (rowFiledElsewhere(fresh, existing.scope, existing.scopeId) || missingHold(fresh, existing))) {
            traces.delete(id);
          }
        }
      }
    }
    // A delete that ran while this call waited on a later id: a trace it took is not returned, whether this call read
    // it as the cache's or as its row.
    for (const id of [...traces.keys()]) {
      if (this.tombstonedTraceIds.has(id) || isTraceDeletePending(namespace, id) || hasDeletedTrace(namespace, id)) {
        traces.delete(id);
      }
    }
    return { traces, unread };
  }

  /**
   * Hydrates missing trace IDs directly from scoped vector collections when no Brain is attached
   * (e.g. cold vector-only neighbor expansion after a restart).
   */
  private async loadColdVectorTracesById(
    missingIds: readonly string[],
    hintedScopes: ReadonlyArray<{ scope: MemoryScope; scopeId: string }> | undefined,
    namespace: object,
    served: (id: string) => MemoryTrace | undefined,
    traces: Map<string, MemoryTrace>,
  ): Promise<number> {
    const candidateScopes: Array<{ scope: MemoryScope; scopeId: string }> = [];
    const seenScopeKeys = new Set<string>();
    for (const s of [...(hintedScopes ?? []), ...this.getKnownScopes()]) {
      if (!s.scope || !s.scopeId) continue;
      const key = scopeKey(s.scope, s.scopeId);
      if (!seenScopeKeys.has(key)) {
        seenScopeKeys.add(key);
        candidateScopes.push({ scope: s.scope, scopeId: s.scopeId });
      }
    }
    if (candidateScopes.length === 0) return 0;

    const vectorStore = this.config.vectorStore;
    const remaining = new Set<string>(missingIds);
    let unread = 0;

    const ingestVectorDocs = (
      docs: readonly RetrievedVectorDocument[],
      scope: MemoryScope,
      scopeId: string,
      hydratedWithoutVector: Map<string, MemoryTrace>,
    ): void => {
      for (const doc of docs) {
        if (!remaining.has(doc.id)) continue;
        if (
          this.tombstonedTraceIds.has(doc.id) ||
          isTraceDeletePending(namespace, doc.id) ||
          hasDeletedTrace(namespace, doc.id)
        ) {
          remaining.delete(doc.id);
          continue;
        }
        if (
          !doc.metadata ||
          !this.readsDocument(undefined, undefined, doc.metadata as Record<string, unknown>)
        ) {
          continue;
        }
        const hydrated: MemoryTrace = {
          ...this.traceFromVectorDocument(doc),
          scope,
          scopeId,
        };
        this.applyDurableQuarantine(hydrated);
        if (!hydrated.isActive || filedElsewhere(hydrated, scope, scopeId)) {
          remaining.delete(doc.id);
          continue;
        }
        if (!this.traceCache.has(doc.id)) {
          syncedDecayStates.set(hydrated, decayStateOf(hydrated));
          this.cacheTrace(hydrated);
          this.registerScope(scope, scopeId);
        }
        const live = served(doc.id);
        if (live) {
          traces.set(doc.id, live);
          if (live === hydrated && !this.embeddingCache.has(doc.id)) {
            if (isUsableEmbedding(doc.embedding)) {
              this.embeddingCache.set(doc.id, [...doc.embedding]);
            } else {
              hydratedWithoutVector.set(doc.id, hydrated);
            }
          }
        }
        remaining.delete(doc.id);
      }
    };

    for (const { scope, scopeId } of candidateScopes) {
      if (remaining.size === 0) break;
      const collection = collectionName(this.config.collectionPrefix, scope, scopeId);
      let exists: boolean | undefined;
      try {
        exists =
          typeof vectorStore.collectionExists === 'function'
            ? await vectorStore.collectionExists(collection)
            : undefined;
      } catch {
        unread += remaining.size;
        break;
      }
      if (exists === false) continue;

      try {
        const hydratedWithoutVector = new Map<string, MemoryTrace>();
        if (typeof vectorStore.fetchByIds === 'function') {
          const docs = await vectorStore.fetchByIds(collection, [...remaining], {
            includeMetadata: true,
            includeTextContent: true,
          });
          ingestVectorDocs(docs, scope, scopeId, hydratedWithoutVector);
          if (hydratedWithoutVector.size > 0 && typeof vectorStore.fetchVectors === 'function') {
            try {
              const storedVectors = await vectorStore.fetchVectors(
                collection,
                [...hydratedWithoutVector.keys()],
                {},
              );
              for (const entry of storedVectors) {
                const expectedTrace = hydratedWithoutVector.get(entry.id);
                const meta = isJsonObject(entry.metadata) ? entry.metadata : undefined;
                const versionMatches =
                  (!meta ||
                    ((meta.createdAt === undefined ||
                      Number(meta.createdAt) === expectedTrace?.createdAt) &&
                      (meta.type === undefined || meta.type === expectedTrace?.type)));
                if (
                  expectedTrace &&
                  versionMatches &&
                  this.traceCache.get(entry.id) === expectedTrace &&
                  expectedTrace.isActive &&
                  !this.embeddingCache.has(entry.id) &&
                  isUsableEmbedding(entry.embedding) &&
                  !this.tombstonedTraceIds.has(entry.id) &&
                  !isTraceDeletePending(namespace, entry.id) &&
                  !hasDeletedTrace(namespace, entry.id)
                ) {
                  this.embeddingCache.set(entry.id, [...entry.embedding]);
                }
              }
            } catch {
              // Best-effort cold vector hydration.
            }
          }
        } else if (typeof vectorStore.scanByMetadata === 'function') {
          const cursors = new Set<string>();
          let cursor: string | undefined;
          for (let page = 0; page < 20 && remaining.size > 0; page++) {
            const scanned = await vectorStore.scanByMetadata(collection, {
              limit: SCOPE_DELETE_PAGE_SIZE,
              includeEmbedding: true,
              includeMetadata: true,
              includeTextContent: true,
              ...(cursor !== undefined ? { cursor } : {}),
            });
            ingestVectorDocs(scanned.documents, scope, scopeId, hydratedWithoutVector);
            if (
              scanned.nextCursor === undefined ||
              scanned.documents.length === 0 ||
              cursors.has(scanned.nextCursor)
            ) {
              break;
            }
            cursor = scanned.nextCursor;
            cursors.add(cursor);
          }
        } else {
          const queried = await vectorStore.query(collection, await this.zeroQueryVector(), {
            topK: SCOPE_DELETE_PAGE_SIZE,
            includeEmbedding: true,
            includeMetadata: true,
            includeTextContent: true,
          });
          ingestVectorDocs(queried.documents, scope, scopeId, hydratedWithoutVector);
        }
      } catch {
        if (exists === true) {
          unread += remaining.size;
          break;
        }
      }
    }

    for (const id of [...traces.keys()]) {
      if (
        this.tombstonedTraceIds.has(id) ||
        isTraceDeletePending(namespace, id) ||
        hasDeletedTrace(namespace, id)
      ) {
        traces.delete(id);
      }
    }
    return unread;
  }

  /**
   * Whether a trace's row was written since this store last wrote or read it: its words, type, creation time, trust
   * policy or statement differ from what the store saw. What this process changed on the cached trace alone (a
   * verification it persisted, a gist of its words) does not count. A trace this store never saw a row for is
   * compared as it is, a policy the row no longer holds included.
   */
  private rowChangedSince(trace: MemoryTrace, row: MemoryTraceRow): boolean {
    const now = seenRowOf(
      rowFieldsOf(row),
      rowStatementOf(row),
      supersessionDigestOfRow(row),
      structuredDataDigestOfRow(row),
    );
    const seen = this.rowSeen.get(trace);
    if (seen) return !sameSeenRow(seen, now);
    // A trace filed here from another store's write (a sibling's revival): its row held what it holds now, so a row
    // that names another policy or statement, other fields, or no policy where the trace has one was written since.
    return (
      rowRestatesTrace(now, trace) ||
      !sameRowFields(now, trace) ||
      (!now.policy && Boolean(trace.policy)) ||
      now.supersessionDigest !== supersessionDigestOfTrace(trace) ||
      now.structuredDataDigest !== structuredDataDigestOfTrace(trace)
    );
  }

  /**
   * Hydrate the in-memory vector store + scope registry from the attached
   * Brain on first use. The Brain is the durable backing store, but the vector
   * index is per-instance and starts cold — without this, a host that opens a
   * fresh MemoryStore per request (e.g. wilds' per-request companion facade)
   * queries an empty index and recall returns nothing even though the Brain
   * holds the user's full history. Runs at most once per instance and is
   * best-effort: a SQL/schema error must never break the query path.
   */
  private ensureHydratedFromBrain(): Promise<void> {
    // `hydration: 'scopes'`: a scope loads when a caller asks for it, and the brain's newest rows never do.
    if (!this.brain || this.config.hydration === 'scopes') return Promise.resolve();
    // Single-flight, not a boolean latch. The old flag was set before the
    // first await, so a second query arriving while the first was still
    // loading rows skipped this guard, searched a still-empty index, and
    // silently recalled nothing (on a host that reuses one store across
    // concurrent readers, that surfaced as a companion "forgetting"
    // everything on the first turn after its facade was rebuilt). Every
    // caller now awaits the SAME load. The promise stays settled after a
    // failure on purpose: hydration is best-effort and must not retry on
    // every query.
    if (!this.brainHydration) {
      this.brainHydration = this.hydrateFromBrain();
    }
    return this.brainHydration;
  }

  /** The one hydration pass behind {@link MemoryStore.ensureHydratedFromBrain}. */
  private async hydrateFromBrain(): Promise<void> {
    const brain = this.brain;
    if (!brain) return;
    const namespace = this.coordinationNamespace;
    const epochs = hydrationEpochs(namespace);
    try {
      // Bound the per-instance load: a fresh facade (and on request-scoped
      // hosts, every request) hydrates, so we cap at the most-recent traces to
      // keep the SQL read + vector upserts bounded for very long-lived scopes.
      // A process-level facade cache (so hydration runs once, not per request)
      // is the follow-up optimisation; the cap keeps the un-cached path safe.
      // `scope_id` too: a row whose metadata names no scope id loads under the column's (`rowToTrace`).
      const filed = this.rowsCondition('metadata');
      const rows = await brain.all<MemoryTraceRow>(
        `SELECT id, type, scope, content, embedding, strength, created_at,
                last_accessed, retrieval_count, tags, emotions, metadata, scope_id
           FROM ${brain.tables.memory_traces}
          WHERE brain_id = ? AND deleted = 0${filed ? ` AND ${filed.sql}` : ''}
          ${hydrationOrder(brain)}
          LIMIT ?`,
        [brain.brainId, ...(filed?.params ?? []), MemoryStore.HYDRATION_LIMIT],
      );
      await this.hydrateRows(rows, brain, namespace, epochs);
    } catch {
      // Best-effort: durable hydration must never throw into recall.
    }
  }

  /**
   * Loads Brain rows into this store's cache and vector index, one trace operation per row, skipping a row a delete
   * blocks, a row already cached and a row with no usable embedding.
   *
   * @param epochs - The namespace's delete and refile counts when the rows were read: a row read before a delete or
   *   a move (`refileScope`) that has since run is read again before it loads, and loads as the Brain holds it then.
   * @returns How many rows it loaded.
   */
  private async hydrateRows(
    rows: MemoryTraceRow[],
    brain: import('./Brain.js').Brain,
    namespace: object,
    epochs: HydrationEpochs,
  ): Promise<number> {
    let loaded = 0;
    // A store of the mind's rows loads a vector of its embedding model's size alone; the others are counted.
    // No wait for any other store, so a load of every row runs as it did.
    const vectorSize = rows.length > 0 && this.mindRowsOnly ? await this.loadableVectorSize() : undefined;
    let unfit = 0;
    for (const bulkRow of rows) {
      const traceId = bulkRow.id;
      await withTraceOperation(
        namespace,
        traceId,
        'normal',
        async ({ blockedByDelete, isDeletePending }) => {
          if (
            blockedByDelete ||
            this.tombstonedTraceIds.has(traceId) ||
            this.traceCache.has(traceId) ||
            // A store opened during a delete holds no tombstone of it, and reads the row as live until it commits.
            hasAuthoritativeDelete(namespace, traceId)
          ) {
            return;
          }

          // A delete or a move may finish after the bulk SELECT but before this
          // row's operation slot. Read the row again only when one ran: a moved
          // row loads under the scope id it holds now.
          let row = bulkRow;
          const current = hydrationEpochs(namespace);
          if (current.deletes !== epochs.deletes || current.refiles !== epochs.refiles) {
            const fresh = await brain.get<MemoryTraceRow>(
              `SELECT id, type, scope, content, embedding, strength, created_at,
                      last_accessed, retrieval_count, tags, emotions, metadata, scope_id
                 FROM ${brain.tables.memory_traces}
                WHERE brain_id = ? AND id = ? AND deleted = 0`,
              [brain.brainId, traceId],
            );
            if (!fresh) return;
            row = fresh;
          }
          if (this.mindRowsOnly && !isMindRow(row)) return;

          const embedding = blobToEmbedding(row.embedding);
          // Legacy rows persisted without embeddings become recallable once
          // they are mentioned and stored again.
          if (embedding == null || !isUsableEmbedding(embedding)) return;
          // A vector another embedding model made: its row is read by its words, and its text is not embedded again.
          if (vectorSize !== undefined && embedding.length !== vectorSize) {
            unfit += 1;
            return;
          }
          const trace = this.rowToTrace(row);
          if (this.config.enableGraphActivation && trace.entities.length === 0) {
            // Only extract heuristic entities for legacy rows that never stored an `entities` array; preserve an
            // explicitly encoded empty `entities: []` opt-out across restarts. Extract before vector upsert and
            // `cacheTrace()` so the vector index, cache listeners, and entity graph all see the same entities.
            const meta = row.metadata ? safeParseJson<Record<string, unknown>>(row.metadata) : undefined;
            if (!Array.isArray(meta?.entities)) {
              trace.entities = extractEntities(trace.content);
            }
          }
          const collection = collectionName(
            this.config.collectionPrefix,
            trace.scope,
            trace.scopeId,
          );
          try {
            const exists = this.config.vectorStore.collectionExists
              ? await this.config.vectorStore.collectionExists(collection)
              : true;
            if (!exists) {
              await this.config.vectorStore.createCollection?.(
                collection,
                this.config.embeddingDimension ?? embedding.length,
                { overwriteIfExists: false },
              );
            }
          } catch {
            // Provider auto-creates the collection or omits existence checks.
          }
          const upsertResult = await this.config.vectorStore.upsert(collection, [
            {
              id: trace.id,
              textContent: trace.content,
              embedding,
              metadata: traceToMetadata(trace, this.persistsAccessState),
            },
          ]);
          if ((upsertResult?.failedCount ?? 0) > 0) return;

          if (isDeletePending() || this.tombstonedTraceIds.has(traceId)) {
            try {
              await this.config.vectorStore.delete(collection, [traceId]);
            } catch {
              // The queued delete retries after this operation releases.
            }
            return;
          }

          this.cacheTrace(trace);
          this.embeddingCache.set(trace.id, embedding);
          this.registerScope(trace.scope, trace.scopeId);
          if (this.config.enableGraphActivation) {
            await this.ingestEntityGraph(trace);
          }
          loaded += 1;
        },
      );
    }
    if (unfit > 0) memoryLog.warn('memory.vectors_unfit', { rows: unfit });
    return loaded;
  }

  /**
   * Reconstruct a MemoryTrace from a durable Brain row (inverse of the store() write-through).
   * With `persistAccessState` on, the stability, access count, reinforcement interval and next
   * reinforcement time come from the row's `metadata.decay` (written by this store or by the
   * `Memory` facade), and any of them it lacks from the store's own defaults.
   */
  private rowToTrace(row: MemoryTraceRow): MemoryTrace {
    const meta = (row.metadata ? safeParseJson<Record<string, any>>(row.metadata) : undefined) ?? {};
    const decay = rowDecayState(meta, this.persistsAccessState);
    const emotions =
      (row.emotions ? safeParseJson<MemoryTrace['emotionalContext']>(row.emotions) : undefined) ?? {
        valence: 0,
        arousal: 0,
        dominance: 0,
        intensity: 0,
        gmiMood: '',
      };
    const tags = (row.tags ? safeParseJson<string[]>(row.tags) : undefined) ?? [];
    const trace = {
      id: row.id,
      type: row.type as MemoryType,
      scope: row.scope as MemoryScope,
      // The metadata's copy, else the `scope_id` column, for a row whose metadata names none.
      scopeId: typeof meta.scopeId === 'string' ? meta.scopeId : typeof row.scope_id === 'string' ? row.scope_id : '',
      content: row.content,
      entities: Array.isArray(meta.entities) ? (meta.entities as string[]) : [],
      tags,
      provenance: meta.provenance ?? {
        sourceType: 'system',
        sourceTimestamp: row.created_at,
        confidence: 0.5,
        verificationCount: 0,
      },
      emotionalContext: emotions,
      encodingStrength: row.strength,
      stability: decay.stability,
      retrievalCount: Number(row.retrieval_count ?? 0),
      lastAccessedAt: Number(row.last_accessed ?? row.created_at),
      accessCount: decay.accessCount,
      reinforcementInterval: decay.reinforcementInterval,
      ...(decay.nextReinforcementAt !== undefined
        ? { nextReinforcementAt: decay.nextReinforcementAt }
        : {}),
      associatedTraceIds: Array.isArray(meta.associatedTraceIds) ? (meta.associatedTraceIds as string[]) : [],
      createdAt: Number(row.created_at),
      updatedAt: Number(row.created_at),
      isActive: true,
      importance: typeof meta.importance === 'number' ? meta.importance : undefined,
      structuredData: meta.structuredData,
      ...(typeof meta.turnUserId === 'string' && meta.turnUserId ? { turnUserId: meta.turnUserId } : {}),
      ...(isTrustPolicy(meta.policy) ? { policy: meta.policy } : {}),
    } as MemoryTrace;
    const filing = filingInMetadata(meta);
    if (filing) trace.filing = filing;
    this.applyDurableQuarantine(trace, row);
    applySupersessionFieldsToTrace(trace, parseSupersessionMetadata(meta));
    this.indexSupersessionLinks(trace);
    syncedDecayStates.set(trace, decay);
    this.rowSeen.set(
      trace,
      seenRowOf(
        rowFieldsOf(row),
        rowStatementOf(row),
        supersessionDigestOfTrace(trace),
        structuredDataDigestOfTrace(trace),
      ),
    );
    return trace;
  }

  // =========================================================================
  // Store
  // =========================================================================

  /**
   * The vector held for `text` ({@link holdPreparedEmbedding}), if any.
   *
   * @internal
   */
  preparedEmbeddingOf(text: string): number[] | undefined {
    return this.preparedEmbeddings.get(text)?.embedding;
  }

  /**
   * Holds `embedding` as the vector of `text` for the stores of that text made until the returned release is called:
   * such a store calls no embedding model. A caller that stores the text inside a guarded write of a PostgreSQL store
   * works the vector out first and holds it here, so no model call is made while the write holds the store's write
   * barrier. An unusable vector (empty) is not held.
   *
   * @internal
   */
  holdPreparedEmbedding(text: string, embedding: number[] | undefined): () => void {
    if (!isUsableEmbedding(embedding)) return () => undefined;
    const entry = this.preparedEmbeddings.get(text) ?? { embedding, holds: 0 };
    entry.holds += 1;
    this.preparedEmbeddings.set(text, entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--entry.holds <= 0 && this.preparedEmbeddings.get(text) === entry) this.preparedEmbeddings.delete(text);
    };
  }

  /**
   * Store a new memory trace: embed content, upsert into vector store,
   * and record as episodic memory in the knowledge graph.
   */
  async store(trace: MemoryTrace): Promise<void> {
    this.beginOperation();
    // A store of the mind's rows files the mind's conversation traces alone, each under its subject's key, so nothing
    // a person said is filed in a scope another person's turn reads.
    const refused = this.mindRowsOnly ? mindFilingRefusal(trace.scope, trace.scopeId, trace.filing) : undefined;
    if (refused) throw new Error(`MemoryStore.store: ${refused}`);
    const namespace = this.coordinationNamespace;
    const brain = this.brain;
    await withTraceOperation(
      namespace,
      trace.id,
      'normal',
      async ({ blockedByDelete, isDeletePending }) => {
        if (blockedByDelete) {
          throw new Error('MemoryStore.store: trace deletion is already in progress');
        }
        const embedding = await this.storeWithTraceLock(trace, brain, namespace);
        if (!isDeletePending()) {
          await reviveTrace(
            namespace,
            trace,
            embedding,
            this.coordinationTarget,
          );
        }
      },
    );
  }

  /**
   * Store a batch of memory traces under sorted per-trace operation locks with chunked
   * embedding generation, rolled-back per-collection vector upserts on error, atomic
   * Brain row persistence, and targeted batch full-text indexing.
   */
  async storeBatch(traces: readonly MemoryTrace[], options?: StoreBatchOptions): Promise<void> {
    this.beginOperation();
    if (traces.length === 0) return;

    if (this.mindRowsOnly) {
      for (const trace of traces) {
        const refused = mindFilingRefusal(trace.scope, trace.scopeId, trace.filing);
        if (refused) throw new Error(`MemoryStore.storeBatch: ${refused}`);
      }
    }

    const rawBatchSize = options?.batchSize;
    const batchSize =
      typeof rawBatchSize === 'number' && Number.isFinite(rawBatchSize) && rawBatchSize >= 1
        ? Math.floor(rawBatchSize)
        : 64;
    const skipGraphCopy = options?.skipGraphCopy === true;

    // Deduplicate identical trace IDs within the batch (last-write-wins, matching sequential
    // store() semantics and preventing Postgres multi-row ON CONFLICT duplicate-target errors).
    const dedupedById = new Map<string, MemoryTrace>();
    for (const trace of traces) {
      dedupedById.set(trace.id, trace);
    }
    const uniqueTraces = [...dedupedById.values()];

    const namespace = this.coordinationNamespace;
    const brain = this.brain;
    const sortedTraceIds = uniqueTraces
      .map((t) => t.id)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    // Acquire sorted per-trace operation slots BEFORE embedding (matching `store()`), so any
    // concurrent `softDelete(id)` arriving while embeddings generate queues behind this batch,
    // keeps `isDeletePendingFor(id) === true` (blocking revival), and runs immediately after.
    await withBatchTraceOperations(namespace, sortedTraceIds, async (isDeletePendingFor) => {
      // Pre-compute embeddings in chunks of `batchSize` OUTSIDE any SQLite/Postgres transaction,
      // reusing prepared embeddings and deduplicating identical texts across the batch.
      const embeddingByText = new Map<string, number[]>();
      const textsToEmbed: string[] = [];
      const seenMissingTexts = new Set<string>();

      for (const trace of uniqueTraces) {
        if (embeddingByText.has(trace.content)) continue;
        const prepared = this.preparedEmbeddings.get(trace.content)?.embedding;
        if (isUsableEmbedding(prepared)) {
          embeddingByText.set(trace.content, prepared);
        } else if (!seenMissingTexts.has(trace.content)) {
          seenMissingTexts.add(trace.content);
          textsToEmbed.push(trace.content);
        }
      }

      for (let offset = 0; offset < textsToEmbed.length; offset += batchSize) {
        const chunkTexts = textsToEmbed.slice(offset, offset + batchSize);
        const response = await this.config.embeddingManager.generateEmbeddings({
          texts: chunkTexts,
        });
        const returned = response?.embeddings ?? [];
        for (let i = 0; i < chunkTexts.length; i++) {
          const emb = returned[i];
          if (!isUsableEmbedding(emb)) {
            const failingTrace = uniqueTraces.find((t) => t.content === chunkTexts[i]);
            throw new Error(
              `MemoryStore.storeBatch: refusing to persist an empty embedding vector for trace ${failingTrace?.id ?? 'unknown'} ` +
                `(the embedding manager returned no vector for its content); a zero-vector would corrupt recall.`,
            );
          }
          embeddingByText.set(chunkTexts[i], emb);
        }
      }

      // Snapshot pre-existing live vector documents so a later collection or durable-write
      // failure can delete newly inserted vectors and restore overwritten prior documents.
      const priorLiveSnapshots = new Map<string, { collection: string; doc: VectorDocument }>();
      const coldLookupIds: string[] = [];
      for (const trace of uniqueTraces) {
        const prev = this.traceCache.get(trace.id);
        const prevEmb = this.embeddingCache.get(trace.id);
        if (
          prev &&
          prev.isActive &&
          !this.tombstonedTraceIds.has(trace.id) &&
          isUsableEmbedding(prevEmb)
        ) {
          priorLiveSnapshots.set(trace.id, {
            collection: collectionName(this.config.collectionPrefix, prev.scope, prev.scopeId),
            doc: {
              id: prev.id,
              textContent: prev.content,
              embedding: [...prevEmb],
              metadata: traceToMetadata(prev, this.persistsAccessState),
            },
          });
        } else if (
          brain &&
          !this.traceCache.has(trace.id) &&
          !this.tombstonedTraceIds.has(trace.id)
        ) {
          coldLookupIds.push(trace.id);
        }
      }
      if (brain && coldLookupIds.length > 0) {
        try {
          const durablePrior = await this.getDurableTraceRows(coldLookupIds, brain);
          if (durablePrior.ok) {
            for (const [id, row] of durablePrior.rows) {
              if (Number(row.deleted ?? 0) !== 0) continue;
              const decoded = blobToEmbedding(row.embedding);
              if (!decoded || !isUsableEmbedding(decoded)) continue;
              const priorTrace = this.rowToTrace(row);
              priorLiveSnapshots.set(id, {
                collection: collectionName(
                  this.config.collectionPrefix,
                  priorTrace.scope,
                  priorTrace.scopeId,
                ),
                doc: {
                  id: priorTrace.id,
                  textContent: priorTrace.content,
                  embedding: decoded,
                  metadata: traceToMetadata(priorTrace, this.persistsAccessState),
                },
              });
            }
          }
        } catch {
          // Best-effort snapshot for provider rollback.
        }
      }

      const attemptedVectorCollections: Array<{ collection: string; ids: string[] }> = [];
      const rollbackVectorUpserts = async (): Promise<void> => {
        if (attemptedVectorCollections.length === 0) return;
        const touchedIds = new Set<string>();
        for (const { collection, ids } of attemptedVectorCollections) {
          for (const id of ids) touchedIds.add(id);
          const idsToDelete = ids.filter((id) => {
            const prior = priorLiveSnapshots.get(id);
            return !prior || prior.collection !== collection;
          });
          if (idsToDelete.length > 0) {
            try {
              await this.config.vectorStore.delete(collection, idsToDelete);
            } catch {
              // Best-effort provider rollback.
            }
          }
        }
        const restoreByCollection = new Map<string, VectorDocument[]>();
        for (const id of touchedIds) {
          const prior = priorLiveSnapshots.get(id);
          if (!prior) continue;
          let bucket = restoreByCollection.get(prior.collection);
          if (!bucket) {
            bucket = [];
            restoreByCollection.set(prior.collection, bucket);
          }
          bucket.push(prior.doc);
        }
        for (const [collection, restoreDocs] of restoreByCollection) {
          try {
            await this.config.vectorStore.upsert(collection, restoreDocs);
          } catch {
            // Best-effort provider restoration.
          }
        }
      };

      const activeUpdatedAt = Date.now();

      // Group vector documents by collection so each collection is checked and upserted once.
      const docsByCollection = new Map<string, VectorDocument[]>();
      for (const trace of uniqueTraces) {
        const embedding = embeddingByText.get(trace.content)!;
        const activeTrace: MemoryTrace = {
          ...trace,
          isActive: true,
          updatedAt: activeUpdatedAt,
        };
        const collection = collectionName(
          this.config.collectionPrefix,
          trace.scope,
          trace.scopeId,
        );
        let bucket = docsByCollection.get(collection);
        if (!bucket) {
          bucket = [];
          docsByCollection.set(collection, bucket);
        }
        bucket.push({
          id: trace.id,
          textContent: trace.content,
          embedding,
          metadata: traceToMetadata(activeTrace, this.persistsAccessState),
        });
      }

      try {
        for (const [collection, docs] of docsByCollection) {
          try {
            const exists = this.config.vectorStore.collectionExists
              ? await this.config.vectorStore.collectionExists(collection)
              : true;
            if (!exists) {
              await this.config.vectorStore.createCollection?.(
                collection,
                this.config.embeddingDimension ?? docs[0].embedding.length,
                { overwriteIfExists: false },
              );
            }
          } catch {
            // Some providers auto-create collections or do not expose existence checks reliably.
          }

          attemptedVectorCollections.push({
            collection,
            ids: docs.map((d) => d.id),
          });
          const upsertResult = await this.config.vectorStore.upsert(collection, docs);
          if ((upsertResult?.failedCount ?? 0) > 0) {
            throw new Error(
              `MemoryStore.storeBatch: vector provider rejected batch for collection ${collection}; ` +
                `${upsertResult.failedCount} document write failed`,
            );
          }
        }
      } catch (vectorError) {
        await rollbackVectorUpserts();
        throw vectorError;
      }

      if (brain) {
        const orderedTraces = [...uniqueTraces].sort((a, b) =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        );
        const isPg = brain.features.dialect.name === 'postgres';

        const writeAll = async (trx: StorageAdapter): Promise<void> => {
          // Probe previously-held IDs on SQLite so revived rows move to fresh rowids
          // before targeted FTS insertion for only this batch's rows.
          const revivedIds = new Set<string>();
          if (!isPg) {
            for (let offset = 0; offset < orderedTraces.length; offset += 400) {
              const idChunk = orderedTraces.slice(offset, offset + 400).map((t) => t.id);
              const placeholders = idChunk.map(() => '?').join(', ');
              const heldRows = await trx.all<{ id: string }>(
                `SELECT id FROM ${brain.tables.memory_traces} WHERE brain_id = ? AND id IN (${placeholders})`,
                [brain.brainId, ...idChunk],
              );
              for (const row of heldRows) {
                revivedIds.add(row.id);
              }
            }
          }

          const rowPlaceholder = isPg
            ? '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL)'
            : '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)';
          const columnsSql = isPg
            ? 'brain_id, id, type, scope, content, embedding, strength, created_at, last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id, _tsv'
            : 'brain_id, id, type, scope, content, embedding, strength, created_at, last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id';

          for (let offset = 0; offset < orderedTraces.length; offset += STORE_BATCH_SQL_ROW_CHUNK) {
            const chunk = orderedTraces.slice(offset, offset + STORE_BATCH_SQL_ROW_CHUNK);
            const valuesSql = chunk.map(() => rowPlaceholder).join(', ');
            const params: unknown[] = [];

            for (const trace of chunk) {
              const embedding = embeddingByText.get(trace.content)!;
              const storedMetadata: Record<string, unknown> = {
                scopeId: trace.scopeId,
                provenance: trace.provenance,
                entities: trace.entities,
                stability: trace.stability,
                importance: trace.importance,
                associatedTraceIds: trace.associatedTraceIds,
                structuredData: trace.structuredData,
                turnUserId: trace.turnUserId,
                policy: trace.policy,
                ...filingMetadataOf(trace),
              };
              writeSupersessionFieldsToMetadata(storedMetadata, {
                supersededBy: trace.supersededBy,
                supersededAt: trace.supersededAt,
                supersededSlots: trace.supersededSlots,
                supersedes: trace.supersedes,
                supersededSlotLinks: trace.supersededSlotLinks,
                factSlots: trace.factSlots,
              });
              params.push(
                brain.brainId,
                trace.id,
                trace.type,
                trace.scope,
                trace.content,
                embeddingToBlob(embedding),
                trace.encodingStrength,
                trace.createdAt,
                trace.lastAccessedAt,
                trace.retrievalCount,
                JSON.stringify(trace.tags),
                JSON.stringify(trace.emotionalContext),
                JSON.stringify(
                  this.persistsAccessState
                    ? withPersistedDecayState(storedMetadata, decayStateOf(trace))
                    : storedMetadata,
                ),
                trace.scopeId ?? '',
              );
            }

            const result = await trx.run(
              `INSERT INTO ${brain.tables.memory_traces}
                 (${columnsSql})
               VALUES ${valuesSql}
               ON CONFLICT (brain_id, id) DO UPDATE SET
                 type = excluded.type,
                 scope = excluded.scope,
                 content = excluded.content,
                 embedding = excluded.embedding,
                 strength = excluded.strength,
                 created_at = excluded.created_at,
                 last_accessed = excluded.last_accessed,
                 retrieval_count = excluded.retrieval_count,
                 tags = excluded.tags,
                 emotions = excluded.emotions,
                 metadata = excluded.metadata,
                 deleted = 0,
                 scope_id = excluded.scope_id${isPg ? ', _tsv = NULL' : ''}`,
              params,
            );
            if (result.changes === 0) {
              throw new Error('durable write affected no rows');
            }
          }

          if (!isPg) {
            let moveFailed = false;
            if (revivedIds.size > 0) {
              try {
                for (const revivedId of revivedIds) {
                  await trx.run(
                    `UPDATE ${brain.tables.memory_traces}
                        SET rowid = (SELECT max(rowid) + 1 FROM ${brain.tables.memory_traces})
                      WHERE brain_id = ? AND id = ?`,
                    [brain.brainId, revivedId],
                  );
                }
              } catch (moveError) {
                moveFailed = true;
                const reason = moveError instanceof Error ? moveError.message : String(moveError);
                console.warn(
                  `[MemoryStore] revived rowid relocation failed during storeBatch (${reason}); rebuilding full-text index`,
                );
              }
            }

            // Targeted O(batch) SQLite FTS sync for only the rows written in this batch,
            // falling back to a full-table rebuild only if rowid relocation or targeted insert fails.
            try {
              if (moveFailed) {
                const rebuild = brain.fullTextRebuild();
                await trx.run(rebuild.sql, rebuild.params);
              } else {
                for (let offset = 0; offset < orderedTraces.length; offset += 400) {
                  const idChunk = orderedTraces.slice(offset, offset + 400).map((t) => t.id);
                  const placeholders = idChunk.map(() => '?').join(', ');
                  await trx.run(
                    `INSERT INTO ${brain.tables.memory_traces_fts} (rowid, content, tags)
                     SELECT rowid, content, tags
                       FROM ${brain.tables.memory_traces}
                      WHERE brain_id = ? AND id IN (${placeholders})`,
                    [brain.brainId, ...idChunk],
                  );
                }
              }
            } catch (ftsError) {
              const firstMsg = ftsError instanceof Error ? ftsError.message : String(ftsError);
              if (!fullTextIndexMissing(firstMsg, brain.tables.memory_traces_fts)) {
                if (!moveFailed) {
                  try {
                    const rebuild = brain.fullTextRebuild();
                    await trx.run(rebuild.sql, rebuild.params);
                  } catch (rebuildError) {
                    const rebuildMsg =
                      rebuildError instanceof Error ? rebuildError.message : String(rebuildError);
                    if (!fullTextIndexMissing(rebuildMsg, brain.tables.memory_traces_fts)) {
                      console.warn(
                        `[MemoryStore] full-text index batch sync and fallback rebuild failed: ${rebuildMsg}`,
                      );
                    }
                  }
                } else {
                  console.warn(`[MemoryStore] full-text index batch rebuild failed: ${firstMsg}`);
                }
              }
            }
          }
        };

        try {
          const adapter = brain.adapter;
          if (!adapter) {
            await brain.transaction(writeAll);
          } else if (heldBarrier(adapter)) {
            await runInBarrierSavepoint(adapter, writeAll);
          } else {
            const activeTrx = activeTransactionOf(adapter);
            if (activeTrx) {
              await runWithSavepoint(activeTrx, writeAll);
            } else {
              await brain.transaction(writeAll);
            }
          }
        } catch {
          await rollbackVectorUpserts();
          for (const trace of traces) {
            if (!priorLiveSnapshots.has(trace.id)) {
              trace.isActive = false;
              markTraceDeleted(namespace, trace.id, false);
            }
          }
          throw new Error('MemoryStore.storeBatch: durable trace write failed');
        }

        // On Postgres, fill `_tsv` for this batch's rows AFTER the durable transaction commits
        // so a secondary full-text index failure never aborts or rolls back committed rows.
        if (isPg) {
          try {
            const rebuild = brain.fullTextRebuild();
            for (let offset = 0; offset < orderedTraces.length; offset += 400) {
              const idChunk = orderedTraces.slice(offset, offset + 400).map((t) => t.id);
              const placeholders = idChunk.map(() => '?').join(', ');
              await brain.run(
                `${rebuild.sql} AND id IN (${placeholders})`,
                [...rebuild.params, ...idChunk],
              );
            }
          } catch (ftsError) {
            const message = ftsError instanceof Error ? ftsError.message : String(ftsError);
            console.warn(`[MemoryStore] full-text index batch sync failed: ${message}`);
          }
        }

        for (const trace of uniqueTraces) {
          syncedDecayStates.set(trace, decayStateOf(trace));
          this.rowSeen.set(
            trace,
            seenRowOf(
              trace,
              {
                policy: isTrustPolicy(trace.policy) ? trace.policy : undefined,
                provenance: isStoredProvenance(trace.provenance) ? trace.provenance : undefined,
              },
              supersessionDigestOfTrace(trace),
              structuredDataDigestOfTrace(trace),
            ),
          );
          this.recordLocalTraceMutation(trace);
        }
      }

      for (const trace of traces) {
        trace.isActive = !isDeletePendingFor(trace.id);
        trace.updatedAt = activeUpdatedAt;
      }

      for (const trace of uniqueTraces) {
        const embedding = embeddingByText.get(trace.content)!;
        const deletePending = isDeletePendingFor(trace.id);
        if (!skipGraphCopy && !deletePending) {
          await this.recordGraphCopy(trace, embedding);
        }
        if (this.config.enableGraphActivation && !deletePending) {
          await this.ingestEntityGraph(trace);
        }
        this.cacheTrace(trace);
        this.embeddingCache.set(trace.id, embedding);
        this.registerScope(trace.scope, trace.scopeId);
        if (!deletePending) {
          await reviveTrace(
            namespace,
            trace,
            embedding,
            this.coordinationTarget,
          );
        }
      }
    });
  }

  private async storeWithTraceLock(
    trace: MemoryTrace,
    brain: import('./Brain.js').Brain | null,
    namespace: object,
  ): Promise<number[]> {
    // Calling store with an existing ID is the explicit revival operation.
    // Build active metadata without mutating a caller-provided cached
    // tombstone until the vector provider has accepted the write.
    const activeUpdatedAt = Date.now();
    const activeTrace: MemoryTrace = {
      ...trace,
      isActive: true,
      updatedAt: activeUpdatedAt,
    };
    const collection = collectionName(this.config.collectionPrefix, trace.scope, trace.scopeId);

    // The vector worked out before the store began, or generated now.
    const embedding =
      this.preparedEmbeddings.get(trace.content)?.embedding ??
      (await this.config.embeddingManager.generateEmbeddings({ texts: trace.content })).embeddings[0];
    if (!isUsableEmbedding(embedding)) {
      // CR4: the embedding manager failed to embed this content (returned []).
      // Refuse rather than persisting a zero-vector that silently corrupts recall.
      throw new Error(
        `MemoryStore.store: refusing to persist an empty embedding vector for trace ${trace.id} ` +
          `(the embedding manager returned no vector for its content); a zero-vector would corrupt recall.`,
      );
    }

    try {
      const exists = this.config.vectorStore.collectionExists
        ? await this.config.vectorStore.collectionExists(collection)
        : true;
      if (!exists) {
        await this.config.vectorStore.createCollection?.(
          collection,
          this.config.embeddingDimension ?? embedding.length,
          { overwriteIfExists: false },
        );
      }
    } catch {
      // Some providers auto-create collections or do not expose existence checks reliably.
    }

    // Upsert into vector store
    const doc: VectorDocument = {
      id: trace.id,
      textContent: trace.content,
      embedding,
      metadata: traceToMetadata(activeTrace, this.persistsAccessState),
    };

    const upsertResult = await this.config.vectorStore.upsert(collection, [doc]);
    if ((upsertResult?.failedCount ?? 0) > 0) {
      throw new Error(
        `MemoryStore.store: vector provider rejected trace ${trace.id}; ` +
          `${upsertResult.failedCount} document write failed`,
      );
    }

    // The Brain is authoritative whenever attached. Persist before publishing
    // the active trace to caches or secondary graph indexes; otherwise a
    // failed write would look successful locally and then be fenced as a
    // provider-only document on the next durable recall.
    if (brain) {
      // The upsert rewrites a revived row in place, under the rowid its old
      // full-text entry names. Read first whether the row exists, so that a
      // held row alone moves, once its rewrite has committed.
      const revived = brain.features.dialect.name !== 'postgres' && (await traceRowHeld(brain, trace.id));
      try {
        const { dialect } = brain.features;
        // On Postgres the full-text index is the row's `_tsv` column, and the
        // upsert's SET list names only the columns given: without `_tsv`, a
        // revived row would keep its old words. It is written null here and
        // filled by the sync below; an open fills one the sync left null.
        const tsv = dialect.name === 'postgres';
        const insertSql = dialect.insertOrReplace(
          brain.tables.memory_traces,
          ['brain_id', 'id', 'type', 'scope', 'content', 'embedding', 'strength', 'created_at', 'last_accessed', 'retrieval_count', 'tags', 'emotions', 'metadata', 'deleted', 'scope_id', ...(tsv ? ['_tsv'] : [])],
          ['?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '0', '?', ...(tsv ? ['NULL'] : [])],
          'brain_id, id',
        );
        const storedMetadata: Record<string, unknown> = {
          scopeId: trace.scopeId,
          provenance: trace.provenance,
          entities: trace.entities,
          stability: trace.stability,
          importance: trace.importance,
          associatedTraceIds: trace.associatedTraceIds,
          structuredData: trace.structuredData,
          turnUserId: trace.turnUserId,
          // The trust policy, so a store that loads the row (a hydration, a recall leg's by-id read) still gates it.
          policy: trace.policy,
          // Who filed it, who spoke and whose it is, on a trace a souled agent's mind filed.
          ...filingMetadataOf(trace),
        };
        writeSupersessionFieldsToMetadata(storedMetadata, {
          supersededBy: trace.supersededBy,
          supersededAt: trace.supersededAt,
          supersededSlots: trace.supersededSlots,
          supersedes: trace.supersedes,
          factSlots: trace.factSlots,
        });
        const insertParams = [
          brain.brainId,
          trace.id,
          trace.type,
          trace.scope,
          trace.content,
          embeddingToBlob(embedding),
          trace.encodingStrength,
          trace.createdAt,
          trace.lastAccessedAt,
          trace.retrievalCount,
          JSON.stringify(trace.tags),
          JSON.stringify(trace.emotionalContext),
          JSON.stringify(
            this.persistsAccessState
              ? withPersistedDecayState(storedMetadata, decayStateOf(trace))
              : storedMetadata,
          ),
          trace.scopeId ?? '',
        ];
        const result = await brain.run(insertSql, insertParams);
        if (result.changes === 0) {
          throw new Error('durable write affected no rows');
        }
        syncedDecayStates.set(trace, decayStateOf(trace));
      } catch {
        trace.isActive = false;
        // The SQL error is ambiguous: another process may already have
        // committed a successful store for the same trace. Fence this
        // process non-authoritatively, but do not erase a shared provider
        // vector that could belong to that successful writer.
        markTraceDeleted(namespace, trace.id, false);
        throw new Error('MemoryStore.store: durable trace write failed');
      }
      // The durable row is committed; bring the full-text index with it.
      // Deliberately NOT a nested brain.transaction(): store() may itself run
      // inside a caller's transaction, and the adapter's transaction queue
      // would deadlock on a second owner. A missed sync is repaired on the
      // next open: by the exact check in Brain on SQLite, by the fill of a
      // null `_tsv` on Postgres.
      await indexStoredTrace(brain, trace, revived);
      this.rowSeen.set(
        trace,
        seenRowOf(
          trace,
          {
            policy: isTrustPolicy(trace.policy) ? trace.policy : undefined,
            provenance: isStoredProvenance(trace.provenance) ? trace.provenance : undefined,
          },
          supersessionDigestOfTrace(trace),
          structuredDataDigestOfTrace(trace),
        ),
      );
      this.recordLocalTraceMutation(trace);
    }

    trace.isActive = true;
    trace.updatedAt = activeUpdatedAt;

    // Record in knowledge graph as episodic memory.
    await this.recordGraphCopy(trace, embedding);

    // Step 13: upsert entity nodes and co-occurrence edges when the
    // feature flag is on. Non-critical; swallows errors so an unavailable
    // KG backend does not block encoding.
    if (this.config.enableGraphActivation) {
      await this.ingestEntityGraph(trace);
    }

    // Cache trace and its embedding (avoids re-generation on recordAccess)
    this.cacheTrace(trace);
    this.embeddingCache.set(trace.id, embedding);
    this.registerScope(trace.scope, trace.scopeId);
    return embedding;
  }

  // =========================================================================
  // Query
  // =========================================================================

  /**
   * Query memory traces with cognitive scoring.
   */
  async query(
    queryText: string,
    currentMood: PADState,
    options: CognitiveRetrievalOptions = {},
    internal?: {
      /**
       * Un-widened `topK` when dense recall widens retrieval for a reranker: captures each scope's first
       * `baselineTopK * 2` vector hits and scores that exact baseline slice without a second vector or embedding call.
       */
      baselineTopK?: number;
      /**
       * When true, skips invoking `mechanismsEngine.onRetrieval` inside `query()` and returns `completeRetrieval`
       * so the recall pipeline can invoke RIF/FOK once after reranking or fallback selects the final `topK`.
       */
      deferMechanisms?: boolean;
    },
  ): Promise<{
    scored: ScoredMemoryTrace[];
    partial: PartiallyRetrievedTrace[];
    /**
     * Per-stage wall-clock timings. Surfaced so
     * {@link CognitiveMemoryManager} can populate its diagnostics
     * with real numbers instead of the former 0-placeholder.
     */
    timings: {
      vectorSearchMs: number;
      scoringMs: number;
    };
    /** The embedding manager returned no usable vector for the query: nothing was searched. */
    emptyQueryVector?: true;
    /** Exact baseline cognitive ranking at `internal.baselineTopK` (present only when widening `topK`). */
    baselineScored?: ScoredMemoryTrace[];
    /** Exact baseline tip-of-the-tongue traces at `internal.baselineTopK` (present only when widening `topK`). */
    baselinePartial?: PartiallyRetrievedTrace[];
    /** Deferred retrieval-time mechanisms hook (present only when `internal.deferMechanisms` is true). */
    completeRetrieval?: (selected: ScoredMemoryTrace[], useBaselinePool?: boolean) => void;
  }> {
    this.beginOperation();
    // The call's clock (`options.at`, which the manager checks), for the scoring and the tip-of-the-tongue check.
    const now = options.at ?? Date.now();
    const topK = options.topK ?? 20;
    const baselineTopK =
      internal?.baselineTopK !== undefined && internal.baselineTopK < topK
        ? Math.max(0, internal.baselineTopK)
        : undefined;
    const baselineVectorLimit = baselineTopK !== undefined ? baselineTopK * 2 : undefined;
    const deferMechanisms = internal?.deferMechanisms === true;
    const namespace = this.coordinationNamespace;
    const brain = this.brain;

    // Cold-start durability: load durable traces from the attached Brain into
    // the in-memory index (+ scope registry) before the first query, so recall
    // survives a fresh MemoryStore instance (e.g. a new request-scoped facade).
    await this.ensureHydratedFromBrain();

    // Determine which collections to search
    const scopes = options.scopes?.length ? options.scopes : this.getKnownScopes();
    if (scopes.length === 0) {
      return { scored: [], partial: [], timings: { vectorSearchMs: 0, scoringMs: 0 } };
    }

    // Generate query embedding. An error the embedder throws is rethrown as it is, marked so that a caller can tell
    // the embedder failed ({@link isQueryEmbeddingFailure}).
    let embeddingResponse: Awaited<ReturnType<IEmbeddingManager['generateEmbeddings']>>;
    try {
      embeddingResponse = await this.config.embeddingManager.generateEmbeddings({
        texts: queryText,
      });
    } catch (error) {
      if (typeof error === 'object' && error !== null) queryEmbeddingFailures.add(error);
      throw error;
    }
    const queryEmbedding = embeddingResponse.embeddings[0];
    if (!isUsableEmbedding(queryEmbedding)) {
      // CR4: the embedding manager failed to embed the query (returned []).
      // Degrade to no results rather than issuing a corrupt similarity search —
      // an empty query vector yields meaningless scores or dimension errors,
      // and some vector backends return arbitrary neighbours instead of failing.
      console.warn(
        'MemoryStore.query: embedding manager returned an empty query vector; ' +
          'returning no results rather than issuing a corrupt similarity search.',
      );
      return { scored: [], partial: [], timings: { vectorSearchMs: 0, scoringMs: 0 }, emptyQueryVector: true };
    }

    // Build metadata filter
    const metadataFilter: Record<string, any> = { isActive: { $eq: 1 } };
    if (options.types?.length) {
      metadataFilter.type = { $in: options.types };
    }
    if (options.minConfidence != null) {
      metadataFilter.confidence = { $gte: options.minConfidence };
    }
    if (options.timeRange?.after != null || options.timeRange?.before != null) {
      metadataFilter.createdAt = {
        ...(options.timeRange?.after != null ? { $gte: options.timeRange.after } : {}),
        ...(options.timeRange?.before != null ? { $lte: options.timeRange.before } : {}),
      };
    }

    // Step 13: compute graph activation for this query per recalled scope.
    // Extract query entities, seed spreading activation from their entity
    // nodes separately per scope so bridges in scope A never boost candidates
    // in scope B while preserving direct query-entity matches in every scope.
    // Deduplicate logical `(scopeKey, traceId, entityPair)` edges so legacy
    // unscoped + backfilled scoped rows for the same trace never double-count.
    const activationByScope: Map<string, Map<string, number>> = new Map();
    if (this.config.enableGraphActivation) {
      const queryEntities = extractEntities(queryText);
      const seedIds = [
        ...new Set(queryEntities.map(slugifyEntityId).filter((id) => id.length > 0)),
      ];
      if (seedIds.length > 0) {
        const hasExplicitScopes = Boolean(options.scopes && options.scopes.length > 0);
        const scopeKeysToTraverse = [...new Set(scopes.map((s) => scopeKey(s.scope, s.scopeId)))];
        try {
          // Share KG relation reads (partitioned once per node by scope) and durable edge-source
          // trace checks across scopes in this query so multi-scope walks never re-scan other scopes' edges.
          type RelationList = Awaited<ReturnType<IKnowledgeGraph['getRelations']>>;
          type PartitionedNodeRelations = {
            byScope: Map<string, RelationList>;
            unattributedLegacy: RelationList;
          };
          const relationsByNodeCache = new Map<string, PartitionedNodeRelations>();
          const kg = this.config.knowledgeGraph;
          const walkConfig: SpreadingActivationConfig = { ...this.config.graphActivationWalk };
          const neighborCap = walkConfig.maxNeighborsPerNode ?? SPREADING_ACTIVATION_DEFAULTS.maxNeighborsPerNode;
          const maxNodeDegree = walkConfig.maxNodeDegree ?? SPREADING_ACTIVATION_DEFAULTS.maxNodeDegree;
          type SqlLiveKnowledgeGraph = IKnowledgeGraph & {
            isBackedByBrain: (b: import('./Brain.js').Brain) => boolean;
            queryLiveCoOccursNeighbors: (
              entityId: string,
              opts: LiveCoOccursNeighborsOptions,
            ) => Promise<Map<string, ScopedLiveNeighborsResult>>;
          };
          const sqlLiveKg: SqlLiveKnowledgeGraph | null =
            brain &&
            typeof (kg as Partial<SqlLiveKnowledgeGraph>).isBackedByBrain === 'function' &&
            typeof (kg as Partial<SqlLiveKnowledgeGraph>).queryLiveCoOccursNeighbors === 'function' &&
            (kg as SqlLiveKnowledgeGraph).isBackedByBrain(brain)
              ? (kg as SqlLiveKnowledgeGraph)
              : null;

          if (sqlLiveKg) {
            const excludedTraceIds: string[] = [...pendingDeleteTraceIds(namespace)];
            for (const id of this.tombstonedTraceIds) excludedTraceIds.push(id);
            for (const [id, cached] of this.traceCache) {
              if (!cached.isActive) excludedTraceIds.push(id);
            }
            const decayPerHop = walkConfig.decayPerHop ?? SPREADING_ACTIVATION_DEFAULTS.decayPerHop;
            const activationThreshold =
              walkConfig.activationThreshold ?? SPREADING_ACTIVATION_DEFAULTS.activationThreshold;
            const liveByNodeCache = new Map<string, Promise<Map<string, ScopedLiveNeighborsResult>>>();
            const loadLiveNode = (
              nodeId: string,
              nodeActivation: number = 1,
            ): Promise<Map<string, ScopedLiveNeighborsResult>> => {
              const factor = nodeActivation * decayPerHop;
              const cacheKey = `${nodeId}\0${factor}`;
              let pending = liveByNodeCache.get(cacheKey);
              if (!pending) {
                pending = sqlLiveKg.queryLiveCoOccursNeighbors(nodeId, {
                  scopeKeys: scopeKeysToTraverse,
                  includeUnattributedLegacy: !hasExplicitScopes,
                  mindRowsOnly: this.mindRowsOnly,
                  excludedTraceIds,
                  limitPerScope: neighborCap,
                  maxNodeDegree,
                  edgeThreshold: { factor, minContribution: activationThreshold },
                });
                liveByNodeCache.set(cacheKey, pending);
              }
              return pending;
            };

            for (const targetScopeKey of scopeKeysToTraverse) {
              const scopeActivation = new Map<string, number>();
              const activated = await spreadActivation({
                seedIds,
                config: walkConfig,
                getDegree: Number.isFinite(maxNodeDegree)
                  ? async (nodeId, nodeActivation) =>
                      (await loadLiveNode(nodeId, nodeActivation)).get(targetScopeKey)?.degree ?? 0
                  : undefined,
                getNeighbors: async (nodeId, nodeActivation) =>
                  (await loadLiveNode(nodeId, nodeActivation)).get(targetScopeKey)?.neighbors ?? [],
              });
              for (const node of activated) {
                scopeActivation.set(node.memoryId, node.activation);
              }
              // Seeds themselves always count as fully-activated self-matches within each recalled scope.
              for (const id of seedIds) {
                if (!scopeActivation.has(id)) {
                  scopeActivation.set(id, 1);
                }
              }
              activationByScope.set(targetScopeKey, scopeActivation);
            }
          } else {
            const validatedEdgeTraces = new Map<string, { live: boolean; scopeKey?: string }>();
            const ensureValidatedTraces = async (traceIds: readonly string[]): Promise<void> => {
              if (!brain || traceIds.length === 0) return;
              const missing: string[] = [];
              for (const id of traceIds) {
                if (!validatedEdgeTraces.has(id)) missing.push(id);
              }
              if (missing.length === 0) return;
              const uniqueMissing = [...new Set(missing)];
              const durable = await this.getTraceValidationRows(uniqueMissing, brain);
              for (const id of uniqueMissing) {
                if (!durable.ok) {
                  validatedEdgeTraces.set(id, { live: false });
                  continue;
                }
                const row = durable.rows.get(id);
                if (!row || Number(row.deleted ?? 0) !== 0 || (this.mindRowsOnly && !isMindRow(row))) {
                  validatedEdgeTraces.set(id, { live: false });
                } else {
                  validatedEdgeTraces.set(id, {
                    live: true,
                    scopeKey: scopeKey(row.scope as MemoryScope, rowScopeId(row)),
                  });
                }
              }
            };

            for (const targetScopeKey of scopeKeysToTraverse) {
              const scopeActivation = new Map<string, number>();
              const activated = await spreadActivation({
                seedIds,
                config: walkConfig,
                getNeighbors: async (nodeId) => {
                  let partitioned = relationsByNodeCache.get(nodeId);
                  if (!partitioned) {
                    const rels = await kg.getRelations(nodeId, {
                      direction: 'both',
                      types: ['related_to'],
                    });
                    const byScope = new Map<string, RelationList>();
                    const pushToScope = (sk: string, rel: RelationList[number]): void => {
                      let bucket = byScope.get(sk);
                      if (!bucket) {
                        bucket = [];
                        byScope.set(sk, bucket);
                      }
                      bucket.push(rel);
                    };
                    const legacyWithTrace: RelationList = [];
                    const unattributedLegacy: RelationList = [];
                    for (const r of rels) {
                      if (r.type !== 'related_to' || r.label !== 'co_occurs') continue;
                      const relScope = r.properties?.scopeKey;
                      if (typeof relScope === 'string') {
                        pushToScope(relScope, r);
                      } else if (typeof r.properties?.traceId === 'string') {
                        legacyWithTrace.push(r);
                      } else {
                        unattributedLegacy.push(r);
                      }
                    }
                    if (legacyWithTrace.length > 0) {
                      if (brain) {
                        await ensureValidatedTraces(
                          legacyWithTrace.map((r) => r.properties!.traceId as string),
                        );
                      }
                      for (const r of legacyWithTrace) {
                        const relTraceId = r.properties!.traceId as string;
                        if (this.isDeleted(relTraceId) || isTraceDeletePending(namespace, relTraceId)) continue;
                        if (brain) {
                          const status = validatedEdgeTraces.get(relTraceId);
                          if (status?.live && status.scopeKey) {
                            pushToScope(status.scopeKey, r);
                          }
                        } else {
                          const cached = this.traceCache.get(relTraceId);
                          if (cached?.isActive) {
                            pushToScope(scopeKey(cached.scope, cached.scopeId), r);
                          }
                        }
                      }
                    }
                    partitioned = { byScope, unattributedLegacy };
                    relationsByNodeCache.set(nodeId, partitioned);
                  }

                  const scopedRels = partitioned.byScope.get(targetScopeKey);
                  const bucketRels =
                    !hasExplicitScopes && partitioned.unattributedLegacy.length > 0
                      ? scopedRels && scopedRels.length > 0
                        ? [...scopedRels, ...partitioned.unattributedLegacy]
                        : partitioned.unattributedLegacy
                      : (scopedRels ?? []);

                  const candidates = bucketRels.filter((r) => {
                    const relTraceId = r.properties?.traceId;
                    if (typeof relTraceId === 'string') {
                      if (this.isDeleted(relTraceId) || isTraceDeletePending(namespace, relTraceId)) return false;
                      const cached = this.traceCache.get(relTraceId);
                      if (cached && (!cached.isActive || scopeKey(cached.scope, cached.scopeId) !== targetScopeKey)) {
                        return false;
                      }
                    }
                    return true;
                  });

                  if (brain && candidates.length > 0) {
                    const toValidate: string[] = [];
                    for (const r of candidates) {
                      const relTraceId = r.properties?.traceId;
                      if (typeof relTraceId === 'string' && !validatedEdgeTraces.has(relTraceId)) {
                        toValidate.push(relTraceId);
                      }
                    }
                    await ensureValidatedTraces(toValidate);
                  }

                  const seenLogicalEdges = new Set<string>();
                  const neighbors: Array<{ id: string; weight: number }> = [];
                  for (const r of candidates) {
                    const relScope = r.properties?.scopeKey;
                    const relTraceId = r.properties?.traceId;
                    if (typeof relTraceId === 'string') {
                      // Re-check tombstones/cache after any async durable read so concurrent softDeletes never leak.
                      if (this.isDeleted(relTraceId) || isTraceDeletePending(namespace, relTraceId)) continue;
                      const cachedAfter = this.traceCache.get(relTraceId);
                      if (
                        cachedAfter &&
                        (!cachedAfter.isActive || scopeKey(cachedAfter.scope, cachedAfter.scopeId) !== targetScopeKey)
                      ) {
                        continue;
                      }
                      if (brain) {
                        const status = validatedEdgeTraces.get(relTraceId);
                        if (!status?.live || status.scopeKey !== targetScopeKey) continue;
                        if (typeof relScope === 'string' && relScope !== status.scopeKey) continue;
                      } else if (typeof relScope !== 'string') {
                        // Legacy unscoped edge without Brain: require a live cached trace belonging to targetScopeKey.
                        if (!cachedAfter || scopeKey(cachedAfter.scope, cachedAfter.scopeId) !== targetScopeKey) {
                          continue;
                        }
                      }
                      // Deduplicate legacy unscoped + backfilled scoped rows for the same (scope, trace, pair).
                      const a = r.sourceId < r.targetId ? r.sourceId : r.targetId;
                      const b = r.sourceId < r.targetId ? r.targetId : r.sourceId;
                      const logicalKey = `${targetScopeKey}\0${relTraceId}\0${a}\0${b}`;
                      if (seenLogicalEdges.has(logicalKey)) continue;
                      seenLogicalEdges.add(logicalKey);
                    }
                    neighbors.push({
                      id: r.sourceId === nodeId ? r.targetId : r.sourceId,
                      weight: r.weight ?? 1,
                    });
                  }
                  return neighbors;
                },
              });
              for (const node of activated) {
                scopeActivation.set(node.memoryId, node.activation);
              }
              // Seeds themselves always count as fully-activated self-matches within each recalled scope.
              for (const id of seedIds) {
                if (!scopeActivation.has(id)) {
                  scopeActivation.set(id, 1);
                }
              }
              activationByScope.set(targetScopeKey, scopeActivation);
            }
          }
        } catch {
          // Non-critical: activation failure falls back to legacy behavior.
        }
      }
    }

    // Search across scopes
    const allCandidates: CandidateTrace[] = [];
    const baselineCandidates: CandidateTrace[] | null = baselineTopK !== undefined ? [] : null;
    const vectorSearchStart = Date.now();

    if (this.tombstonedTraceIds.size > 0) {
      const localStateAvailable = (await this.reconcileDurableTraceStates(
        [...this.tombstonedTraceIds],
        namespace,
        brain,
      )).ok;
      if (!localStateAvailable) {
        return {
          scored: [],
          partial: [],
          timings: {
            vectorSearchMs: Date.now() - vectorSearchStart,
            scoringMs: 0,
          },
        };
      }
    }

    for (const { scope, scopeId } of scopes) {
      const collection = collectionName(this.config.collectionPrefix, scope, scopeId);

      try {
        const results = await this.config.vectorStore.query(collection, queryEmbedding, {
          topK: topK * 2, // over-fetch for re-ranking
          filter: metadataFilter as MetadataFilter,
          includeMetadata: true,
          includeTextContent: true,
        });

        const durable = await this.reconcileDurableTraceStates(
          results.documents.map((document) => document.id),
          namespace,
          brain,
        );
        if (!durable.ok) continue;

        const staleDocuments: string[] = [];
        const seenDocIds = new Set<string>();
        let scopeEligibleCount = 0;
        let skippedSupersededCount = 0;

        const consumeDocuments = (
          documents: typeof results.documents,
          durableMap: Map<string, MemoryTraceRow>,
          recordBaseline: boolean,
        ): void => {
          for (let docIndex = 0; docIndex < documents.length; docIndex++) {
            const result = documents[docIndex];
            if (seenDocIds.has(result.id)) continue;
            seenDocIds.add(result.id);

            if (
              this.tombstonedTraceIds.has(result.id) ||
              isTraceDeletePending(namespace, result.id)
            ) {
              continue;
            }
            const tracePartial = metadataToTracePartial(result.metadata ?? {}, this.persistsAccessState);
            const cached = this.traceCache.get(result.id);
            // A document left in a collection its trace has moved out of (`refileScope`, whose delete of the old
            // document failed) is not the trace's: this store holds the trace under another scope.
            if (cached && filedElsewhere(cached, scope, scopeId)) {
              continue;
            }
            // Nor is one whose Brain row a move filed under another scope id, in this process or another: a store that
            // holds the trace has not followed the move yet, and the document of a trace it does not hold is stale.
            const row = durableMap.get(result.id);
            if (row && rowFiledElsewhere(row, scope, scopeId)) {
              if (!cached) staleDocuments.push(result.id);
              continue;
            }
            // Nor is another writer's, to a store of the mind's rows: the document stays in the index it shares.
            if (!this.readsDocument(row, cached, result.metadata as Record<string, unknown> | undefined)) continue;

            let rowSupersededBy: string | undefined;
            if (row && Number(row.deleted ?? 0) === 0) {
              rowSupersededBy = parseSupersessionMetadata(parseTraceMetadata(row.metadata)).supersededBy;
              if (cached && (!durable.isRowFresh || durable.isRowFresh(result.id, cached))) {
                this.reconcileCachedState(cached, row);
              }
            }

            const liveRow = row && Number(row.deleted ?? 0) === 0 ? row : undefined;
            const vectorCandidate: MemoryTrace | undefined = cached
              ? undefined
              : ({
                  id: result.id,
                  content: result.textContent ?? '',
                  structuredData: undefined,
                  associatedTraceIds: [],
                  reinforcementInterval: DEFAULT_REINFORCEMENT_INTERVAL_MS,
                  updatedAt: Date.now(),
                  ...tracePartial,
                  // A document of this collection is a trace of its scope.
                  scope,
                  scopeId,
                } as MemoryTrace);
            const builtFromAuthoritativeRow =
              !cached &&
              liveRow !== undefined &&
              vectorCandidate !== undefined &&
              !sameRowFields(rowFieldsOf(liveRow), vectorCandidate);

            const trace: MemoryTrace = cached
              ? cached
              : builtFromAuthoritativeRow
                ? Object.assign(this.rowToTrace(liveRow!), { scope, scopeId })
                : vectorCandidate!;

            if (!cached && liveRow && !builtFromAuthoritativeRow) {
              this.applyDurableStructuredData(trace, liveRow);
              applySupersessionFieldsToTrace(
                trace,
                parseSupersessionMetadata(parseTraceMetadata(liveRow.metadata)),
              );
            }

            // Treat the in-memory tombstone as authoritative. A best-effort
            // vector-store update can fail after softDelete(), leaving a stale
            // document whose metadata still says it is active.
            if (!trace.isActive) {
              continue;
            }
            if (
              options.timeRange?.after != null &&
              trace.createdAt < options.timeRange.after
            ) {
              continue;
            }
            if (
              options.timeRange?.before != null &&
              trace.createdAt > options.timeRange.before
            ) {
              continue;
            }
            if (builtFromAuthoritativeRow) {
              if (options.types?.length && !options.types.includes(trace.type)) {
                continue;
              }
              if (
                options.minConfidence != null &&
                (trace.provenance?.confidence ?? 0) < options.minConfidence
              ) {
                continue;
              }
            }

            if (!cached) {
              if (!builtFromAuthoritativeRow) {
                syncedDecayStates.set(trace, decayStateOf(trace));
                if (liveRow) {
                  this.rowSeen.set(
                    trace,
                    seenRowOf(
                      rowFieldsOf(liveRow),
                      rowStatementOf(liveRow),
                      supersessionDigestOfTrace(trace),
                      structuredDataDigestOfTrace(trace),
                    ),
                  );
                }
              }
              this.cacheTrace(trace);
            }
            if (trace.scope && trace.scopeId) {
              this.registerScope(trace.scope, trace.scopeId);
            }

            if (!options.includeSuperseded && (trace.supersededBy || rowSupersededBy)) {
              skippedSupersededCount += 1;
              continue;
            }

            // Step 13: per-candidate activation score. Max over the
            // trace's entity IDs (slugified) against the query-seeded
            // activation map. Zero when the feature flag is off, no
            // query entities matched, or the trace has no entities.
            let graphActivation = 0;
            if (this.config.enableGraphActivation && activationByScope.size > 0) {
              const scopeActivation = activationByScope.get(scopeKey(trace.scope, trace.scopeId));
              if (scopeActivation && scopeActivation.size > 0) {
                const ids = (trace.entities ?? [])
                  .map(slugifyEntityId)
                  .filter((id) => id.length > 0);
                for (const id of ids) {
                  const a = scopeActivation.get(id);
                  if (a !== undefined && a > graphActivation) graphActivation = a;
                }
              }
            }
            const candidate: CandidateTrace = {
              trace,
              vectorSimilarity: result.similarityScore ?? 0,
              graphActivation,
            };
            allCandidates.push(candidate);
            scopeEligibleCount += 1;
            // Preserve each scope's un-widened `baselineTopK * 2` vector prefix (by raw index before per-doc filtering)
            // so rerank fallback reproduces ordinary recall bit for bit without a second vector query.
            if (recordBaseline && baselineCandidates && docIndex < baselineVectorLimit!) {
              baselineCandidates.push(candidate);
            }
          }
        };

        consumeDocuments(results.documents, durable.rows, true);

        // If superseded historical traces crowded out live hits inside the fixed `topK * 2` window,
        // perform one bounded refill so current recall still finds the active replacement.
        if (
          !options.includeSuperseded &&
          skippedSupersededCount > 0 &&
          scopeEligibleCount < topK &&
          results.documents.length >= topK * 2
        ) {
          const refillLimit = Math.min(200, (topK + skippedSupersededCount) * 4);
          if (refillLimit > topK * 2) {
            const refillResults = await this.config.vectorStore.query(collection, queryEmbedding, {
              topK: refillLimit,
              filter: metadataFilter as MetadataFilter,
              includeMetadata: true,
              includeTextContent: true,
            });
            const unseenDocs = refillResults.documents.filter((doc) => !seenDocIds.has(doc.id));
            if (unseenDocs.length > 0) {
              const refillDurable = await this.reconcileDurableTraceStates(
                unseenDocs.map((doc) => doc.id),
                namespace,
                brain,
              );
              if (refillDurable.ok) {
                consumeDocuments(unseenDocs, refillDurable.rows, false);
              }
            }
          }
        }
        if (staleDocuments.length > 0) await this.deleteStaleDocuments(collection, staleDocuments);
      } catch {
        // Collection may not exist yet; skip
      }
    }

    const vectorSearchMs = Date.now() - vectorSearchStart;

    // Score and rank — optional per-call scoringWeights override
    // enables ablation studies (zero one signal at a time).
    const effectiveWeights: ScoringWeights | undefined = options.scoringWeights
      ? { ...DEFAULT_SCORING_WEIGHTS, ...options.scoringWeights }
      : undefined;
    const scoringContext: ScoringContext = {
      currentMood,
      now,
      neutralMood: options.neutralMood,
      decayConfig: this.decay,
      weights: effectiveWeights,
      relationshipSalience: options.relationshipSalience,
    };

    const scoringStart = Date.now();
    const includeSuperseded = options.includeSuperseded === true;
    const activeCandidates = allCandidates.filter(
      (candidate) =>
        candidate.trace.isActive &&
        (includeSuperseded || !candidate.trace.supersededBy) &&
        !this.tombstonedTraceIds.has(candidate.trace.id) &&
        !isTraceDeletePending(namespace, candidate.trace.id),
    );
    const scored = scoreAndRankTraces(activeCandidates, scoringContext).slice(0, topK);
    const partial = detectPartiallyRetrieved(activeCandidates, now, scoringContext);

    let baselineScored: ScoredMemoryTrace[] | undefined;
    let baselinePartial: PartiallyRetrievedTrace[] | undefined;
    let baselineActiveCandidates: CandidateTrace[] | undefined;
    if (baselineCandidates) {
      baselineActiveCandidates = baselineCandidates.filter(
        (candidate) =>
          candidate.trace.isActive &&
          (includeSuperseded || !candidate.trace.supersededBy) &&
          !this.tombstonedTraceIds.has(candidate.trace.id) &&
          !isTraceDeletePending(namespace, candidate.trace.id),
      );
      baselineScored = scoreAndRankTraces(baselineActiveCandidates, scoringContext).slice(0, baselineTopK!);
      baselinePartial = detectPartiallyRetrieved(baselineActiveCandidates, now, scoringContext);
    }
    const scoringMs = Date.now() - scoringStart;

    // Snapshot pre-rerank cognitive scores so deferred FOK cutoff and candidate comparisons stay on one scale even
    // after dense reranking overwrites `trace.retrievalScore` with a blended score.
    const preRerankScores = new Map<string, number>();
    for (const trace of scored) preRerankScores.set(trace.id, trace.retrievalScore);
    if (baselineScored) {
      for (const trace of baselineScored) {
        if (!preRerankScores.has(trace.id)) preRerankScores.set(trace.id, trace.retrievalScore);
      }
    }

    const runMechanisms = (
      selected: ScoredMemoryTrace[],
      useBaselinePool = false,
    ): void => {
      if (!this.mechanismsEngine || selected.length === 0) return;
      const candidatePool =
        useBaselinePool && baselineActiveCandidates ? baselineActiveCandidates : activeCandidates;
      const selectedForMechanisms = useBaselinePool
        ? selected
        : selected.map((trace) => {
            const preRerankScore = preRerankScores.get(trace.id);
            return preRerankScore !== undefined && preRerankScore !== trace.retrievalScore
              ? { ...trace, retrievalScore: preRerankScore }
              : trace;
          });
      const cutoff = selectedForMechanisms.reduce(
        (min, trace) => Math.min(min, trace.retrievalScore),
        Number.POSITIVE_INFINITY,
      );
      this.mechanismsEngine.onRetrieval(selectedForMechanisms, candidatePool, cutoff, []);
    };

    // Cognitive mechanisms: RIF + FOK (deferred when the caller narrows candidates after reranking)
    if (!deferMechanisms) {
      runMechanisms(scored, false);
    }

    return {
      scored,
      partial,
      timings: { vectorSearchMs, scoringMs },
      ...(baselineScored !== undefined ? { baselineScored, baselinePartial } : {}),
      ...(deferMechanisms ? { completeRetrieval: runMechanisms } : {}),
    };
  }

  // =========================================================================
  // Access tracking
  // =========================================================================

  /**
   * Record that a memory was accessed (retrieved).
   * Updates decay parameters via spaced repetition.
   *
   * @param options - `reconsolidate: false` leaves the trace's emotional context as it is: the access is counted and
   *   its strength and stability update, and the reconsolidation mechanism is not run for it. `at` is the time of the
   *   access (Unix ms, default `Date.now()`): the strength update reads it, and `lastAccessedAt` becomes the later of
   *   its value and `at`, so an access at an earlier time (a replay) never moves it back. `updatedAt` is the wall clock.
   */
  async recordAccess(traceId: string, options?: { reconsolidate?: boolean; at?: number }): Promise<RetrievalUpdateResult | null> {
    this.beginOperation();
    const namespace = this.coordinationNamespace;
    const brain = this.brain;
    const reconsolidate = options?.reconsolidate !== false;
    const at = options?.at;
    return withTraceOperation(
      namespace,
      traceId,
      'normal',
      async ({ blockedByDelete, isDeletePending }) => {
        if (blockedByDelete) return null;
        return this.recordAccessWithTraceLock(traceId, isDeletePending, brain, reconsolidate, at);
      },
    );
  }

  private async recordAccessWithTraceLock(
    traceId: string,
    isDeletePending: () => boolean,
    brain: import('./Brain.js').Brain | null,
    reconsolidate: boolean,
    at: number | undefined,
  ): Promise<RetrievalUpdateResult | null> {
    const trace = this.traceCache.get(traceId);
    if (this.tombstonedTraceIds.has(traceId) || !trace?.isActive) return null;

    const now = Date.now();
    const before = decayStateOf(trace);
    // The access at the call's own time; the write that records it at the wall clock.
    const update = updateOnRetrieval(trace, at ?? now);

    // Apply updates to cached trace
    trace.encodingStrength = update.encodingStrength;
    trace.stability = update.stability;
    trace.retrievalCount = update.retrievalCount;
    trace.lastAccessedAt = update.lastAccessedAt;
    trace.accessCount = update.accessCount;
    trace.reinforcementInterval = update.reinforcementInterval;
    trace.nextReinforcementAt = update.nextReinforcementAt;
    trace.updatedAt = now;

    // Cognitive mechanisms: reconsolidation drift on access, unless the caller's recall skips it
    if (reconsolidate && this.mechanismsEngine && this.config.moodProvider) {
      const mood = this.config.moodProvider();
      this.mechanismsEngine.onAccess(trace, mood);
    }

    // Update vector store metadata, reusing cached embedding to avoid
    // wasteful re-embedding on every access.
    const collection = collectionName(this.config.collectionPrefix, trace.scope, trace.scopeId);
    try {
      let embedding = this.embeddingCache.get(trace.id);
      if (!embedding) {
        // Embedding not cached (e.g. loaded from a prior process). Generate once and cache.
        const embeddingResponse = await this.config.embeddingManager.generateEmbeddings({
          texts: trace.content,
        });
        if (!trace.isActive) return null;
        embedding = embeddingResponse.embeddings[0];
        // CR4: only cache a usable vector — caching [] would poison every future
        // access (a cache hit skips re-embedding, so the empty vector would stick).
        if (isUsableEmbedding(embedding)) {
          this.embeddingCache.set(trace.id, embedding);
        }
      }
      // CR4: skip this best-effort metadata refresh rather than upserting a
      // zero-vector that would corrupt the stored trace's recall.
      if (trace.isActive && isUsableEmbedding(embedding)) {
        await this.config.vectorStore.upsert(collection, [
          {
            id: trace.id,
            textContent: trace.content,
            embedding,
            metadata: traceToMetadata(trace, this.persistsAccessState),
          },
        ]);
      }
    } catch {
      // Non-critical update
    }

    // Deletion can race the asynchronous embedding or vector refresh above.
    // If it won, remove any document the late refresh may have restored.
    if (isDeletePending() || !trace.isActive) {
      try {
        await this.config.vectorStore.delete(collection, [traceId]);
      } catch {
        // Query and getByScope still reject the cached tombstone.
      }
      this.embeddingCache.delete(traceId);
      return null;
    }

    // Write-through: update access metadata in the durable SQL store
    if (brain) {
      try {
        await this.persistAccess(brain, trace, before);
      } catch {
        // Best-effort persistence
      }
    }

    if (!trace.isActive) return null;
    // An access counted on top of another writer's row state (persistAccess) leaves the trace's values, not the update's.
    return {
      encodingStrength: trace.encodingStrength,
      stability: trace.stability,
      retrievalCount: trace.retrievalCount,
      lastAccessedAt: trace.lastAccessedAt,
      accessCount: trace.accessCount,
      reinforcementInterval: trace.reinforcementInterval,
      nextReinforcementAt: trace.nextReinforcementAt ?? update.nextReinforcementAt,
    };
  }

  /**
   * Writes an accessed trace's state to its Brain row: `last_accessed`, `retrieval_count` and
   * `strength`, and, with `persistAccessState` on, its decay state merged into the row's own
   * metadata JSON under `decay`, every other key of the row kept. When the row's decay state is no
   * longer the one the store took the trace with or last wrote, another writer changed it in
   * between (the `Memory` facade's recall or feedback, another store on the same Brain, a
   * consolidation merge): the accesses the store made since then count on top of the row's decay
   * state and its three columns, and the cached trace takes the result. The merge is a
   * compare-and-set on the JSON text it read, tried twice, so a key another writer set in between
   * is not lost; after two lost races, and for a row whose metadata is not a JSON object, the
   * columns alone are written and the metadata is left as it is.
   *
   * @param before - The trace's decay state before this access, which the access counts from when
   *   the store holds no state it took the trace with.
   */
  private async persistAccess(
    brain: import('./Brain.js').Brain,
    trace: MemoryTrace,
    before: PersistedDecayState,
  ): Promise<void> {
    // `last_accessed` keeps the later of the row's value and the one written: an access recorded at an earlier time
    // (a replay, through a store whose cache did not see another writer's later access) never moves it back.
    const writeColumns = () =>
      brain.run(
        `UPDATE ${brain.tables.memory_traces} SET ${LATER_LAST_ACCESSED}, retrieval_count = ?, strength = ? WHERE brain_id = ? AND id = ? AND deleted = 0`,
        [trace.lastAccessedAt, trace.lastAccessedAt, trace.retrievalCount, trace.encodingStrength, brain.brainId, trace.id],
      );
    if (!this.persistsAccessState) {
      await writeColumns();
      return;
    }
    const synced = syncedDecayStates.get(trace) ?? before;
    const made = trace.accessCount - synced.accessCount;
    const accesses = Number.isFinite(made) && made > 1 ? made : 1;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const row = await brain.get<{ metadata: string | null }>(
        `SELECT metadata FROM ${this.tables.memory_traces} WHERE brain_id = ? AND id = ? AND deleted = 0`,
        [brain.brainId, trace.id],
      );
      if (!row) return;
      const meta: unknown = row.metadata ? safeParseJson<unknown>(row.metadata) : {};
      if (!isJsonObject(meta)) break;
      let written = trace;
      const held = rowDecayState(meta, true);
      if (!sameDecayState(held, synced)) {
        const heldColumns = await brain.get<AccessColumns>(
          `SELECT strength, retrieval_count, last_accessed, created_at FROM ${this.tables.memory_traces} WHERE brain_id = ? AND id = ? AND deleted = 0`,
          [brain.brainId, trace.id],
        );
        if (!heldColumns) return;
        written = accessedOnTopOf(trace, held, heldColumns, accesses);
      }
      const next = JSON.stringify(withPersistedDecayState(meta, decayStateOf(written)));
      const columns = [written.lastAccessedAt, written.lastAccessedAt, written.retrievalCount, written.encodingStrength];
      const result = row.metadata === null
        ? await brain.run(
            `UPDATE ${brain.tables.memory_traces} SET ${LATER_LAST_ACCESSED}, retrieval_count = ?, strength = ?, metadata = ?
              WHERE brain_id = ? AND id = ? AND deleted = 0 AND metadata IS NULL`,
            [...columns, next, brain.brainId, trace.id],
          )
        : await brain.run(
            `UPDATE ${brain.tables.memory_traces} SET ${LATER_LAST_ACCESSED}, retrieval_count = ?, strength = ?, metadata = ?
              WHERE brain_id = ? AND id = ? AND deleted = 0 AND metadata = ?`,
            [...columns, next, brain.brainId, trace.id, row.metadata],
          );
      if (result.changes > 0) {
        if (written !== trace) takeAccessState(trace, written);
        syncedDecayStates.set(trace, decayStateOf(trace));
        return;
      }
    }
    await writeColumns();
  }

  // =========================================================================
  // Batch operations
  // =========================================================================

  /**
   * Read a vector-only scope without embedding or changing its cache. A cache hit or an approximate
   * nearest-neighbour query cannot establish that the scope has no other replies. Providers without
   * an exhaustive metadata scan, and scans exceeding either limit, leave the premise lookup incomplete.
   * @internal
   */
  async readVectorScopeForGuardrail(
    scope: MemoryScope,
    scopeId: string,
    limits: { maxPages: number; maxDocuments: number },
  ): Promise<MemoryTrace[]> {
    this.beginOperation();
    const { vectorStore, collectionPrefix } = this.config;
    const collection = collectionName(collectionPrefix, scope, scopeId);
    if ((await vectorStore.collectionExists?.(collection)) === false) return [];
    if (!vectorStore.scanByMetadata) throw new Error('Assistant lookup incomplete (no metadata scan)');
    const namespace = this.coordinationNamespace;
    const traces = new Map<string, MemoryTrace>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let remaining = limits.maxDocuments;
    for (let page = 0; page < limits.maxPages; page++) {
      // Some providers stop at the requested limit without returning a cursor. Ask for one extra.
      const scan: MetadataScanResult = await vectorStore.scanByMetadata(collection, {
        limit: remaining + 1, includeMetadata: true, includeTextContent: true,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      remaining -= scan.documents.length;
      if (remaining < 0) break;
      for (const doc of scan.documents) {
        if (this.tombstonedTraceIds.has(doc.id) || isTraceDeletePending(namespace, doc.id) ||
            hasDeletedTrace(namespace, doc.id)) continue;
        const cached = this.traceCache.get(doc.id);
        if (cached && (!cached.isActive || filedElsewhere(cached, scope, scopeId) ||
            cached.supersededBy || isQuarantinedFromSemanticPromotion(cached))) continue;
        if (!doc.metadata || typeof doc.textContent !== 'string') {
          throw new Error('Assistant lookup incomplete (missing fields)');
        }
        if (!this.readsDocument(undefined, undefined, doc.metadata)) continue;
        const trace = this.traceFromVectorDocument(doc);
        if (!trace.isActive || filedElsewhere(trace, scope, scopeId)) continue;
        traces.set(doc.id, { ...trace, scope, scopeId });
      }
      if (scan.nextCursor === undefined) return [...traces.values()];
      if (cursors.has(scan.nextCursor)) break;
      cursor = scan.nextCursor;
      cursors.add(cursor);
    }
    throw new Error('Assistant lookup incomplete (scope scan limit)');
  }

  /**
   * Get all traces for a scope (for consolidation pipeline).
   *
   * **Limitation**: This primarily returns traces from the in-process cache.
   * Traces that were persisted to the vector store in a prior process lifetime
   * (or by another process) will only be returned if the cache is empty for this
   * scope, in which case we fall back to querying the vector store with a
   * zero vector of the collection's size ({@link zeroQueryVector}) and a metadata
   * filter. The fallback is approximate (limited by topK) and does not guarantee
   * completeness.
   */
  async getByScope(scope: MemoryScope, scopeId: string, type?: MemoryType): Promise<MemoryTrace[]> {
    this.beginOperation();
    const namespace = this.coordinationNamespace;
    const brain = this.brain;
    await this.ensureHydratedFromBrain();
    const collectCachedResults = (): MemoryTrace[] =>
      [...this.traceCache.values()].filter(
        (trace) =>
          !this.tombstonedTraceIds.has(trace.id) &&
          trace.isActive &&
          trace.scope === scope &&
          trace.scopeId === scopeId &&
          (!type || trace.type === type),
      );
    let results = collectCachedResults();

    const collection = collectionName(this.config.collectionPrefix, scope, scopeId);
    const cachedState = await this.reconcileDurableTraceStates(
      [
        ...results.map((trace) => trace.id),
        ...this.tombstonedTraceIds,
      ],
      namespace,
      brain,
    );
    if (!cachedState.ok) return [];
    // Reconciliation can revive a trace while waiting behind an in-flight
    // store. Refresh the snapshot so that revival is visible in this call.
    // A trace whose Brain row a move filed under another scope id is not
    // listed under this one until the store follows the move.
    results = collectCachedResults().filter((trace) => {
      const row = cachedState.rows.get(trace.id);
      if (row && Number(row.deleted ?? 0) === 0 && (!cachedState.isRowFresh || cachedState.isRowFresh(trace.id, trace))) {
        this.reconcileCachedState(trace, row);
      }
      return !(row && rowFiledElsewhere(row, scope, scopeId));
    });

    // Fallback: if cache is empty for this scope, query the vector store.
    if (results.length === 0) {
      try {
        const zeroVector = await this.zeroQueryVector();
        const filter: MetadataFilter = { isActive: 1 };
        if (type) {
          filter.type = type;
        }
        const queryResult = await this.config.vectorStore.query(collection, zeroVector, {
          topK: 500,
          filter,
          includeMetadata: true,
          includeTextContent: true,
        });
        const providerState = await this.reconcileDurableTraceStates(
          queryResult.documents.map((document) => document.id),
          namespace,
          brain,
        );
        if (!providerState.ok) return [];
        const staleDocuments: string[] = [];
        for (const doc of queryResult.documents) {
          if (
            this.tombstonedTraceIds.has(doc.id) ||
            isTraceDeletePending(namespace, doc.id)
          ) {
            continue;
          }
          if (!doc.metadata) continue;
          const cached = this.traceCache.get(doc.id);
          // A document whose Brain row a move filed under another scope id is not the scope's; one of a trace this
          // store does not hold is stale.
          const row = providerState.rows.get(doc.id);
          if (row && rowFiledElsewhere(row, scope, scopeId)) {
            if (!cached) staleDocuments.push(doc.id);
            continue;
          }
          // Nor is another writer's, to a store of the mind's rows: the document stays in the index it shares.
          if (!this.readsDocument(row, cached, doc.metadata as Record<string, unknown> | undefined)) continue;
          if (cached) {
            if (row && Number(row.deleted ?? 0) === 0 && (!providerState.isRowFresh || providerState.isRowFresh(doc.id, cached))) {
              this.reconcileCachedState(cached, row);
            }
            // A document left behind in a collection its trace moved out of lists the trace under its own scope only.
            if (cached.isActive && !filedElsewhere(cached, scope, scopeId)) {
              results.push(cached);
            }
          } else {
            // A document of this collection is a trace of its scope.
            const liveRow = row && Number(row.deleted ?? 0) === 0 ? row : undefined;
            const vectorCandidate: MemoryTrace = {
              ...this.traceFromVectorDocument(doc),
              scope,
              scopeId,
            };
            const builtFromAuthoritativeRow =
              liveRow !== undefined &&
              !sameRowFields(rowFieldsOf(liveRow), vectorCandidate);
            const trace: MemoryTrace = builtFromAuthoritativeRow
              ? Object.assign(this.rowToTrace(liveRow!), { scope, scopeId })
              : vectorCandidate;
            if (liveRow && !builtFromAuthoritativeRow) {
              this.applyDurableStructuredData(trace, liveRow);
              applySupersessionFieldsToTrace(
                trace,
                parseSupersessionMetadata(parseTraceMetadata(liveRow.metadata)),
              );
            }
            if (!trace.isActive) continue;
            if (builtFromAuthoritativeRow && type && trace.type !== type) {
              continue;
            }
            if (!builtFromAuthoritativeRow) {
              syncedDecayStates.set(trace, decayStateOf(trace));
              if (liveRow) {
                this.rowSeen.set(
                  trace,
                  seenRowOf(
                    rowFieldsOf(liveRow),
                    rowStatementOf(liveRow),
                    supersessionDigestOfTrace(trace),
                    structuredDataDigestOfTrace(trace),
                  ),
                );
              }
            }
            this.cacheTrace(trace);
            results.push(trace);
          }
        }
        if (staleDocuments.length > 0) await this.deleteStaleDocuments(collection, staleDocuments);
      } catch {
        // Vector store query may fail (collection not found, etc.); return empty.
      }
    }

    return results.filter(
      (trace) =>
        trace.isActive &&
        !this.tombstonedTraceIds.has(trace.id) &&
        !isTraceDeletePending(namespace, trace.id),
    );
  }

  /**
   * Loads one scope's most recent traces from the Brain by the `scope_id` column, so a returning learner's
   * memories are recallable however many traces other scopes hold (the whole-brain hydration loads the
   * {@link MemoryStore.HYDRATION_LIMIT} most recent of the brain). A trace already loaded is skipped. A row a release
   * older than the column wrote since the Brain opened holds `''` there until the next open files it; the whole-brain
   * hydration loads it meanwhile while it is among the brain's most recent.
   *
   * @param limit - How many of the scope's most recent traces to read: a positive integer.
   * @returns How many traces it loaded.
   * @throws RangeError when `limit` is not a positive integer.
   */
  async hydrateScope(scope: MemoryScope, scopeId: string, limit: number = MemoryStore.HYDRATION_LIMIT): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`MemoryStore.hydrateScope: limit must be a positive integer, got ${limit}`);
    }
    this.beginOperation();
    const brain = this.brain;
    if (!brain) return 0;
    const hydration = this.hydrateScopeRows(brain, scope, scopeId, limit);
    this.scopeHydrations.add(hydration);
    try {
      return await hydration;
    } finally {
      this.scopeHydrations.delete(hydration);
    }
  }

  /** The read and the load of {@link hydrateScope}. */
  private async hydrateScopeRows(
    brain: import('./Brain.js').Brain,
    scope: MemoryScope,
    scopeId: string,
    limit: number,
  ): Promise<number> {
    const namespace = this.coordinationNamespace;
    const epochs = hydrationEpochs(namespace);
    const filed = this.rowsCondition('metadata');
    const rows = await brain.all<MemoryTraceRow>(
      `SELECT id, type, scope, content, embedding, strength, created_at,
              last_accessed, retrieval_count, tags, emotions, metadata, scope_id
         FROM ${brain.tables.memory_traces}
        WHERE brain_id = ? AND scope = ? AND scope_id = ? AND deleted = 0${filed ? ` AND ${filed.sql}` : ''}
        ${hydrationOrder(brain)}
        LIMIT ?`,
      [brain.brainId, scope, scopeId, ...(filed?.params ?? []), limit],
    );
    return this.hydrateRows(rows, brain, namespace, epochs);
  }

  /**
   * Moves one scope id's traces to another. Every Brain row filed under it moves, soft-deleted rows included
   * (`scope_id` and the metadata's `scopeId`), so a later delete of the new id finds them all. Each live trace this
   * store holds moves with its vector document, from the old collection into the new one; a trace it does not hold
   * leaves the old collection, and a store files it in the new one when it loads it ({@link hydrateScope}, or the
   * whole-brain hydration). A live trace's knowledge-graph copy, where the graph holds one, is recorded again under the
   * new id. With no Brain the vector index is the scope's record, so the old collection is walked from its start
   * ({@link walkScopeCollection}) and the documents another store filed into it before a restart move too; a stale
   * document there, of a trace this store holds under another scope, is deleted from it. A vector the
   * store holds no embedding for is read from the trace's Brain row or from the index, or embedded again. A document the
   * index fails to delete from the old collection stays, with a warning; recall under the old id does not return it,
   * since this store holds the trace under the new one. Another store open on the same Brain keeps what it holds under
   * the old id until it re-files the scope itself or loads it again. A trace this store holds under the old id whose
   * row another store or process moved to another scope or a third id, or deleted for good, before this move or while
   * it runs, stays as this store holds it, and is not counted: a deleted trace's words go into no collection.
   *
   * A host that starts passing an organization id re-files each user's earlier traces with it once, since a learner
   * under a namespace reads `user:<namespace>/<userId>` and not the plain form filed before.
   *
   * A Brain row's metadata is written with a compare against what the move read, so a write another writer makes to
   * the row meanwhile (a facade's recall, feedback or update) is read again and kept. A hydration of this store, or of
   * another store on the same Brain in this process, that read a row before the move reads it again before it loads
   * it, so the trace loads under the new id.
   *
   * @returns The number of traces moved: Brain rows, soft-deleted ones included, and the live traces the store held
   *   or the index listed under the old id with no row.
   * @throws TypeError when either scope id is empty, so a caller's missing id never moves the traces filed under no
   *   scope id or files a scope's traces under none.
   * @throws When a live trace's vector cannot be embedded or written into the new collection, or a Brain row cannot
   *   be read or written or kept changing through three reads; the traces moved before it stay moved, and a call made
   *   again moves the rest. A row moves before its trace's vector, so a store that reads the new id meanwhile finds no
   *   document there yet rather than one its row does not name: a trace whose vector could not be written has its row
   *   under the new id, this store reads it under neither id, and the call made again moves the vector.
   */
  async refileScope(scope: MemoryScope, fromScopeId: string, toScopeId: string): Promise<number> {
    for (const [name, value] of [['fromScopeId', fromScopeId], ['toScopeId', toScopeId]] as const) {
      if (typeof value !== 'string' || value === '') {
        throw new TypeError(`MemoryStore.refileScope: ${name} must be a non-empty string`);
      }
    }
    this.beginOperation();
    if (fromScopeId === toScopeId) return 0;
    const brain = this.brain;
    const namespace = this.coordinationNamespace;
    let moved = 0;
    const move = async (traceIds: readonly string[]): Promise<void> => {
      for (const traceId of traceIds) {
        await withTraceOperation(namespace, traceId, 'normal', async ({ blockedByDelete }) => {
          if (blockedByDelete) return;
          if (await this.refileTraceWithTraceLock(traceId, scope, fromScopeId, toScopeId, brain)) moved += 1;
        });
      }
    };
    await move(await this.scopeTraceIds(scope, fromScopeId, { heldWhereverFiled: true }));
    // A stale copy at the old collection's front, of a trace this store holds under another scope, goes, so the walk
    // reaches the scope's traces after it on an index that lists a collection from its start.
    if (!brain) await this.walkScopeCollection(scope, fromScopeId, move, { withEmbeddings: true, dropStale: () => true });
    const stillFiled = [...this.traceCache.values()].some(
      (trace) => trace.isActive && trace.scope === scope && trace.scopeId === fromScopeId,
    );
    if (!stillFiled) this.knownScopes.delete(scopeKey(scope, fromScopeId));
    return moved;
  }

  /**
   * Puts this store's Brain in the encoded form a learning layer reads the first time a layer opens it
   * ({@link refileBrainScopeIds}). Once the re-file has committed, every live store on the Brain in this process, this
   * one included, moves what it holds of the traces the re-file moved, and of those alone: a row filed under an old id
   * after the re-file is a namespaced learner's, and stays where it is. Then, whoever re-filed the Brain (this call,
   * another handle or another process), this store follows the Brain's rows: each trace it holds under a `user` or
   * `persona` id that the encoded form would change moves to the scope id its row holds, and one whose row holds the
   * id as it is stays, since a namespaced id holds a `/` too. A hydration under way loads its rows as the Brain holds
   * them after the re-file. Until a store follows, a read of an old id does not return a trace whose row moved. A store
   * with no Brain has nothing to re-file.
   *
   * @returns How many Brain rows this call's re-file moved: none when the Brain held the record already.
   * @throws When the re-file fails (its transaction rolls back, and a later call re-files the Brain), or when this
   *   store cannot read the rows of the traces it holds or move one into its new collection.
   */
  async ensureEncodedScopeIds(): Promise<number> {
    this.beginOperation();
    const brain = this.brain;
    if (!brain) return 0;
    const result = await refileBrainScopeIds(brain);
    // The re-file's own move of this store's traces is reported, not thrown; this pass makes a move that failed there,
    // or one another handle or process made, and throws when it cannot.
    await this.followBrainRows(brain);
    return result.alreadyEncoded ? 0 : result.moved.reduce((sum, pair) => sum + pair.traces, 0);
  }

  /**
   * Follows the Brain's rows after a re-file, whoever made it ({@link ensureEncodedScopeIds}): once the hydrations
   * under way have loaded what they read, each trace this store holds under a `user` or `persona` id that the encoded
   * form would change is read against its Brain row, and one whose row is filed under another scope id moves there
   * ({@link followRefiledTraceWithTraceLock}). One whose row holds the id as it is stays: a namespaced id holds a `/`
   * too, and an id this store holds is never encoded again.
   *
   * @throws When the rows cannot be read, or a trace cannot move into its new collection.
   */
  private async followBrainRows(brain: import('./Brain.js').Brain): Promise<void> {
    const namespace = this.coordinationNamespace;
    // A hydration that read a row before the re-file reads it again before it loads it.
    getNamespaceCoordinator(namespace).refileEpoch += 1;
    await this.settleHydrations();
    const candidates = [...this.traceCache.values()].filter(
      (trace) =>
        (trace.scope === 'user' || trace.scope === 'persona') &&
        typeof trace.scopeId === 'string' &&
        trace.scopeId !== '' &&
        encodePlainScopeId(trace.scope, trace.scopeId) !== trace.scopeId,
    );
    if (candidates.length === 0) return;
    const { ok, rows } = await this.getDurableTraceRows(candidates.map((trace) => trace.id), brain);
    if (!ok) {
      throw new Error('MemoryStore.ensureEncodedScopeIds: could not read the Brain rows of the traces this store holds');
    }
    for (const trace of candidates) {
      const row = rows.get(trace.id);
      if (!row || row.scope !== trace.scope) continue;
      const to = rowScopeId(row);
      if (to === '' || to === trace.scopeId) continue;
      const moved: RefiledTrace = { id: trace.id, scope: trace.scope, from: trace.scopeId, to };
      await withTraceOperation(namespace, trace.id, 'normal', async ({ blockedByDelete }) => {
        if (blockedByDelete) return;
        await this.followRefiledTraceWithTraceLock(moved);
      });
    }
  }

  /**
   * Moves what this store holds of the traces a Brain's re-file moved ({@link followBrainRefile}): once the hydrations
   * under way have loaded what they read, each trace it holds under the old id moves with its vector document and its
   * knowledge-graph copy ({@link followRefiledTraceWithTraceLock}), and the old collection's documents of the other
   * moved traces go, since their rows are filed under the new id.
   *
   * @throws When a trace it holds cannot move into its new collection; the traces before it stay moved.
   */
  private async followRefileLocally(traces: readonly RefiledTrace[]): Promise<void> {
    await this.settleHydrations();
    const namespace = this.coordinationNamespace;
    const unheld = new Map<string, string[]>();
    for (const moved of traces) {
      const cached = this.traceCache.get(moved.id);
      if (cached && cached.scope === moved.scope && cached.scopeId === moved.from) {
        await withTraceOperation(namespace, moved.id, 'normal', async ({ blockedByDelete }) => {
          if (blockedByDelete) return;
          await this.followRefiledTraceWithTraceLock(moved);
        });
        continue;
      }
      const collection = collectionName(this.config.collectionPrefix, moved.scope as MemoryScope, moved.from);
      const ids = unheld.get(collection) ?? [];
      ids.push(moved.id);
      unheld.set(collection, ids);
    }
    for (const [collection, ids] of unheld) await this.deleteMovedDocuments(collection, ids);
  }

  /**
   * Moves one trace a Brain's re-file moved that this store holds under the old id, inside the trace's operation: a
   * live trace's vector document moves into the new collection, with the vector the store holds, its row's, or a new
   * embedding; then the store's copy takes the new id, and the trace's knowledge-graph copy is recorded again under it
   * where the graph holds one under another ({@link followGraphCopy}). A trace the store no longer holds under the old
   * id is left as it is, and so is one whose Brain row is gone, deleted for good by another store or process once the
   * re-file committed: its words go into no collection.
   *
   * @returns Whether it moved the trace.
   */
  private async followRefiledTraceWithTraceLock(moved: RefiledTrace): Promise<boolean> {
    const scope = moved.scope as MemoryScope;
    const held = this.traceCache.get(moved.id);
    if (!held || held.scope !== scope || held.scopeId !== moved.from) return false;
    let rowEmbedding: unknown;
    let durableRow: MemoryTraceRow | undefined;
    if (this.brain) {
      const durable = await this.getDurableTraceRows([moved.id]);
      // A trace whose row is gone was deleted for good once the re-file committed, by another store or process: none
      // of its words go into the new collection or the graph.
      if (durable.ok && !durable.rows.has(moved.id)) return false;
      durableRow = durable.rows.get(moved.id);
      rowEmbedding = durableRow?.embedding;
    }
    const live = held.isActive && !this.tombstonedTraceIds.has(moved.id);
    const trace: MemoryTrace = { ...held, scope, scopeId: moved.to };
    let embedding: number[] | undefined;
    if (live) {
      embedding = await this.writeMovedDocument(trace, rowEmbedding, 'ensureEncodedScopeIds');
      await this.deleteMovedDocument(
        collectionName(this.config.collectionPrefix, scope, moved.from),
        moved.id,
        'ensureEncodedScopeIds',
      );
    }
    held.scopeId = moved.to;
    held.updatedAt = Date.now();
    if (embedding) this.embeddingCache.set(moved.id, embedding);
    if (held.isActive) this.registerScope(scope, moved.to);
    // The copy moved in place: a listener files it again under the new id.
    this.notifyServing(held);
    if (live) await this.followGraphCopy(trace, embedding);
    // Remove old-scope `co_occurs` activation edges (e.g. `user:a/b`) and rebuild them under the
    // migrated scope ID (`user:a%2Fb`) so entity bridge boosts survive scope-ID migration.
    await this.rebuildEntityGraphEdgesAfterRefile(trace, scopeKey(scope, moved.from), live, held, durableRow);
    return true;
  }

  /**
   * Records a moved trace's knowledge-graph copy again under the scope id it moved to, where the graph holds a copy
   * filed under another: the Brain's own SQL graph had its copies moved with the rows by the re-file, and keeps them,
   * with the relations that name them, as they are. A trace with no copy gets none.
   */
  private async followGraphCopy(trace: MemoryTrace, embedding: number[] | undefined): Promise<void> {
    const graph = this.config.knowledgeGraph;
    if (typeof graph.deleteMemories !== 'function') return;
    try {
      const copy = await graph.getMemory(copyKey(trace.id));
      if ((copy?.context as { scopeId?: unknown } | undefined)?.scopeId === trace.scopeId) return;
      if ((await graph.deleteMemories({ traceIds: [trace.id] })) > 0) await this.recordGraphCopy(trace, embedding);
    } catch {
      // The copy stays under the old id, where a delete by the trace's id still finds it.
    }
  }

  /** Waits for the hydrations under way to load what they read: the whole-brain one and each per-scope one. */
  private async settleHydrations(): Promise<void> {
    await Promise.allSettled([...(this.brainHydration ? [this.brainHydration] : []), ...this.scopeHydrations]);
  }

  /**
   * Deletes from the collection a Brain's re-file moved them out of the documents of moved traces this store does not
   * hold there, a page at a time. A delete the index fails is reported, not thrown: a read of the old id skips and
   * deletes such a document, since its row is filed under the new id.
   */
  private async deleteMovedDocuments(collection: string, traceIds: readonly string[]): Promise<void> {
    const vectorStore = this.config.vectorStore;
    try {
      if (vectorStore.collectionExists && !(await vectorStore.collectionExists(collection))) return;
    } catch {
      // An index that cannot say whether it holds the collection: the delete finds out.
    }
    let failed = 0;
    for (let offset = 0; offset < traceIds.length; offset += MOVED_DOCUMENT_DELETE_PAGE_SIZE) {
      const page = traceIds.slice(offset, offset + MOVED_DOCUMENT_DELETE_PAGE_SIZE);
      try {
        failed += (await vectorStore.delete(collection, page))?.failedCount ?? 0;
      } catch {
        failed += page.length;
      }
    }
    if (failed > 0) {
      console.warn(
        `[MemoryStore] could not delete ${failed} documents of traces a Brain's re-file moved from the collection they ` +
          'moved out of; a read of the old scope id skips and deletes them, since their rows are filed under the new one',
      );
    }
  }

  /**
   * Moves one trace of {@link refileScope}, inside the trace's operation. A trace no longer filed under the old id, in
   * the Brain or in this store, is left as it is. A trace this store holds under the old id whose row is filed under
   * the new id already (a move of this scope that wrote the row and stopped before the vector) moves with its vector
   * document; one whose row is filed under another scope or a third id (a move another store or process made) stays as
   * this store holds it, and so does one whose row is gone, before the move or while it runs (a delete for good another
   * store or process made): its words go into no collection.
   *
   * @returns Whether it moved the trace.
   */
  private async refileTraceWithTraceLock(
    traceId: string,
    scope: MemoryScope,
    fromScopeId: string,
    toScopeId: string,
    brain: import('./Brain.js').Brain | null,
  ): Promise<boolean> {
    let read: (MemoryTraceRow & { scope_id: string | null }) | null | undefined;
    let row: (MemoryTraceRow & { scope_id: string | null }) | null = null;
    if (brain) {
      read = await brain.get<MemoryTraceRow & { scope_id: string | null }>(
        `SELECT id, type, scope, content, embedding, strength, created_at,
                last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id
           FROM ${brain.tables.memory_traces}
          WHERE brain_id = ? AND id = ?`,
        [brain.brainId, traceId],
      );
      // A trace with no row was deleted for good, by this store or another writer: none of its words go into the new
      // collection or the graph.
      if (!read) return false;
      const filed = read.scope === scope ? (read.scope_id ?? '') : undefined;
      if (filed !== fromScopeId && filed !== toScopeId) return false;
      if (filed === fromScopeId) row = read;
    }
    const cached = this.traceCache.get(traceId);
    const held = cached && cached.scope === scope && cached.scopeId === fromScopeId ? cached : undefined;
    if (!row && !held) return false;
    const live = !this.tombstonedTraceIds.has(traceId) && (read ? read.deleted !== 1 : held!.isActive);
    // A deleted trace with no row left under the old id to move stays as it is.
    if (!row && !live) return false;
    const trace: MemoryTrace = { ...(held ?? this.rowToTrace(row!)), scope, scopeId: toScopeId };
    const fromCollection = collectionName(this.config.collectionPrefix, scope, fromScopeId);

    // The row moves first, as a Brain's re-file moves its rows. A document in the new collection whose row still named
    // the old id would be stale to a store on the same Brain or index that reads the new id meanwhile, and such a store
    // deletes a stale document it reads ({@link query}, {@link getByScope}); with the row moved, it finds no document
    // there yet, and the old collection's document is stale.
    if (row && brain) {
      if (await this.refileRow(brain, row.metadata, traceId, scope, fromScopeId, toScopeId)) {
        // A hydration that read this row before the move reads it again before it loads it.
        getNamespaceCoordinator(this.coordinationNamespace).refileEpoch += 1;
      } else {
        // Another writer moved the row meanwhile: to the new id, a move of this scope, which this one finishes; to
        // another scope or a third id, a move this one leaves. A row deleted meanwhile was deleted for good.
        const moved = await brain.get<{ scope: string; scope_id: string | null }>(
          `SELECT scope, scope_id FROM ${this.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
          [brain.brainId, traceId],
        );
        if (!moved || moved.scope !== scope || (moved.scope_id ?? '') !== toScopeId) return false;
      }
    }

    // A live trace this store holds takes its document into the new collection. When that fails, its row is filed
    // under the new id already, this store reads the trace under neither id, and a call made again moves the document.
    let embedding: number[] | undefined;
    if (live && held) embedding = await this.writeMovedDocument(trace, read?.embedding, 'refileScope');

    if (live) await this.deleteMovedDocument(fromCollection, traceId);
    if (held) {
      held.scopeId = toScopeId;
      held.updatedAt = Date.now();
      if (embedding) this.embeddingCache.set(traceId, embedding);
      if (held.isActive) this.registerScope(scope, toScopeId);
      // The copy moved in place: a listener files it again under the new id.
      this.notifyServing(held);
    }

    // The copy follows its trace where the graph holds one; a trace with no copy gets none.
    if (live) {
      let copies = 0;
      try {
        copies = (await this.config.knowledgeGraph.deleteMemories?.({ traceIds: [traceId] })) ?? 0;
      } catch {
        // The copy stays under the old id, where a delete by the trace's id still finds it.
      }
      if (copies > 0) await this.recordGraphCopy(trace, embedding ?? blobToEmbedding(read?.embedding) ?? undefined);
    }

    // Always remove old-scope Layer 1 entity `co_occurs` edges (even if activation is disabled on this handle)
    // so persisted rows from earlier runs cannot linger under the source scope; only re-ingest when activation is on.
    await this.rebuildEntityGraphEdgesAfterRefile(trace, scopeKey(scope, fromScopeId), live, held, read ?? undefined);
    return true;
  }

  /**
   * Removes Layer 1 entity `co_occurs` edges filed under `fromScopeKey` and rebuilds them under
   * `trace`'s destination scope when graph activation is enabled and the trace is live.
   * Shared by explicit `refileScope()` and Brain scope-ID migration (`ensureEncodedScopeIds()`).
   */
  private async rebuildEntityGraphEdgesAfterRefile(
    trace: MemoryTrace,
    fromScopeKey: string,
    live: boolean,
    held?: MemoryTrace,
    read?: Pick<MemoryTraceRow, 'metadata'>,
  ): Promise<void> {
    const oldEntities = held?.entities ?? trace.entities;
    await this.removeEntityGraphEdgesForTraces([
      {
        traceId: trace.id,
        entities: oldEntities.length > 0 ? oldEntities : extractEntities(trace.content),
        scopeKeys: [fromScopeKey],
      },
    ]);
    if (this.config.enableGraphActivation && live) {
      if (trace.entities.length === 0 && read) {
        const meta = read.metadata ? safeParseJson<Record<string, unknown>>(read.metadata) : undefined;
        if (!Array.isArray(meta?.entities)) {
          trace.entities = extractEntities(trace.content);
          if (held) held.entities = [...trace.entities];
        }
      }
      await this.ingestEntityGraph(trace);
    }
  }

  /**
   * Writes a moved trace's Brain row under its new scope id: the column and the metadata's `scopeId`. The update
   * compares the metadata with what was read, so a write another writer made to the row since is read again and kept,
   * three reads at most. A row gone or filed elsewhere meanwhile is left as it is.
   *
   * @returns Whether it wrote the row.
   * @throws When the row changed under each of three reads.
   */
  private async refileRow(
    brain: import('./Brain.js').Brain,
    metadata: string | null,
    traceId: string,
    scope: MemoryScope,
    fromScopeId: string,
    toScopeId: string,
  ): Promise<boolean> {
    let current = metadata;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const next = parseTraceMetadata(current);
      next.scopeId = toScopeId;
      const result = await brain.run(
        `UPDATE ${brain.tables.memory_traces} SET scope_id = ?, metadata = ?
          WHERE brain_id = ? AND id = ? AND scope = ? AND scope_id = ? AND ${current === null ? 'metadata IS NULL' : 'metadata = ?'}`,
        [toScopeId, JSON.stringify(next), brain.brainId, traceId, scope, fromScopeId, ...(current === null ? [] : [current])],
      );
      if (result.changes > 0) return true;
      const reread = await brain.get<{ scope: string; scope_id: string | null; metadata: string | null }>(
        `SELECT scope, scope_id, metadata FROM ${this.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
        [brain.brainId, traceId],
      );
      if (!reread || reread.scope !== scope || (reread.scope_id ?? '') !== fromScopeId) return false;
      current = reread.metadata;
    }
    throw new Error(`MemoryStore.refileScope: trace ${traceId}'s row changed under each of three reads while it moved`);
  }

  /**
   * Writes a moved trace's vector document into the collection of the scope id it moved to (`trace.scopeId`), with the
   * vector the store holds, the one its Brain row holds, or a new embedding of its text.
   *
   * @param operation - The public call the move serves, named in an error.
   * @returns The vector it wrote.
   * @throws When no vector can be had, or the vector index refuses the document.
   */
  private async writeMovedDocument(trace: MemoryTrace, rowEmbedding: unknown, operation: string): Promise<number[]> {
    const embedding =
      this.embeddingCache.get(trace.id) ?? blobToEmbedding(rowEmbedding) ?? (await this.embedText(trace.content));
    if (!embedding) {
      throw new Error(`MemoryStore.${operation}: the embedding manager returned no vector for trace ${trace.id}`);
    }
    const toCollection = collectionName(this.config.collectionPrefix, trace.scope, trace.scopeId);
    try {
      const exists = this.config.vectorStore.collectionExists
        ? await this.config.vectorStore.collectionExists(toCollection)
        : true;
      if (!exists) {
        await this.config.vectorStore.createCollection?.(
          toCollection,
          this.config.embeddingDimension ?? embedding.length,
          { overwriteIfExists: false },
        );
      }
    } catch {
      // Some providers auto-create collections.
    }
    const result = await this.config.vectorStore.upsert(toCollection, [
      { id: trace.id, textContent: trace.content, embedding, metadata: traceToMetadata(trace, this.persistsAccessState) },
    ]);
    if ((result?.failedCount ?? 0) > 0) {
      throw new Error(`MemoryStore.${operation}: the vector index refused trace ${trace.id} in its new collection`);
    }
    return embedding;
  }

  /**
   * Deletes a moved trace's document from the collection it left; a delete the index fails is reported, not thrown.
   *
   * @param operation - The public call the move serves, named in the report.
   */
  private async deleteMovedDocument(collection: string, traceId: string, operation = 'refileScope'): Promise<void> {
    const vectorStore = this.config.vectorStore;
    try {
      if (vectorStore.collectionExists && !(await vectorStore.collectionExists(collection))) return;
      const result = await vectorStore.delete(collection, [traceId]);
      if ((result?.failedCount ?? 0) === 0) return;
    } catch {
      // Reported below.
    }
    console.warn(
      `[MemoryStore] ${operation} could not delete trace ${traceId}'s document from the collection it moved out of; ` +
        'recall under the old scope id skips it, since the store holds the trace under the new one',
    );
  }

  /** The embedding of a text, or `undefined` when the embedding manager returns no usable vector. */
  private async embedText(text: string): Promise<number[] | undefined> {
    const response = await this.config.embeddingManager.generateEmbeddings({ texts: text });
    const embedding = response.embeddings[0];
    return isUsableEmbedding(embedding) ? embedding : undefined;
  }

  /**
   * A zero vector of the size of the vectors in this store's collections ({@link resolveVectorSize}), for a read of
   * a collection that matches no text. An index refuses a query vector of another size, and the read finds nothing.
   */
  private async zeroQueryVector(): Promise<number[]> {
    return new Array<number>(await this.resolveVectorSize()).fill(0);
  }

  /**
   * The size of the vectors in this store's collections: the configured `embeddingDimension`; else the embedding
   * model's, as the embedding manager reports it (`getEmbeddingDimension()`); else the length of one probe embedding;
   * else 1536. A measured size is kept for the store's life; a measurement that failed is tried again by the next
   * read.
   */
  private async resolveVectorSize(): Promise<number> {
    const configured = this.config.embeddingDimension;
    if (isVectorSize(configured)) return configured;
    this.measuredVectorSize ??= this.measureVectorSize();
    const measuring = this.measuredVectorSize;
    const measured = await measuring;
    if (measured !== undefined) return measured;
    if (this.measuredVectorSize === measuring) this.measuredVectorSize = undefined;
    return 1536;
  }

  /** The embedding model's vector size, as its manager reports it or as one probe embedding measures it. */
  private async measureVectorSize(): Promise<number | undefined> {
    const embeddingManager = this.config.embeddingManager;
    try {
      const reported = await embeddingManager.getEmbeddingDimension();
      if (isVectorSize(reported)) return reported;
    } catch {
      // A manager that cannot report its model's size; one embedding measures it.
    }
    try {
      const probe = await embeddingManager.generateEmbeddings({ texts: 'dimension probe' });
      const embedding = probe.embeddings[0];
      if (isUsableEmbedding(embedding)) return embedding.length;
    } catch {
      // The embedding model cannot be reached; the next read measures again.
    }
    return undefined;
  }

  /**
   * Re-upsert a trace's metadata to the vector store using the cached
   * embedding. Used by consolidation when a mutation to the in-memory
   * trace (e.g. `provenance.contradictedBy`, `provenance.lastVerifiedAt`)
   * needs to survive a process restart without paying for re-embedding.
   *
   * No-ops silently when the trace or its embedding is not cached; the
   * caller should `getTrace` first or accept that an uncached trace will
   * not be durably updated.
   */
  async persistTraceMetadata(traceId: string): Promise<void> {
    this.beginOperation();
    const namespace = this.coordinationNamespace;
    await withTraceOperation(
      namespace,
      traceId,
      'normal',
      async ({ blockedByDelete, isDeletePending }) => {
        if (blockedByDelete) return;
        await this.persistTraceMetadataWithTraceLock(traceId, isDeletePending);
      },
    );
  }

  /**
   * Atomically stamps `structuredData.exchange.nextTraceId = nextTraceId` onto `prevTraceId`
   * under `prevTraceId`'s per-trace operation lock and Brain transaction, verifying scope,
   * user/subject attribution, `episodeGroupId`, and `nextTraceId` slot availability against
   * the authoritative durable row (or warm cache on in-memory-only stores).
   */
  async linkNextExchangeTrace(
    prevTraceId: string,
    nextTraceId: string,
    expected: {
      scope: MemoryScope;
      scopeId: string;
      turnUserId: string | null;
      episodeGroupId: string;
      filingSubject: { kind: string; id: string } | null;
    },
  ): Promise<boolean> {
    if (!prevTraceId || !nextTraceId || prevTraceId === nextTraceId) return false;
    this.beginOperation();
    const namespace = this.coordinationNamespace;
    return withTraceOperation(
      namespace,
      prevTraceId,
      'normal',
      async ({ blockedByDelete, isDeletePending }) => {
        if (
          blockedByDelete ||
          isDeletePending() ||
          this.tombstonedTraceIds.has(prevTraceId) ||
          hasDeletedTrace(namespace, prevTraceId)
        ) {
          return false;
        }
        const cached = this.traceCache.get(prevTraceId);
        if (cached && !cached.isActive) return false;

        const isNextTargetReusable = (existingNextId: string | undefined): boolean => {
          if (!existingNextId) return true;
          if (this.isDeleted(existingNextId)) return true;
          if (this.traceCache.get(existingNextId)?.isActive === false) return true;
          return false;
        };

        const brain = this.brain;
        let linked = false;
        let syncedCached = false;
        if (brain) {
          await this.runBrainTransaction(brain, async (tx) => {
            const row = await tx.get<MemoryTraceRow>(
              `SELECT *
                 FROM ${brain.tables.memory_traces}
                WHERE brain_id = ? AND id = ? AND deleted = 0`,
              [brain.brainId, prevTraceId],
            );
            if (!row) return;
            const nextMeta = parseTraceMetadata(row.metadata);
            const effectiveScopeId = rowScopeId(row);
            if (row.scope !== expected.scope || effectiveScopeId !== expected.scopeId) return;

            const rowTurnUser =
              typeof nextMeta.turnUserId === 'string' && nextMeta.turnUserId.length > 0
                ? nextMeta.turnUserId
                : null;
            if (rowTurnUser !== expected.turnUserId) return;

            const rowFiling = filingInMetadata(nextMeta);
            const rowSubject = rowFiling ? rowFiling.subject : null;
            if (Boolean(rowSubject) !== Boolean(expected.filingSubject)) return;
            if (
              rowSubject &&
              expected.filingSubject &&
              (rowSubject.kind !== expected.filingSubject.kind ||
                rowSubject.id !== expected.filingSubject.id)
            ) {
              return;
            }

            const existingRowSd = isJsonObject(nextMeta.structuredData)
              ? nextMeta.structuredData
              : {};
            const prevSeenForRow = cached ? this.rowSeen.get(cached) : undefined;
            const cachedMatchesRowVersion = cached
              ? sameRowFields(rowFieldsOf(row), prevSeenForRow ?? cached)
              : false;
            if (cached && cachedMatchesRowVersion && !this.embeddingCache.has(prevTraceId)) {
              const decoded = blobToEmbedding(row.embedding);
              if (decoded && isUsableEmbedding(decoded)) {
                this.embeddingCache.set(prevTraceId, decoded);
              }
            }
            const rowEx = isJsonObject(existingRowSd.exchange)
              ? existingRowSd.exchange
              : cached && cachedMatchesRowVersion && isJsonObject(cached.structuredData?.exchange)
                ? (cached.structuredData.exchange as Record<string, unknown>)
                : undefined;
            if (!rowEx || rowEx.episodeGroupId !== expected.episodeGroupId) return;

            const existingNextId =
              typeof rowEx.nextTraceId === 'string' && rowEx.nextTraceId.length > 0
                ? rowEx.nextTraceId
                : undefined;
            if (!isNextTargetReusable(existingNextId)) {
              const targetRow = await tx.get<{ deleted: number }>(
                `SELECT deleted FROM ${brain.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
                [brain.brainId, existingNextId!],
              );
              if (targetRow && Number(targetRow.deleted ?? 0) === 0) return;
            }

            const baselineRowSdDigest = structuredDataDigestFromObject(existingRowSd);
            const updatedExchange: Record<string, unknown> = {
              ...rowEx,
              nextTraceId,
            };
            const updatedSd: Record<string, unknown> = {
              ...existingRowSd,
              exchange: updatedExchange,
            };
            delete updatedSd.mechanismMetadata;
            nextMeta.structuredData = updatedSd;
            const nextMetaJson = JSON.stringify(nextMeta);
            await tx.run(
              `UPDATE ${brain.tables.memory_traces}
                  SET metadata = ?
                WHERE brain_id = ? AND id = ? AND deleted = 0`,
              [nextMetaJson, brain.brainId, prevTraceId],
            );
            linked = true;

            if (cached) {
              const updatedRow: MemoryTraceRow = {
                ...row,
                metadata: nextMetaJson,
                created_at: Number(row.created_at),
              };
              const prevSeen = this.rowSeen.get(cached);
              const fieldsMatchCached = sameRowFields(rowFieldsOf(updatedRow), prevSeen ?? cached);
              if (fieldsMatchCached) {
                const baselineSdDigest = prevSeen
                  ? prevSeen.structuredDataDigest
                  : baselineRowSdDigest;
                this.applyDurableStructuredData(
                  cached,
                  updatedRow,
                  prevSeen ?? cached,
                  baselineSdDigest,
                );
                const keptStatement = prevSeen
                  ? { policy: prevSeen.policy, provenance: prevSeen.provenance }
                  : rowStatementOf(updatedRow);
                this.rowSeen.set(
                  cached,
                  seenRowOf(
                    rowFieldsOf(updatedRow),
                    keptStatement,
                    prevSeen?.supersessionDigest ?? supersessionDigestOfRow(updatedRow),
                    structuredDataDigestOfRow(updatedRow),
                  ),
                );
                syncedCached = true;
              }
            }
            this.recordLocalTraceMutation(syncedCached ? cached : undefined);
          });
        } else {
          if (!cached || !cached.isActive) return false;
          if (cached.scope !== expected.scope || cached.scopeId !== expected.scopeId) return false;
          if ((cached.turnUserId ?? null) !== expected.turnUserId) return false;
          const cachedSubject = cached.filing ? cached.filing.subject : null;
          if (Boolean(cachedSubject) !== Boolean(expected.filingSubject)) return false;
          if (
            cachedSubject &&
            expected.filingSubject &&
            (cachedSubject.kind !== expected.filingSubject.kind ||
              cachedSubject.id !== expected.filingSubject.id)
          ) {
            return false;
          }
          const prevExchange = isJsonObject(cached.structuredData?.exchange)
            ? (cached.structuredData.exchange as Record<string, unknown>)
            : undefined;
          if (!prevExchange || prevExchange.episodeGroupId !== expected.episodeGroupId) return false;
          const existingNextId =
            typeof prevExchange.nextTraceId === 'string' && prevExchange.nextTraceId.length > 0
              ? prevExchange.nextTraceId
              : undefined;
          if (!isNextTargetReusable(existingNextId)) return false;

          cached.structuredData = {
            ...(isJsonObject(cached.structuredData) ? cached.structuredData : {}),
            exchange: {
              ...prevExchange,
              nextTraceId,
            },
          };
          this.recordLocalTraceMutation(cached);
          linked = true;
          syncedCached = true;
        }

        if (linked && cached && syncedCached) {
          await this.refreshVectorMetadataBestEffort(cached, isDeletePending);
          if (!isDeletePending()) this.notifyServing(cached);
        }
        return linked;
      },
    );
  }

  private runBrainTransaction<T>(
    brain: import('./Brain.js').Brain,
    fn: (tx: StorageAdapter) => Promise<T>,
  ): Promise<T> {
    const adapter = brain.adapter;
    if (!adapter) return brain.transaction(fn);
    if (heldBarrier(adapter)) return runInBarrierSavepoint(adapter, fn);
    const activeTrx = activeTransactionOf(adapter);
    if (activeTrx) return runWithSavepoint(activeTrx, fn);
    return brain.transaction(fn);
  }

  private async persistTraceMetadataWithTraceLock(
    traceId: string,
    isDeletePending: () => boolean,
  ): Promise<void> {
    const trace = this.traceCache.get(traceId);
    if (
      this.tombstonedTraceIds.has(traceId) ||
      !trace?.isActive ||
      isDeletePending()
    ) {
      return;
    }

    const brain = this.brain;
    if (brain) {
      await this.runBrainTransaction(brain, async (tx) => {
        const row = await tx.get<{ content: string; type: string; created_at: number; metadata: string | null }>(
          `SELECT content, type, created_at, metadata
             FROM ${brain.tables.memory_traces}
            WHERE brain_id = ? AND id = ? AND deleted = 0`,
          [brain.brainId, traceId],
        );
        if (!row) return;
        const nextMeta = parseTraceMetadata(row.metadata);
        const prevSeen = this.rowSeen.get(trace);
        const existingProv = isJsonObject(nextMeta.provenance) ? nextMeta.provenance : {};
        nextMeta.provenance = {
          ...existingProv,
          ...trace.provenance,
        };
        if (trace.provenance.contradictedBy === undefined) {
          delete (nextMeta.provenance as Record<string, unknown>).contradictedBy;
        }
        if (trace.provenance.lastVerifiedAt === undefined) {
          delete (nextMeta.provenance as Record<string, unknown>).lastVerifiedAt;
        }

        // Codex P1 #2: Reconcile durable supersession fields from the SQL row before writing
        // when this store did NOT intentionally mutate `trace`'s supersession fields since last read,
        // preventing a warm sibling store's unrelated metadata refresh from clobbering `supersededBy`/`supersedes`.
        const rowSupersession = parseSupersessionMetadata(nextMeta);
        const rowDigest = supersessionDigestFromFields(rowSupersession);
        const traceDigest = supersessionDigestOfTrace(trace);
        const seenDigest = prevSeen?.supersessionDigest ?? '';
        const callerMutatedSupersession = traceDigest !== seenDigest;

        let effectiveSupersession: ParsedSupersessionFields;
        if (!callerMutatedSupersession) {
          effectiveSupersession = rowSupersession;
          if (
            rowDigest !== traceDigest &&
            sameRowFields(rowFieldsOf(row), prevSeen ?? trace)
          ) {
            applySupersessionFieldsToTrace(trace, rowSupersession);
          }
        } else if (rowDigest !== seenDigest) {
          // Both local trace and durable row advanced: merge non-destructively, preferring durable `supersededBy`.
          const mergedSlots = new Set<string>([
            ...(rowSupersession.supersededSlots ?? []),
            ...(trace.supersededSlots ?? []),
          ]);
          const mergedSupersedesMap = new Map<string, TraceSupersessionRecord>();
          for (const item of [
            ...(rowSupersession.supersedes ?? []),
            ...(trace.supersedes ?? []),
          ]) {
            mergedSupersedesMap.set(`${item.traceId}\0${item.factKey ?? ''}`, { ...item });
          }
          const mergedLinksMap = new Map<string, TraceSupersededSlotLink>();
          for (const link of [
            ...(rowSupersession.supersededSlotLinks ?? []),
            ...(trace.supersededSlotLinks ?? []),
          ]) {
            mergedLinksMap.set(`${link.traceId}\0${link.factKey}`, { ...link });
          }
          effectiveSupersession = {
            ...(rowSupersession.supersededBy ?? trace.supersededBy
              ? { supersededBy: rowSupersession.supersededBy ?? trace.supersededBy }
              : {}),
            ...(rowSupersession.supersededAt ?? trace.supersededAt
              ? { supersededAt: rowSupersession.supersededAt ?? trace.supersededAt }
              : {}),
            ...(mergedSlots.size > 0 ? { supersededSlots: [...mergedSlots] } : {}),
            ...(mergedSupersedesMap.size > 0
              ? { supersedes: [...mergedSupersedesMap.values()] }
              : {}),
            ...(mergedLinksMap.size > 0
              ? { supersededSlotLinks: [...mergedLinksMap.values()] }
              : {}),
            ...((trace.factSlots && trace.factSlots.length > 0) ||
            (rowSupersession.factSlots && rowSupersession.factSlots.length > 0)
              ? {
                  factSlots: (trace.factSlots && trace.factSlots.length > 0
                    ? trace.factSlots
                    : rowSupersession.factSlots!
                  ).map((s) => ({ ...s })),
                }
              : {}),
          };
          if (sameRowFields(rowFieldsOf(row), prevSeen ?? trace)) {
            applySupersessionFieldsToTrace(trace, effectiveSupersession);
          }
        } else {
          effectiveSupersession = {
            supersededBy: trace.supersededBy,
            supersededAt: trace.supersededAt,
            supersededSlots: trace.supersededSlots,
            supersedes: trace.supersedes,
            supersededSlotLinks: trace.supersededSlotLinks,
            factSlots: trace.factSlots,
          };
        }

        writeSupersessionFieldsToMetadata(nextMeta, effectiveSupersession);
        const seenSdDigest = prevSeen?.structuredDataDigest ?? '';
        const traceSdDigest = structuredDataDigestOfTrace(trace);
        if (
          traceSdDigest !== seenSdDigest &&
          sameRowFields(rowFieldsOf(row), prevSeen ?? trace)
        ) {
          const existingRowSd = isJsonObject(nextMeta.structuredData)
            ? nextMeta.structuredData
            : {};
          const seenSd = seenSdDigest ? parseTraceMetadata(seenSdDigest) : {};
          const traceSd = isJsonObject(trace.structuredData) ? trace.structuredData : {};
          // Three-way merge against previously observed structuredData (`seenSd`) so unchanged
          // cached fields never overwrite concurrent durable updates (e.g. `nextTraceId` added by another writer).
          const mergedSd: Record<string, unknown> = {
            ...existingRowSd,
          };
          const candidateKeys = new Set<string>([
            ...Object.keys(seenSd),
            ...Object.keys(traceSd),
          ]);
          for (const key of candidateKeys) {
            if (
              key === 'mechanismMetadata' ||
              key === '__proto__' ||
              key === 'constructor' ||
              key === 'prototype'
            ) {
              continue;
            }
            const prevValJson =
              seenSd[key] !== undefined ? JSON.stringify(seenSd[key]) : undefined;
            const nextValJson =
              traceSd[key] !== undefined ? JSON.stringify(traceSd[key]) : undefined;
            if (nextValJson !== prevValJson) {
              if (traceSd[key] === undefined) {
                delete mergedSd[key];
              } else if (isJsonObject(traceSd[key]) && isJsonObject(existingRowSd[key])) {
                const seenSub = isJsonObject(seenSd[key]) ? seenSd[key] : {};
                const traceSub = traceSd[key] as Record<string, unknown>;
                const subMerged: Record<string, unknown> = {
                  ...(existingRowSd[key] as Record<string, unknown>),
                };
                for (const subKey of new Set([
                  ...Object.keys(seenSub),
                  ...Object.keys(traceSub),
                ])) {
                  if (
                    subKey === '__proto__' ||
                    subKey === 'constructor' ||
                    subKey === 'prototype'
                  ) {
                    continue;
                  }
                  const prevSub =
                    seenSub[subKey] !== undefined ? JSON.stringify(seenSub[subKey]) : undefined;
                  const nextSub =
                    traceSub[subKey] !== undefined ? JSON.stringify(traceSub[subKey]) : undefined;
                  if (nextSub !== prevSub) {
                    if (traceSub[subKey] === undefined) delete subMerged[subKey];
                    else subMerged[subKey] = traceSub[subKey];
                  }
                }
                mergedSd[key] = subMerged;
              } else {
                mergedSd[key] = traceSd[key];
              }
            }
          }
          // Preserve durable premiseGuard quarantine from the row if present.
          if (
            isQuarantinedFromSemanticPromotion({ metadata: row.metadata, tags: null }) &&
            isJsonObject(existingRowSd.premiseGuard)
          ) {
            mergedSd.premiseGuard = {
              ...(isJsonObject(mergedSd.premiseGuard) ? mergedSd.premiseGuard : {}),
              ...existingRowSd.premiseGuard,
            };
          }
          delete mergedSd.mechanismMetadata;
          if (Object.keys(mergedSd).length > 0) {
            nextMeta.structuredData = mergedSd;
          } else {
            delete nextMeta.structuredData;
          }
          const existingMechanism = isJsonObject(trace.structuredData)
            ? trace.structuredData.mechanismMetadata
            : undefined;
          const syncedLocalSd: Record<string, unknown> = {
            ...mergedSd,
            ...(existingMechanism !== undefined ? { mechanismMetadata: existingMechanism } : {}),
          };
          trace.structuredData =
            Object.keys(syncedLocalSd).length > 0 ? syncedLocalSd : undefined;
        } else if (
          sameRowFields(rowFieldsOf(row), prevSeen ?? trace) &&
          structuredDataDigestOfRow(row) !== traceSdDigest
        ) {
          this.applyDurableStructuredData(
            trace,
            { ...row, deleted: 0 } as MemoryTraceRow,
            prevSeen ?? trace,
            seenSdDigest,
          );
        }
        const nextMetaJson = JSON.stringify(nextMeta);
        await tx.run(
          `UPDATE ${brain.tables.memory_traces}
              SET metadata = ?
            WHERE brain_id = ? AND id = ? AND deleted = 0`,
          [nextMetaJson, brain.brainId, traceId],
        );
        const updatedRow = {
          metadata: nextMetaJson,
          content: row.content,
          type: row.type,
          created_at: Number(row.created_at),
        };
        const fieldsMatchCached = sameRowFields(rowFieldsOf(updatedRow), prevSeen ?? trace);
        const keptFields = fieldsMatchCached ? rowFieldsOf(updatedRow) : (prevSeen ?? trace);
        const keptStatement = fieldsMatchCached
          ? rowStatementOf(updatedRow)
          : prevSeen
            ? { policy: prevSeen.policy, provenance: prevSeen.provenance }
            : rowStatementOf(updatedRow);
        this.rowSeen.set(
          trace,
          seenRowOf(
            keptFields,
            keptStatement,
            supersessionDigestFromFields(effectiveSupersession),
            structuredDataDigestOfRow(updatedRow),
          ),
        );
        this.recordLocalTraceMutation(trace);
      });
    }

    this.indexSupersessionLinks(trace);

    const embedding = this.embeddingCache.get(traceId);
    if (!embedding || !isUsableEmbedding(embedding)) {
      if (!isDeletePending()) this.notifyServing(trace);
      return;
    }

    const collection = collectionName(this.config.collectionPrefix, trace.scope, trace.scopeId);
    const doc: VectorDocument = {
      id: trace.id,
      textContent: trace.content,
      embedding,
      metadata: traceToMetadata(trace, this.persistsAccessState),
    };
    try {
      await this.config.vectorStore.upsert(collection, [doc]);
      if (isDeletePending() || !trace.isActive) {
        await this.config.vectorStore.delete(collection, [traceId]);
      }
      // A caller may have changed what an index of the trace holds (its tags) before persisting it.
      if (!isDeletePending()) this.notifyServing(trace);
    } catch {
      // Best-effort persistence — the durable Brain SQL write and in-memory
      // mutation already succeeded, so a vector-store failure should not kill the caller.
    }
  }

  /**
   * Atomically stamps supersession between `winnerId` and `loserId` under canonical
   * sorted per-trace locks (`idA < idB`) and a single `brain.transaction(...)`.
   *
   * Enforces:
   * - Both rows/traces live (`deleted = 0` / `isActive = true`)
   * - Identical `(scope, scopeId)`
   * - Symmetric `(winner.turnUserId ?? null) === (loser.turnUserId ?? null)`
   * - Matching `filing.subject` (`kind` and `id`) whenever either trace is mind-filed
   * - Chronological order `winner.createdAt >= loser.createdAt` (unless `options.allowOlderWinner === true`)
   *
   * Cache, `rowSeen`, and best-effort vector metadata mutate strictly AFTER SQL commit.
   * Each successful write logs the predicate (when known) and both trace ids.
   */
  async applySupersession(
    winnerId: string,
    loserId: string,
    record: TraceSupersessionRecord,
    options: ApplySupersessionOptions = {},
  ): Promise<ApplySupersessionResult> {
    this.beginOperation();
    if (!winnerId || !loserId || winnerId === loserId) {
      return { applied: false, reason: 'same_trace' };
    }
    if ((options.mode ?? 'whole-trace') === 'slot-only' && (!record.factKey || record.factKey.trim().length === 0)) {
      return { applied: false, reason: 'missing_fact_key' };
    }
    const namespace = this.coordinationNamespace;
    const [firstId, secondId] = winnerId < loserId ? [winnerId, loserId] : [loserId, winnerId];
    return withTraceOperation(namespace, firstId, 'normal', async (ctxFirst) => {
      if (ctxFirst.blockedByDelete || ctxFirst.isDeletePending()) {
        return { applied: false, reason: 'deleted_or_missing' };
      }
      return withTraceOperation(namespace, secondId, 'normal', async (ctxSecond) => {
        if (
          ctxSecond.blockedByDelete ||
          ctxSecond.isDeletePending() ||
          ctxFirst.isDeletePending() ||
          this.tombstonedTraceIds.has(winnerId) ||
          this.tombstonedTraceIds.has(loserId)
        ) {
          return { applied: false, reason: 'deleted_or_missing' };
        }
        const result = await this.applySupersessionLocked(winnerId, loserId, record, options);
        if (result.applied) {
          const predicate = record.factKey?.split(':').pop();
          memoryLog.info('memory.fact_replaced', {
            predicate: predicate && isValidPredicate(predicate) ? predicate : 'unknown',
            winnerId: safeWord(winnerId),
            loserId: safeWord(loserId),
          });
        }
        return result;
      });
    });
  }

  private async applySupersessionLocked(
    winnerId: string,
    loserId: string,
    record: TraceSupersessionRecord,
    options: ApplySupersessionOptions,
  ): Promise<ApplySupersessionResult> {
    const mode = options.mode ?? 'whole-trace';
    const maxHistory = Math.max(1, Math.floor(options.maxProvenanceHistory ?? 5));
    const allowOlderWinner = options.allowOlderWinner === true;
    const brain = this.brain;

    const buildMergedSupersedes = (
      winnerExisting: TraceSupersessionRecord[] | undefined,
      loserExisting: TraceSupersessionRecord[] | undefined,
      loserCreatedAt: number,
    ): TraceSupersessionRecord[] => {
      const normalizedHop: TraceSupersessionRecord = {
        traceId: loserId,
        currentTraceId: record.currentTraceId ?? winnerId,
        ...(record.factKey ? { factKey: record.factKey } : {}),
        previousValue: record.previousValue.slice(0, 60),
        ...(record.currentValue !== undefined ? { currentValue: record.currentValue.slice(0, 60) } : {}),
        previousTimestamp: Number.isFinite(record.previousTimestamp) ? record.previousTimestamp : loserCreatedAt,
        supersededAt: Number.isFinite(record.supersededAt) ? record.supersededAt : Date.now(),
      };
      const carriedFromLoser = (loserExisting ?? [])
        .filter((entry) => !normalizedHop.factKey || !entry.factKey || entry.factKey === normalizedHop.factKey)
        .map((entry) => ({
          ...entry,
          currentTraceId: entry.currentTraceId ?? loserId,
        }))
        .slice(-(maxHistory - 1));
      const combined = [...(winnerExisting ?? []), ...carriedFromLoser, normalizedHop];
      const deduped = new Map<string, TraceSupersessionRecord>();
      for (const item of combined) {
        const key = `${item.traceId}\0${item.factKey ?? ''}`;
        if (deduped.has(key)) deduped.delete(key);
        deduped.set(key, { ...item });
      }
      return [...deduped.values()].slice(-maxHistory);
    };

    const buildMergedSlotLinks = (
      winnerExisting: TraceSupersededSlotLink[] | undefined,
    ): TraceSupersededSlotLink[] | undefined => {
      if (!record.factKey && (!winnerExisting || winnerExisting.length === 0)) {
        return undefined;
      }
      const linksMap = new Map<string, TraceSupersededSlotLink>();
      for (const item of winnerExisting ?? []) {
        linksMap.set(`${item.traceId}\0${item.factKey}`, { ...item });
      }
      if (record.factKey) {
        linksMap.set(`${loserId}\0${record.factKey}`, {
          traceId: loserId,
          factKey: record.factKey,
        });
      }
      return linksMap.size > 0 ? [...linksMap.values()] : undefined;
    };

    // Saved facts stay as they are: another process may have added to them since the caller read the trace.
    const factSlotsToSave = (
      saved: ParsedSupersessionFields,
      extracted: TraceFactSlot[] | undefined,
    ): Pick<ParsedSupersessionFields, 'factSlots'> =>
      !saved.factSlots?.length && extracted?.length ? { factSlots: extracted.map((slot) => ({ ...slot })) } : {};

    const computeUpdatedFields = (
      winnerParsed: ParsedSupersessionFields,
      loserParsed: ParsedSupersessionFields,
      loserCreatedAt: number,
    ): { nextWinnerFields: ParsedSupersessionFields; nextLoserFields: ParsedSupersessionFields } => {
      const mergedSupersedes = buildMergedSupersedes(
        winnerParsed.supersedes,
        loserParsed.supersedes,
        loserCreatedAt,
      );
      const mergedSlotLinks = buildMergedSlotLinks(winnerParsed.supersededSlotLinks);
      const nextWinnerFields: ParsedSupersessionFields = {
        ...winnerParsed,
        supersedes: mergedSupersedes,
        ...(mergedSlotLinks ? { supersededSlotLinks: mergedSlotLinks } : {}),
        ...factSlotsToSave(winnerParsed, options.winnerFactSlots),
      };

      const nextSlotsSet = new Set(loserParsed.supersededSlots ?? []);
      if (record.factKey) nextSlotsSet.add(record.factKey);
      const nextSlots = nextSlotsSet.size > 0 ? [...nextSlotsSet] : undefined;

      const nextLoserFields: ParsedSupersessionFields =
        mode === 'slot-only'
          ? {
              ...loserParsed,
              ...(nextSlots ? { supersededSlots: nextSlots } : {}),
              ...factSlotsToSave(loserParsed, options.loserFactSlots),
            }
          : {
              ...loserParsed,
              supersededBy: winnerId,
              supersededAt: Number.isFinite(record.supersededAt) ? record.supersededAt : Date.now(),
              ...(nextSlots ? { supersededSlots: nextSlots } : {}),
              ...factSlotsToSave(loserParsed, options.loserFactSlots),
            };
      return { nextWinnerFields, nextLoserFields };
    };

    const winnerCached = this.traceCache.get(winnerId);
    const loserCached = this.traceCache.get(loserId);

    if (brain) {
      type TxOutcome =
        | { applied: false; reason: NonNullable<ApplySupersessionResult['reason']> }
        | {
            applied: true;
            winnerFields: ParsedSupersessionFields;
            loserFields: ParsedSupersessionFields;
            winnerRowInfo: { content: string; type: string; created_at: number; metadata: string };
            loserRowInfo: { content: string; type: string; created_at: number; metadata: string };
          };

      const txResult = await this.runBrainTransaction<TxOutcome>(brain, async (tx) => {
        type SupersessionRow = {
          id: string;
          type: string;
          scope: string;
          scope_id: string | null;
          content: string;
          created_at: number;
          metadata: string | null;
          deleted: number;
        };
        const selectSql = `SELECT id, type, scope, scope_id, content, created_at, metadata, deleted
                             FROM ${brain.tables.memory_traces}
                            WHERE brain_id = ? AND id = ? AND deleted = 0`;
        const winnerRow = await tx.get<SupersessionRow>(selectSql, [brain.brainId, winnerId]);
        const loserRow = await tx.get<SupersessionRow>(selectSql, [brain.brainId, loserId]);
        if (!winnerRow || !loserRow) {
          return { applied: false, reason: 'deleted_or_missing' };
        }

        const winnerScopeId = rowScopeId(winnerRow);
        const loserScopeId = rowScopeId(loserRow);
        if (winnerRow.scope !== loserRow.scope || winnerScopeId !== loserScopeId) {
          return { applied: false, reason: 'scope_mismatch' };
        }

        const winnerMeta = parseTraceMetadata(winnerRow.metadata);
        const loserMeta = parseTraceMetadata(loserRow.metadata);

        const winnerUser =
          typeof winnerMeta.turnUserId === 'string' && winnerMeta.turnUserId.length > 0
            ? winnerMeta.turnUserId
            : null;
        const loserUser =
          typeof loserMeta.turnUserId === 'string' && loserMeta.turnUserId.length > 0
            ? loserMeta.turnUserId
            : null;
        if (winnerUser !== loserUser) {
          return { applied: false, reason: 'user_mismatch' };
        }

        const winnerFiling = filingInMetadata(winnerMeta);
        const loserFiling = filingInMetadata(loserMeta);
        if (winnerFiling || loserFiling) {
          if (
            !winnerFiling ||
            !loserFiling ||
            winnerFiling.subject.kind !== loserFiling.subject.kind ||
            winnerFiling.subject.id !== loserFiling.subject.id
          ) {
            return { applied: false, reason: 'subject_mismatch' };
          }
        }

        if (
          (options.expectedWinnerContent !== undefined &&
            winnerRow.content !== options.expectedWinnerContent) ||
          (options.expectedLoserContent !== undefined &&
            loserRow.content !== options.expectedLoserContent)
        ) {
          return { applied: false, reason: 'content_changed' };
        }

        if (!allowOlderWinner && Number(winnerRow.created_at) < Number(loserRow.created_at)) {
          return { applied: false, reason: 'chronology_violation' };
        }

        const winnerParsed = parseSupersessionMetadata(winnerMeta);
        const loserParsed = parseSupersessionMetadata(loserMeta);
        if (winnerParsed.supersededBy) {
          return { applied: false, reason: 'winner_superseded' };
        }

        const { nextWinnerFields, nextLoserFields } = computeUpdatedFields(
          winnerParsed,
          loserParsed,
          Number(loserRow.created_at),
        );

        // Preserve durable row provenance rather than overlaying potentially stale cached provenance;
        // apply explicit `options.provenanceAudit` atomically against the locked SQL rows.
        if (options.provenanceAudit) {
          const auditNow = options.provenanceAudit.verifiedAt ?? Date.now();
          const nextWinnerProv: Record<string, unknown> = isJsonObject(winnerMeta.provenance)
            ? { ...winnerMeta.provenance }
            : {};
          const nextLoserProv: Record<string, unknown> = isJsonObject(loserMeta.provenance)
            ? { ...loserMeta.provenance }
            : {};
          if (options.provenanceAudit.contradictedByEachOther) {
            const wList = Array.isArray(nextWinnerProv.contradictedBy)
              ? nextWinnerProv.contradictedBy.filter((x): x is string => typeof x === 'string')
              : [];
            if (!wList.includes(loserId)) wList.push(loserId);
            nextWinnerProv.contradictedBy = wList;

            const lList = Array.isArray(nextLoserProv.contradictedBy)
              ? nextLoserProv.contradictedBy.filter((x): x is string => typeof x === 'string')
              : [];
            if (!lList.includes(winnerId)) lList.push(winnerId);
            nextLoserProv.contradictedBy = lList;
          }
          if (options.provenanceAudit.verifiedAt !== undefined) {
            nextWinnerProv.lastVerifiedAt = auditNow;
            nextLoserProv.lastVerifiedAt = auditNow;
          }
          winnerMeta.provenance = nextWinnerProv;
          loserMeta.provenance = nextLoserProv;
        }

        writeSupersessionFieldsToMetadata(winnerMeta, nextWinnerFields);
        writeSupersessionFieldsToMetadata(loserMeta, nextLoserFields);

        const winnerMetaJson = JSON.stringify(winnerMeta);
        const loserMetaJson = JSON.stringify(loserMeta);

        await tx.run(
          `UPDATE ${brain.tables.memory_traces} SET metadata = ? WHERE brain_id = ? AND id = ? AND deleted = 0`,
          [loserMetaJson, brain.brainId, loserId],
        );
        await tx.run(
          `UPDATE ${brain.tables.memory_traces} SET metadata = ? WHERE brain_id = ? AND id = ? AND deleted = 0`,
          [winnerMetaJson, brain.brainId, winnerId],
        );

        return {
          applied: true,
          winnerFields: nextWinnerFields,
          loserFields: nextLoserFields,
          winnerRowInfo: {
            content: winnerRow.content,
            type: winnerRow.type,
            created_at: Number(winnerRow.created_at),
            metadata: winnerMetaJson,
          },
          loserRowInfo: {
            content: loserRow.content,
            type: loserRow.type,
            created_at: Number(loserRow.created_at),
            metadata: loserMetaJson,
          },
        };
      });

      if (!txResult.applied) {
        return { applied: false, reason: txResult.reason };
      }

      if (winnerCached) {
        const prevWinnerSeen = this.rowSeen.get(winnerCached);
        const winnerWordsMatch = sameRowFields(
          rowFieldsOf(txResult.winnerRowInfo),
          prevWinnerSeen ?? winnerCached,
        );
        applySupersessionFieldsToTrace(winnerCached, txResult.winnerFields);
        if (options.provenanceAudit) {
          const auditNow = options.provenanceAudit.verifiedAt ?? Date.now();
          if (options.provenanceAudit.contradictedByEachOther) {
            const list = winnerCached.provenance.contradictedBy
              ? [...winnerCached.provenance.contradictedBy]
              : [];
            if (!list.includes(loserId)) list.push(loserId);
            winnerCached.provenance.contradictedBy = list;
          }
          if (options.provenanceAudit.verifiedAt !== undefined) {
            winnerCached.provenance.lastVerifiedAt = auditNow;
          }
        }
        this.indexSupersessionLinks(winnerCached);
        const keptFields = winnerWordsMatch
          ? rowFieldsOf(txResult.winnerRowInfo)
          : (prevWinnerSeen ?? winnerCached);
        const keptStmt = winnerWordsMatch
          ? rowStatementOf(txResult.winnerRowInfo)
          : prevWinnerSeen
            ? { policy: prevWinnerSeen.policy, provenance: prevWinnerSeen.provenance }
            : rowStatementOf(txResult.winnerRowInfo);
        this.rowSeen.set(
          winnerCached,
          seenRowOf(
            keptFields,
            keptStmt,
            supersessionDigestOfTrace(winnerCached),
            prevWinnerSeen
              ? prevWinnerSeen.structuredDataDigest
              : structuredDataDigestOfRow(txResult.winnerRowInfo),
          ),
        );
      }
      if (loserCached) {
        const prevLoserSeen = this.rowSeen.get(loserCached);
        const loserWordsMatch = sameRowFields(
          rowFieldsOf(txResult.loserRowInfo),
          prevLoserSeen ?? loserCached,
        );
        applySupersessionFieldsToTrace(loserCached, txResult.loserFields);
        if (options.provenanceAudit) {
          const auditNow = options.provenanceAudit.verifiedAt ?? Date.now();
          if (options.provenanceAudit.contradictedByEachOther) {
            const list = loserCached.provenance.contradictedBy
              ? [...loserCached.provenance.contradictedBy]
              : [];
            if (!list.includes(winnerId)) list.push(winnerId);
            loserCached.provenance.contradictedBy = list;
          }
          if (options.provenanceAudit.verifiedAt !== undefined) {
            loserCached.provenance.lastVerifiedAt = auditNow;
          }
        }
        this.indexSupersessionLinks(loserCached);
        const keptFields = loserWordsMatch
          ? rowFieldsOf(txResult.loserRowInfo)
          : (prevLoserSeen ?? loserCached);
        const keptStmt = loserWordsMatch
          ? rowStatementOf(txResult.loserRowInfo)
          : prevLoserSeen
            ? { policy: prevLoserSeen.policy, provenance: prevLoserSeen.provenance }
            : rowStatementOf(txResult.loserRowInfo);
        this.rowSeen.set(
          loserCached,
          seenRowOf(
            keptFields,
            keptStmt,
            supersessionDigestOfTrace(loserCached),
            prevLoserSeen
              ? prevLoserSeen.structuredDataDigest
              : structuredDataDigestOfRow(txResult.loserRowInfo),
          ),
        );
      }

      if (winnerCached) this.recordLocalTraceMutation(winnerCached);
      if (loserCached) this.recordLocalTraceMutation(loserCached);
      if (!winnerCached && !loserCached) this.recordLocalTraceMutation();
      if (winnerCached) await this.refreshVectorMetadataBestEffort(winnerCached);
      if (loserCached) await this.refreshVectorMetadataBestEffort(loserCached);
      return { applied: true };
    }

    // In-memory-only store (no Brain attached)
    if (!winnerCached || !loserCached || !winnerCached.isActive || !loserCached.isActive) {
      return { applied: false, reason: 'deleted_or_missing' };
    }
    if (winnerCached.scope !== loserCached.scope || winnerCached.scopeId !== loserCached.scopeId) {
      return { applied: false, reason: 'scope_mismatch' };
    }
    const winnerUser = winnerCached.turnUserId ?? null;
    const loserUser = loserCached.turnUserId ?? null;
    if (winnerUser !== loserUser) {
      return { applied: false, reason: 'user_mismatch' };
    }
    if (winnerCached.filing || loserCached.filing) {
      if (
        !winnerCached.filing ||
        !loserCached.filing ||
        winnerCached.filing.subject.kind !== loserCached.filing.subject.kind ||
        winnerCached.filing.subject.id !== loserCached.filing.subject.id
      ) {
        return { applied: false, reason: 'subject_mismatch' };
      }
    }
    if (
      (options.expectedWinnerContent !== undefined &&
        winnerCached.content !== options.expectedWinnerContent) ||
      (options.expectedLoserContent !== undefined &&
        loserCached.content !== options.expectedLoserContent)
    ) {
      return { applied: false, reason: 'content_changed' };
    }
    if (!allowOlderWinner && winnerCached.createdAt < loserCached.createdAt) {
      return { applied: false, reason: 'chronology_violation' };
    }
    if (winnerCached.supersededBy) {
      return { applied: false, reason: 'winner_superseded' };
    }

    const { nextWinnerFields, nextLoserFields } = computeUpdatedFields(
      {
        supersededBy: winnerCached.supersededBy,
        supersededAt: winnerCached.supersededAt,
        supersededSlots: winnerCached.supersededSlots,
        supersedes: winnerCached.supersedes,
        supersededSlotLinks: winnerCached.supersededSlotLinks,
        factSlots: winnerCached.factSlots,
      },
      {
        supersededBy: loserCached.supersededBy,
        supersededAt: loserCached.supersededAt,
        supersededSlots: loserCached.supersededSlots,
        supersedes: loserCached.supersedes,
        supersededSlotLinks: loserCached.supersededSlotLinks,
        factSlots: loserCached.factSlots,
      },
      loserCached.createdAt,
    );

    if (options.provenanceAudit) {
      const auditNow = options.provenanceAudit.verifiedAt ?? Date.now();
      if (options.provenanceAudit.contradictedByEachOther) {
        const wList = winnerCached.provenance.contradictedBy
          ? [...winnerCached.provenance.contradictedBy]
          : [];
        if (!wList.includes(loserId)) wList.push(loserId);
        winnerCached.provenance.contradictedBy = wList;

        const lList = loserCached.provenance.contradictedBy
          ? [...loserCached.provenance.contradictedBy]
          : [];
        if (!lList.includes(winnerId)) lList.push(winnerId);
        loserCached.provenance.contradictedBy = lList;
      }
      if (options.provenanceAudit.verifiedAt !== undefined) {
        winnerCached.provenance.lastVerifiedAt = auditNow;
        loserCached.provenance.lastVerifiedAt = auditNow;
      }
    }

    applySupersessionFieldsToTrace(winnerCached, nextWinnerFields);
    applySupersessionFieldsToTrace(loserCached, nextLoserFields);
    this.indexSupersessionLinks(winnerCached);
    this.indexSupersessionLinks(loserCached);

    await this.refreshVectorMetadataBestEffort(winnerCached);
    await this.refreshVectorMetadataBestEffort(loserCached);
    return { applied: true };
  }

  /**
   * Soft-delete a trace and preserve the local barrier if durable persistence
   * cannot confirm the tombstone.
   *
   * @throws When an attached Brain cannot persist the tombstone or the trace
   *   has no durable row to update.
   */
  async softDelete(traceId: string): Promise<void> {
    await this.softDeleteInternal(traceId, false);
  }

  private async softDeleteInternal(traceId: string, skipEntityEdgeCleanup: boolean): Promise<void> {
    this.beginOperation();
    const namespace = this.coordinationNamespace;
    const brain = this.brain;
    await withTraceOperation(
      namespace,
      traceId,
      'delete',
      async () => this.softDeleteWithTraceLock(traceId, namespace, brain, skipEntityEdgeCleanup),
    );
  }

  private async softDeleteWithTraceLock(
    traceId: string,
    namespace: object,
    brain: import('./Brain.js').Brain | null,
    skipEntityEdgeCleanup = false,
  ): Promise<void> {
    let trace = this.traceCache.get(traceId);

    // A caller may delete before the first recall hydrates this process-local
    // cache. Load just the requested row so we can invalidate the correct
    // vector collection without paying the full hydration cost. Tombstoned
    // rows are included deliberately: a prior delete whose vector eviction
    // failed (see below) must still be able to re-derive the collection and
    // retry — filtering them out made that failure permanent, because a
    // fresh instance found no row, skipped the vector delete entirely, and
    // the stale document stayed recallable forever.
    if (!trace && brain) {
      try {
        const row = await brain.get<MemoryTraceRow>(
          `SELECT id, type, scope, content, embedding, strength, created_at,
                  last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id
             FROM ${brain.tables.memory_traces}
            WHERE brain_id = ? AND id = ?`,
          [brain.brainId, traceId],
        );
        if (row) {
          trace = this.rowToTrace(row);
          // A tombstoned row is loaded solely to name the collection for
          // (re-)eviction — never recached, so it cannot re-enter recall.
          if (row.deleted !== 1) {
            this.cacheTrace(trace);
            const embedding = blobToEmbedding(row.embedding);
            if (embedding && isUsableEmbedding(embedding)) {
              this.embeddingCache.set(trace.id, embedding);
            }
            this.registerScope(trace.scope, trace.scopeId);
          }
        }
      } catch {
        // Best-effort lookup. The SQL tombstone below can still succeed.
      }
    }

    if (trace) {
      trace.isActive = false;
      trace.updatedAt = Date.now();
    }

    // Write-through: mark trace as deleted in the durable SQL store. Keep the
    // local delete authoritative until this succeeds so a transient SQL error
    // cannot be misread as an external revival on the next recall.
    let durableDeleteError = false;
    if (brain) {
      try {
        const result = await brain.run(
          `UPDATE ${this.tables.memory_traces} SET deleted = 1 WHERE brain_id = ? AND id = ?`,
          [brain.brainId, traceId],
        );
        if (result.changes > 0) {
          confirmDelete(namespace, traceId, brain);
        } else {
          durableDeleteError = true;
        }
      } catch {
        durableDeleteError = true;
      }
    }

    // Every live store attached to this backing resource owns an independent
    // hot vector index. Evict all of them before the delete operation resolves.
    const evicted = await evictDeletedTrace(
      namespace,
      traceId,
      trace,
      this.coordinationTarget,
    );
    if (!evicted) {
      const location = trace
        ? collectionName(this.config.collectionPrefix, trace.scope, trace.scopeId)
        : 'an unresolved collection';
      console.warn(
        `[MemoryStore] vector eviction incomplete for trace ${traceId} in ${location}; ` +
          'the soft-deleted document may persist in a shared index until softDelete is retried',
      );
    }
    // Every stored trace has an episodic copy in the knowledge graph, holding its full text; the delete takes it.
    try {
      await this.config.knowledgeGraph.deleteMemories?.({ traceIds: [traceId] });
    } catch {
      // Non-critical, as recording the copy is (store()).
    }
    // Always clean up durable/KG entity `co_occurs` edges on delete even if `enableGraphActivation` is off on this
    // handle, so persisted edges from an earlier run never survive deletion. Bulk `deleteTraces()` passes
    // `skipEntityEdgeCleanup = true` and runs one batched cleanup across the entire deletion set.
    if (!skipEntityEdgeCleanup) {
      const edgeEntities = trace
        ? trace.entities.length > 0
          ? trace.entities
          : extractEntities(trace.content)
        : undefined;
      await this.removeEntityGraphEdgesForTraces([
        {
          traceId,
          entities: edgeEntities,
          scopeKeys: trace ? [scopeKey(trace.scope, trace.scopeId)] : undefined,
        },
      ]);
    }
    if (durableDeleteError) {
      throw new Error('MemoryStore.softDelete: durable tombstone write failed');
    }
  }

  /**
   * Deletes the given traces for good: their knowledge-graph copies go first, then each is soft-deleted in this
   * process (cache, vector index, sibling stores), then its Brain row is deleted, so no reload, in this process or
   * another, brings it back (a store that finds a row gone reads it as deleted). The rows that name a trace go
   * first, as the Brain's foreign keys require: its retrieval feedback (with the query that recalled it) is deleted,
   * and the document chunk it was filed from lets go of it and keeps its text, which belongs to the document. On
   * SQLite the full-text index is rebuilt from the rows that remain, as every hard delete must; a rebuild that fails
   * is repaired when the Brain next opens. Last, every store on the backing resource in this process, this one
   * included, keeps of each trace only where it was filed, none of its words ({@link withoutWords}).
   *
   * A trace this store holds under another scope than its Brain row names (a move another process made, which this
   * store has not followed) also leaves the collection its row names, where that process filed its document.
   *
   * With no Brain, the traces this store holds are the ones it reaches: an id the vector index holds of a trace this
   * store never loaded names no collection, and `deleteScope` is what finds such a trace.
   *
   * @param traceIds - Trace ids; unknown ids are skipped.
   * @param options.beforeDelete - Runs with the ids of the traces found (a Brain row or a trace this store holds)
   *   before any of them is deleted, and not at all when none is found. The memory manager removes what it keeps of
   *   each trace there, so a call that fails part way finds the same traces again.
   * @returns How many of them had a Brain row or a live cached trace, so a second call for the same ids counts none.
   * @throws When the Brain cannot be read, the knowledge graph cannot delete the traces' copies (no trace is deleted
   *   then), or a row cannot be deleted, or what `beforeDelete` throws.
   */
  async deleteTraces(
    traceIds: readonly string[],
    options: { beforeDelete?: (traceIds: readonly string[]) => Promise<void> } = {},
  ): Promise<number> {
    this.beginOperation();
    const ids = [...new Set(traceIds)];
    if (ids.length === 0) return 0;
    const brain = this.brain;
    // A trace an earlier delete ended stays cached, inactive: it is evicted again, so a call made again retries an
    // eviction that failed, and it counts only when it still has a row.
    const counted = new Set(ids.filter((id) => this.traceCache.get(id)?.isActive === true));
    const known = new Set(ids.filter((id) => this.traceCache.has(id)));
    const rowIds: string[] = [];
    const rows = new Map<string, Pick<MemoryTraceRow, 'scope' | 'scope_id' | 'metadata'>>();
    if (brain) {
      try {
        for (let offset = 0; offset < ids.length; offset += 400) {
          const chunk = ids.slice(offset, offset + 400);
          const found = await brain.all<Pick<MemoryTraceRow, 'id' | 'scope' | 'scope_id' | 'metadata'>>(
            `SELECT id, scope, scope_id, metadata FROM ${brain.tables.memory_traces} WHERE brain_id = ? AND id IN (${chunk.map(() => '?').join(', ')})`,
            [brain.brainId, ...chunk],
          );
          for (const row of found) {
            rowIds.push(row.id);
            rows.set(row.id, row);
          }
        }
      } catch {
        throw new Error('MemoryStore.deleteTraces: the Brain could not be read');
      }
      for (const id of rowIds) {
        counted.add(id);
        known.add(id);
      }
    }
    if (known.size === 0) return 0;
    const releasedSlotsByLoser = new Map<string, Set<string>>();
    for (const id of known) {
      const cached = this.traceCache.get(id);
      if (cached) {
        collectSlotOwnershipFromMetadata(
          {
            supersedes: cached.supersedes,
            supersededSlotLinks: cached.supersededSlotLinks,
          },
          known,
          releasedSlotsByLoser,
        );
      }
      const row = rows.get(id);
      if (row?.metadata) {
        collectSlotOwnershipFromMetadata(
          parseTraceMetadata(row.metadata),
          known,
          releasedSlotsByLoser,
        );
      }
    }
    await options.beforeDelete?.([...known]);
    // A trace's knowledge-graph copy holds its full text, and once the trace's row is gone nothing finds the copy
    // again: the copies go before anything of the traces does, and a graph that cannot delete them fails the call with
    // every row kept, so a later call finds the same traces.
    try {
      await this.config.knowledgeGraph.deleteMemories?.({ traceIds: [...known] });
    } catch (error) {
      throw new Error(
        `MemoryStore.deleteTraces: the knowledge graph did not delete the traces' copies, so no trace was deleted: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    for (const id of known) {
      try {
        await this.softDeleteInternal(id, true);
      } catch {
        // The row delete below removes what the tombstone could not mark.
      }
    }
    const edgeTargets: Array<{
      traceId: string;
      entities?: readonly string[];
      scopeKeys?: readonly string[];
    }> = [];
    for (const id of known) {
      const cached = this.traceCache.get(id);
      const row = rows.get(id);
      const scopeKeys = new Set<string>();
      if (cached) scopeKeys.add(scopeKey(cached.scope, cached.scopeId));
      if (row) {
        const filed = rowScopeId(row);
        if (filed !== '') scopeKeys.add(scopeKey(row.scope as MemoryScope, filed));
      }
      const edgeEntities = cached
        ? cached.entities.length > 0
          ? cached.entities
          : extractEntities(cached.content)
        : undefined;
      edgeTargets.push({
        traceId: id,
        entities: edgeEntities,
        scopeKeys: scopeKeys.size > 0 ? [...scopeKeys] : undefined,
      });
    }
    await this.removeEntityGraphEdgesForTraces(edgeTargets);
    // A trace this store holds under another scope than its row's (a move another process made, which this store has
    // not followed) has a document in the collection its row names too, which the eviction above did not reach.
    for (const [id, row] of rows) {
      const held = this.traceCache.get(id);
      const filed = rowScopeId(row);
      if (!held || filed === '' || (held.scope === row.scope && held.scopeId === filed)) continue;
      await this.deleteRowDocument(collectionName(this.config.collectionPrefix, row.scope as MemoryScope, filed), id);
    }
    let scrubReport: DeleteTraceRowsScrubReport | undefined;
    if (brain && rowIds.length > 0) {
      scrubReport = {
        scrubbedSurvivorIds: new Set<string>(),
        releasedSlotsByLoser,
        stillHeldSlotsByLoser: new Map<string, Set<string>>(),
      };
      await deleteTraceRows(brain, brain.brainId, rowIds, brain.tables, scrubReport);
      if (brain.features.dialect.name !== 'postgres') {
        try {
          const rebuild = brain.fullTextRebuild();
          await brain.run(rebuild.sql, rebuild.params);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // A database the index was never created in has nothing to rebuild.
          if (!fullTextIndexMissing(message, brain.tables.memory_traces_fts)) {
            console.warn(
              `[MemoryStore] full-text index rebuild after deleting ${rowIds.length} traces failed; ` +
                `their words stay in the index until the Brain next opens and repairs it: ${message}`,
            );
          }
        }
      }
    }
    await scrubDeletedSupersessionAcrossNamespace(
      this.coordinationNamespace,
      known,
      releasedSlotsByLoser,
      this.coordinationTarget,
      scrubReport?.stillHeldSlotsByLoser,
      scrubReport?.scrubbedSurvivorIds,
    );
    for (const id of known) forgetDeletedTrace(this.coordinationNamespace, id, this.coordinationTarget);
    return counted.size;
  }

  /**
   * Deletes every trace of one scope for good ({@link deleteTraces}). The traces this store holds and every Brain row
   * filed under the scope (`memory_traces.scope_id`), soft-deleted rows and another process's included, go in one
   * batch; the brain's rows a release older than the column wrote are filed first ({@link scopeTraceIds}). A trace this
   * store holds under the scope whose row a move filed under another scope id (`refileScope` in another store or
   * process, a Brain's re-file this store has not followed) stays: it is that scope id's, and after a Brain's re-file
   * the old id names another user. With no
   * Brain the vector index is the scope's durable record, holding what another store filed before a restart, so the
   * scope's collection is then walked from its start a page at a time ({@link readScopeCollection}), following the
   * cursor the index returns, and each page is deleted. The walk runs again while it finds a document this call has
   * not read, since a delete moves the documents after it past a cursor that counts positions. A document whose
   * eviction fails stays in the index, as `softDelete` warns, and a later call reads it again; a document of a trace
   * this store holds under another scope is removed from the collection and its trace kept. Last, every
   * knowledge-graph copy filed under the scope whose trace was already gone; a graph that cannot delete them fails the
   * call, with the scope's traces already deleted, so a second call finds the copies alone.
   *
   * @param options.turnUserId - Deletes only the scope's traces that name this user: a trace a second user filed on
   *   another user's session ({@link MemoryTrace.turnUserId}), or a summary of their words, whose Brain row names them
   *   among its contributors (`traceNamesUser`); the scope's other traces and copies stay. A trace this store holds
   *   with no Brain row is read by its `turnUserId`, since a cached trace carries no contributors.
   * @param options.beforeDelete - Runs with the ids of each batch's traces before the batch is deleted (`deleteTraces`
   *   runs it). The memory manager removes what it keeps of each trace there, so a call that fails part way finds the
   *   same traces again.
   * @returns The number of traces deleted.
   * @throws TypeError when `scopeId` is empty, so a caller's missing id never deletes every trace filed under no scope
   *   id, or when `turnUserId` is given and is not a non-empty string.
   * @throws When the Brain cannot be read or a row cannot be deleted, when the knowledge graph cannot delete the
   *   scope's copies, or, with no Brain, when the vector index cannot say whether it holds the scope's collection or
   *   cannot read the collection it holds.
   */
  async deleteScope(
    scope: MemoryScope,
    scopeId: string,
    options: { turnUserId?: string; beforeDelete?: (traceIds: readonly string[]) => Promise<void> } = {},
  ): Promise<number> {
    if (typeof scopeId !== 'string' || scopeId === '') {
      throw new TypeError('MemoryStore.deleteScope: scopeId must be a non-empty string');
    }
    const only = options.turnUserId;
    if (only !== undefined && (typeof only !== 'string' || only === '')) {
      throw new TypeError('MemoryStore.deleteScope: turnUserId must be a non-empty string');
    }
    this.beginOperation();
    const deleteBatch = async (traceIds: string[]): Promise<number> =>
      traceIds.length === 0 ? 0 : this.deleteTraces(traceIds, { beforeDelete: options.beforeDelete });
    const filedByThem = (traceId: string): boolean =>
      only === undefined || this.traceCache.get(traceId)?.turnUserId === only;
    let deleted = await deleteBatch(await this.scopeTraceIds(scope, scopeId, { turnUserId: only }));
    if (!this.brain) {
      await this.walkScopeCollection(
        scope,
        scopeId,
        async (traceIds) => {
          deleted += await deleteBatch(traceIds.filter(filedByThem));
        },
        // A stale copy of a trace's words goes with the scope; with a user named, only that user's.
        { dropStale: filedByThem },
      );
    }
    // With a user named, each deleted trace took its own copy, and the scope's other copies are the session's. A copy
    // filed under the scope whose trace is gone holds the trace's words with no row to find them by: a graph that cannot
    // delete it fails the call, so the caller (account deletion) calls again.
    if (only === undefined) {
      try {
        await this.config.knowledgeGraph.deleteMemories?.({ scopes: [{ scope, scopeId }] });
      } catch (error) {
        throw new Error(
          `MemoryStore.deleteScope: the knowledge graph did not delete the copies filed under ${scope} scope, so the delete is not done: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      await this.removeEntityGraphEdgesForScope(scope, scopeId);
    }
    return deleted;
  }

  /**
   * The ids of every trace of one scope this store holds, and of every Brain row filed under the scope
   * (`memory_traces.scope_id`), soft-deleted rows and another process's included; with `turnUserId`, only those
   * that name that user (`traceNamesUser` on a Brain row, `turnUserId` on a trace this store holds). The rows of the brain that hold `scope_id` `''` while their metadata names a
   * scope id are filed first (`fillScopeIds`): a release older than the column writes them to a brain this process
   * holds open, and the read by `scope_id` would miss them.
   *
   * With a Brain, a trace this store holds under the scope whose row a move filed under another scope id
   * (`refileScope` in another store or process, a Brain's re-file this store has not followed) belongs to that scope id
   * and is left out, as every read of the scope leaves it out: after a Brain's re-file the old id names another user.
   *
   * @param options.heldWhereverFiled - List every trace this store holds under the scope, whatever its row says: a move
   *   of the scope ({@link refileScope}) takes the trace this store holds after a row that moved first.
   * @throws When the rows of the traces this store holds cannot be read.
   */
  private async scopeTraceIds(
    scope: MemoryScope,
    scopeId: string,
    options: { turnUserId?: string; heldWhereverFiled?: boolean } = {},
  ): Promise<string[]> {
    const { turnUserId } = options;
    const ids = new Set<string>();
    for (const trace of this.traceCache.values()) {
      if (trace.scope === scope && trace.scopeId === scopeId && (turnUserId === undefined || trace.turnUserId === turnUserId)) {
        ids.add(trace.id);
      }
    }
    const brain = this.brain;
    if (brain) {
      await fillScopeIds(brain.adapter, brain.brainId, this.tables);
      const rows = await brain.all<{ id: string; metadata?: string | null }>(
        `SELECT id${turnUserId === undefined ? '' : ', metadata'} FROM ${brain.tables.memory_traces} WHERE brain_id = ? AND scope = ? AND scope_id = ?`,
        [brain.brainId, scope, scopeId],
      );
      if (!options.heldWhereverFiled) {
        const filedHere = new Set(rows.map((row) => row.id));
        const heldOnly = [...ids].filter((traceId) => !filedHere.has(traceId));
        if (heldOnly.length > 0) {
          const durable = await this.getDurableTraceRows(heldOnly, brain);
          if (!durable.ok) throw new Error('MemoryStore.deleteScope: the Brain could not be read');
          for (const traceId of heldOnly) {
            const row = durable.rows.get(traceId);
            if (row && rowFiledElsewhere(row, scope, scopeId)) ids.delete(traceId);
          }
        }
      }
      for (const row of rows) {
        if (turnUserId === undefined || traceNamesUser(row.metadata, turnUserId)) ids.add(row.id);
      }
    }
    return [...ids];
  }

  /**
   * Walks a scope's collection in the vector index from its start, a page at a time ({@link readScopeCollection}),
   * following the cursor the index returns, and hands `onPage` each page's documents this walk has not read before;
   * `onPage` may delete or move them. An empty page or a cursor the walk already followed ends a pass, and the walk
   * makes another pass while a pass finds a document it had not read: a delete or a move takes documents out of the
   * collection, which carries the ones after them past a cursor that counts positions. A document of a trace this
   * store holds under another scope is not handed to `onPage` ({@link readScopeCollection}).
   *
   * @param options.withEmbeddings - Also cache each document's vector, where the index returns it.
   * @param options.dropStale - Delete from the collection, once a walk, each document of a trace this store holds
   *   under another scope for which it returns true: a stale copy of the trace's words, which a delete of the scope
   *   removes and the trace keeps. A pass that deletes one makes another, since it moves the documents after it too.
   */
  private async walkScopeCollection(
    scope: MemoryScope,
    scopeId: string,
    onPage: (traceIds: string[]) => Promise<void>,
    options: { withEmbeddings?: boolean; dropStale?: (traceId: string) => boolean } = {},
  ): Promise<void> {
    const read = new Set<string>();
    let found = true;
    while (found) {
      found = false;
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await this.readScopeCollection(scope, scopeId, cursor, options);
        const fresh = [...new Set(page.traceIds)].filter((id) => !read.has(id));
        const stale = [...new Set(page.staleIds)].filter((id) => !read.has(id));
        for (const id of [...fresh, ...stale]) read.add(id);
        if (fresh.length > 0) found = true;
        await onPage(fresh);
        const dropped = options.dropStale ? stale.filter(options.dropStale) : [];
        if (dropped.length > 0) {
          await this.deleteStaleDocuments(collectionName(this.config.collectionPrefix, scope, scopeId), dropped);
          found = true;
        }
        // An empty page or a cursor this walk already followed ends the pass.
        const next = page.read > 0 ? page.nextCursor : undefined;
        cursor = next !== undefined && !cursors.has(next) ? next : undefined;
        if (cursor !== undefined) cursors.add(cursor);
      } while (cursor !== undefined);
    }
  }

  /**
   * One page of a scope's collection in the vector index, for a store with no Brain: up to
   * {@link SCOPE_DELETE_PAGE_SIZE} documents, listed by metadata where the index can (`scanByMetadata`), else found by
   * a query with a zero vector of the index's size. Each document this store does not hold is cached as a trace of
   * the scope ({@link traceFromVectorDocument}), so its delete evicts it from this collection. A document whose trace
   * this store holds under another scope is left out, its id in `staleIds`: it stayed behind when the trace moved, or
   * was stored again under another scope id, and the trace is not the scope's. An index that says the collection does
   * not exist (`collectionExists`) gives no page; one that cannot say, and fails the read, is read as holding nothing,
   * with a warning, since a scope never filed has no collection.
   *
   * @returns The scope's trace ids on the page, the ids of the page's stale documents, how many documents the page
   *   held, and the index's cursor.
   *
   * @param cursor - Where the previous page ended, for an index whose scan pages.
   * @param options.withEmbeddings - Asks the index for each document's vector too, and caches it for a trace whose
   *   vector this store does not hold, so a move need not embed the text again.
   * @throws When the index fails to say whether it holds the collection (`collectionExists` throws), or fails the
   *   read of a collection it holds.
   */
  private async readScopeCollection(
    scope: MemoryScope,
    scopeId: string,
    cursor?: string,
    options: { withEmbeddings?: boolean } = {},
  ): Promise<{ traceIds: string[]; staleIds: string[]; read: number; nextCursor?: string }> {
    const vectorStore = this.config.vectorStore;
    const collection = collectionName(this.config.collectionPrefix, scope, scopeId);
    const exists =
      typeof vectorStore.collectionExists === 'function'
        ? await vectorStore.collectionExists(collection)
        : undefined;
    if (exists === false) return { traceIds: [], staleIds: [], read: 0 };
    let documents: RetrievedVectorDocument[];
    let nextCursor: string | undefined;
    try {
      const includeEmbedding = options.withEmbeddings === true;
      if (typeof vectorStore.scanByMetadata === 'function') {
        const scanned = await vectorStore.scanByMetadata(collection, {
          limit: SCOPE_DELETE_PAGE_SIZE,
          includeMetadata: true,
          includeTextContent: true,
          ...(includeEmbedding ? { includeEmbedding } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        });
        documents = scanned.documents;
        nextCursor = scanned.nextCursor;
      } else {
        const queried = await vectorStore.query(collection, await this.zeroQueryVector(), {
          topK: SCOPE_DELETE_PAGE_SIZE,
          includeMetadata: true,
          includeTextContent: true,
          ...(includeEmbedding ? { includeEmbedding } : {}),
        });
        documents = queried.documents;
      }
    } catch (error) {
      if (exists === true) throw error;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[MemoryStore] a scope's delete or move read the vector index as holding nothing: the index cannot say whether ` +
          `the collection exists, and its read failed: ${message}`,
      );
      return { traceIds: [], staleIds: [], read: 0 };
    }
    const traceIds: string[] = [];
    const staleIds: string[] = [];
    for (const document of documents) {
      const held = this.traceCache.get(document.id);
      // A document left in a collection its trace moved out of is not the scope's: the trace is filed elsewhere.
      if (held && filedElsewhere(held, scope, scopeId)) {
        staleIds.push(document.id);
        continue;
      }
      traceIds.push(document.id);
      if (
        options.withEmbeddings &&
        isUsableEmbedding(document.embedding) &&
        !this.embeddingCache.has(document.id) &&
        !this.tombstonedTraceIds.has(document.id)
      ) {
        this.embeddingCache.set(document.id, [...document.embedding]);
      }
      if (held) continue;
      const trace = this.traceFromVectorDocument(document);
      // A trace this store deleted before, whose eviction failed, counts once: it is cached as deleted.
      const isActive = trace.isActive && !this.tombstonedTraceIds.has(document.id);
      const filed: MemoryTrace = { ...trace, scope, scopeId, isActive };
      syncedDecayStates.set(filed, decayStateOf(filed));
      this.cacheTrace(filed);
    }
    return { traceIds, staleIds, read: documents.length, nextCursor };
  }

  /**
   * Deletes from a scope's collection the stale documents of traces filed under another scope: traces this store
   * holds under another scope ({@link walkScopeCollection}), and traces whose Brain rows a move filed under another
   * scope id ({@link query}, {@link getByScope}). A delete the index fails is reported, with no scope id, and a later
   * read that reaches such a document, or the next delete or refile of the scope, tries again.
   */
  private async deleteStaleDocuments(collection: string, traceIds: string[]): Promise<void> {
    try {
      const result = await this.config.vectorStore.delete(collection, traceIds);
      if ((result?.failedCount ?? 0) === 0) return;
    } catch {
      // Reported below.
    }
    console.warn(
      `[MemoryStore] could not delete ${traceIds.length} stale documents of traces filed under another scope from a ` +
        `scope's collection; a later read that reaches them, or the next delete or refile of the scope, tries again`,
    );
  }

  /**
   * Deletes a trace's document from the collection its Brain row names, for a trace being deleted for good that this
   * store holds under another scope ({@link deleteTraces}). A delete the index fails is reported, not thrown, as a soft
   * delete's eviction is.
   */
  private async deleteRowDocument(collection: string, traceId: string): Promise<void> {
    const vectorStore = this.config.vectorStore;
    try {
      if (vectorStore.collectionExists && !(await vectorStore.collectionExists(collection))) return;
      const result = await vectorStore.delete(collection, [traceId]);
      if ((result?.failedCount ?? 0) === 0) return;
    } catch {
      // Reported below.
    }
    console.warn(
      `[MemoryStore] deleteTraces could not delete trace ${traceId}'s document from the collection its Brain row names, ` +
        'which another store moved it into; the document may persist in a shared index',
    );
  }

  /**
   * A trace rebuilt from its vector document, for a store that has no Brain row of it: the document's text and
   * metadata ({@link metadataToTracePartial}). A document that holds no interval loads with the store's one hour;
   * with `persistAccessState` off, as before, with 0.
   */
  private traceFromVectorDocument(
    document: Pick<RetrievedVectorDocument, 'id' | 'textContent' | 'metadata'>,
  ): MemoryTrace {
    const partial = metadataToTracePartial(
      (document.metadata ?? {}) as Record<string, any>,
      this.persistsAccessState,
    );
    return {
      id: document.id,
      content: document.textContent ?? '',
      associatedTraceIds: [],
      reinforcementInterval: this.persistsAccessState ? DEFAULT_REINFORCEMENT_INTERVAL_MS : 0,
      updatedAt: (partial.createdAt as number) ?? Date.now(),
      ...partial,
    } as MemoryTrace;
  }

  /** Whether the knowledge graph can delete a trace's episodic copy (`IKnowledgeGraph.deleteMemories`). */
  reachesGraphCopies(): boolean {
    return typeof this.config.knowledgeGraph.deleteMemories === 'function';
  }

  /**
   * Get a trace by ID.
   */
  getTrace(traceId: string): MemoryTrace | undefined {
    return this.traceCache.get(traceId);
  }

  /**
   * Whether this store has soft-deleted the trace in this process. Lifecycle
   * hooks that re-activate traces leaving working memory MUST consult this so
   * a tombstone's `isActive` flag is never resurrected — a resurrected flag
   * let the spaced-repetition sweep re-embed and re-upsert deleted memories
   * back into shared vector recall.
   */
  isDeleted(traceId: string): boolean {
    return this.tombstonedTraceIds.has(traceId);
  }

  /**
   * Get trace count.
   */
  getTraceCount(): number {
    return this.traceCache.size;
  }

  /**
   * Get active trace count.
   */
  getActiveTraceCount(): number {
    let count = 0;
    for (const trace of this.traceCache.values()) {
      if (trace.isActive) count++;
    }
    return count;
  }

  /**
   * List cached traces for diagnostics and tooling.
   */
  listTraces(options?: {
    activeOnly?: boolean;
    type?: MemoryType;
    scope?: MemoryScope;
    scopeId?: string;
  }): MemoryTrace[] {
    const traces: MemoryTrace[] = [];
    for (const trace of this.traceCache.values()) {
      if (options?.activeOnly && !trace.isActive) {
        continue;
      }
      if (options?.type && trace.type !== options.type) {
        continue;
      }
      if (options?.scope && trace.scope !== options.scope) {
        continue;
      }
      if (options?.scopeId && trace.scopeId !== options.scopeId) {
        continue;
      }
      traces.push({ ...trace });
    }
    return traces.sort((a, b) => b.createdAt - a.createdAt);
  }

  private registerScope(scope: MemoryScope, scopeId: string): void {
    if (!scopeId) return;
    this.knownScopes.set(scopeKey(scope, scopeId), { scope, scopeId });
  }

  /** Records a trace's episodic copy in the knowledge graph. Non-critical: a graph error never fails a write. */
  private async recordGraphCopy(trace: MemoryTrace, embedding: number[] | undefined): Promise<void> {
    if (isQuarantinedFromSemanticPromotion(trace)) return;
    // The trace's entities, slugified as `ingestEntityGraph` writes their nodes, feed the graph-activation signal.
    const entityIds = [
      ...new Set((trace.entities ?? []).map(slugifyEntityId).filter((id) => id.length > 0)),
    ];
    try {
      await this.config.knowledgeGraph.recordMemory({
        type: trace.type === 'episodic' ? 'conversation' : 'discovery',
        summary: trace.content.substring(0, 200),
        description: trace.content,
        participants: [trace.scopeId],
        valence: trace.emotionalContext.valence,
        importance: trace.encodingStrength,
        entityIds,
        embedding,
        occurredAt: new Date(trace.createdAt).toISOString(),
        outcome: 'unknown',
        context: { memoryTraceId: trace.id, scope: trace.scope, scopeId: trace.scopeId, type: trace.type },
      });
    } catch {
      // Knowledge graph may not be available; non-critical.
    }
  }

  private getKnownScopes(): Array<{ scope: MemoryScope; scopeId: string }> {
    return [...this.knownScopes.values()];
  }

  /**
   * Returns the deduplicated union of in-memory known scopes and (when a Brain is attached)
   * all live `(scope, scope_id)` pairs stored in `memory_traces` (`deleted = 0`).
   */
  async listKnownScopes(): Promise<Array<{ scope: MemoryScope; scopeId: string }>> {
    this.beginOperation();
    const merged = new Map<string, { scope: MemoryScope; scopeId: string }>();
    for (const entry of this.knownScopes.values()) {
      if (entry.scope && entry.scopeId) {
        merged.set(scopeKey(entry.scope, entry.scopeId), {
          scope: entry.scope,
          scopeId: entry.scopeId,
        });
      }
    }
    const brain = this.brain;
    if (brain) {
      try {
        const filed = this.rowsCondition('metadata');
        const rows = await brain.all<{ scope: string; scope_id: string | null }>(
          `SELECT DISTINCT scope, scope_id
             FROM ${brain.tables.memory_traces}
            WHERE brain_id = ? AND deleted = 0${filed ? ` AND ${filed.sql}` : ''}`,
          [brain.brainId, ...(filed?.params ?? [])],
        );
        let sawEmptyScopeIdColumn = false;
        for (const row of rows) {
          const s = row.scope as MemoryScope;
          const sid = typeof row.scope_id === 'string' ? row.scope_id : '';
          if (s && sid) {
            merged.set(scopeKey(s, sid), { scope: s, scopeId: sid });
          } else if (s) {
            sawEmptyScopeIdColumn = true;
          }
        }
        if (sawEmptyScopeIdColumn) {
          const legacyRows = await brain.all<{ scope: string; metadata: string | null }>(
            `SELECT scope, metadata
               FROM ${brain.tables.memory_traces}
              WHERE brain_id = ? AND deleted = 0 AND (scope_id IS NULL OR scope_id = '')${filed ? ` AND ${filed.sql}` : ''}`,
            [brain.brainId, ...(filed?.params ?? [])],
          );
          for (const legacy of legacyRows) {
            const s = legacy.scope as MemoryScope;
            const sid = rowScopeId({ scope_id: '', metadata: legacy.metadata });
            if (s && sid) {
              merged.set(scopeKey(s, sid), { scope: s, scopeId: sid });
            }
          }
        }
      } catch {
        // Fall back to in-memory knownScopes when SQL read fails.
      }
    }
    return [...merged.values()];
  }

  /**
   * Queries semantic neighbors of `traceId` inside its exact `(scope, scopeId)` collection
   * using the trace's cached embedding (or Brain SQL `embedding` BLOB) with ZERO re-embedding
   * API calls. Enforces liveness, symmetric `turnUserId`, and matching `filing.subject`.
   */
  async findSimilarByTraceId(
    traceId: string,
    options?: { topK?: number; minSimilarity?: number; includeSuperseded?: boolean },
  ): Promise<Array<{ trace: MemoryTrace; similarity: number }>> {
    this.beginOperation();
    const namespace = this.coordinationNamespace;
    const brain = this.brain;
    if (!traceId || this.tombstonedTraceIds.has(traceId) || isTraceDeletePending(namespace, traceId)) {
      return [];
    }

    await this.ensureHydratedFromBrain();

    let sourceTrace = this.traceCache.get(traceId);
    let embedding = this.embeddingCache.get(traceId);

    // Always validate against the durable Brain row when a Brain is attached so a source trace
    // deleted or refiled by another process never returns stale similarity neighbors.
    if (brain) {
      try {
        const row = await brain.get<MemoryTraceRow>(
          liveTraceRowSql(brain.tables.memory_traces),
          [brain.brainId, traceId],
        );
        if (!row || (this.mindRowsOnly && !isMindRow(row))) return [];
        const durableSource = this.rowToTrace(row);
        if (sourceTrace) {
          this.reconcileCachedState(sourceTrace, row);
        }
        sourceTrace = durableSource;
        if (!embedding) {
          const decoded = blobToEmbedding(row.embedding);
          if (decoded && isUsableEmbedding(decoded)) {
            embedding = decoded;
          }
        }
      } catch {
        return [];
      }
    }

    if (
      !sourceTrace ||
      !sourceTrace.isActive ||
      !embedding ||
      !isUsableEmbedding(embedding) ||
      this.tombstonedTraceIds.has(traceId) ||
      isTraceDeletePending(namespace, traceId)
    ) {
      return [];
    }

    const topK = Math.max(1, Math.floor(options?.topK ?? 8));
    const minSimilarity = options?.minSimilarity ?? 0;
    const includeSuperseded = options?.includeSuperseded === true;
    const { scope, scopeId } = sourceTrace;
    const sourceUser = sourceTrace.turnUserId ?? null;
    const sourceFiling = sourceTrace.filing;
    const collection = collectionName(this.config.collectionPrefix, scope, scopeId);

    try {
      const results = await this.config.vectorStore.query(collection, embedding, {
        topK: (topK + 1) * 2,
        filter: { isActive: { $eq: 1 } } as MetadataFilter,
        includeMetadata: true,
        includeTextContent: true,
      });

      if (this.tombstonedTraceIds.has(traceId) || isTraceDeletePending(namespace, traceId)) {
        return [];
      }

      const durable = await this.reconcileDurableTraceStates(
        results.documents.map((doc) => doc.id),
        namespace,
        brain,
      );
      if (!durable.ok) return [];

      const neighbors: Array<{ trace: MemoryTrace; similarity: number }> = [];
      for (const doc of results.documents) {
        if (doc.id === traceId) continue;
        if (this.tombstonedTraceIds.has(doc.id) || isTraceDeletePending(namespace, doc.id)) continue;
        const similarity = doc.similarityScore ?? 0;
        if (similarity < minSimilarity) continue;

        const cached = this.traceCache.get(doc.id);
        if (cached && filedElsewhere(cached, scope, scopeId)) continue;
        const row = durable.rows.get(doc.id);
        if (row && rowFiledElsewhere(row, scope, scopeId)) continue;
        if (!this.readsDocument(row, cached, doc.metadata as Record<string, unknown> | undefined)) continue;

        if (cached && row && Number(row.deleted ?? 0) === 0) {
          this.reconcileCachedState(cached, row);
        }

        const liveRow = row && Number(row.deleted ?? 0) === 0 ? row : undefined;
        const vectorCandidate: MemoryTrace | undefined = cached
          ? undefined
          : ({
              id: doc.id,
              content: doc.textContent ?? '',
              structuredData: undefined,
              associatedTraceIds: [],
              reinforcementInterval: DEFAULT_REINFORCEMENT_INTERVAL_MS,
              updatedAt: Date.now(),
              ...metadataToTracePartial(doc.metadata ?? {}, this.persistsAccessState),
              scope,
              scopeId,
            } as MemoryTrace);
        const builtFromAuthoritativeRow =
          !cached &&
          liveRow !== undefined &&
          vectorCandidate !== undefined &&
          !sameRowFields(rowFieldsOf(liveRow), vectorCandidate);

        const trace: MemoryTrace = cached
          ? cached
          : builtFromAuthoritativeRow
            ? Object.assign(this.rowToTrace(liveRow!), { scope, scopeId })
            : vectorCandidate!;

        if (!cached && !builtFromAuthoritativeRow) {
          this.applyDurableStructuredData(trace, liveRow);
        }
        if (!cached && liveRow && !builtFromAuthoritativeRow) {
          applySupersessionFieldsToTrace(
            trace,
            parseSupersessionMetadata(parseTraceMetadata(liveRow.metadata)),
          );
        }

        if (!trace.isActive) continue;
        if (!includeSuperseded && trace.supersededBy) continue;
        if ((trace.turnUserId ?? null) !== sourceUser) continue;
        if (sourceFiling || trace.filing) {
          if (
            !sourceFiling ||
            !trace.filing ||
            sourceFiling.subject.kind !== trace.filing.subject.kind ||
            sourceFiling.subject.id !== trace.filing.subject.id
          ) {
            continue;
          }
        }

        neighbors.push({ trace, similarity });
      }

      neighbors.sort((a, b) => b.similarity - a.similarity);
      return neighbors.slice(0, topK);
    } catch {
      return [];
    }
  }

  /**
   * Step 13: upsert entity nodes for every label in `trace.entities` and
   * create bidirectional `co_occurs` relations between every pair. Uses
   * deterministic slug IDs via {@link slugifyEntityId}. Idempotent.
   *
   * Called from `store(trace)` only when `config.enableGraphActivation`
   * is true. Non-critical: errors are caught and swallowed so an
   * unavailable KG backend never blocks encoding.
   *
   * @param trace - The memory trace just persisted via `store`.
   */
  private async ingestEntityGraph(trace: MemoryTrace): Promise<void> {
    if (isQuarantinedFromSemanticPromotion(trace)) return;
    const labels = trace.entities ?? [];
    if (labels.length === 0) return;

    // Deduplicate by slugified ID (first label wins) so repeated or punctuation-variant
    // labels never upsert duplicate nodes, duplicate edges, or self-loops (`a === b`).
    const uniqueEntities = new Map<string, string>();
    for (const label of labels) {
      const id = slugifyEntityId(label);
      if (!id || uniqueEntities.has(id)) continue;
      uniqueEntities.set(id, label);
    }
    if (uniqueEntities.size === 0) return;

    const kg = this.config.knowledgeGraph;
    const now = new Date().toISOString();
    const traceScopeKey = scopeKey(trace.scope, trace.scopeId);
    const ids = [...uniqueEntities.keys()];

    const entityInputs = ids.map((id) => ({
      id,
      type: 'concept' as const,
      label: uniqueEntities.get(id)!,
      confidence: 1,
      source: { type: 'conversation' as const, timestamp: now },
      properties: {},
    }));

    // Key each co_occurs edge by (scopeKey, traceId, sorted entity pair):
    // - `scopeKey` isolates tenants so identical entity pairs across different users never merge or bleed signals.
    // - `traceId` preserves additive co-occurrence weight across multiple traces while keeping re-hydration of the
    //   same trace idempotent, and lets read-side filtering ignore edges from deleted or re-filed traces.
    const batchUpsert = kg.upsertEntityGraphBatch;
    if (typeof batchUpsert === 'function') {
      type CoOccursRelationInput = {
        id: string;
        sourceId: string;
        targetId: string;
        type: 'related_to';
        label: string;
        weight: number;
        bidirectional: boolean;
        confidence: number;
        source: { type: 'conversation'; timestamp: string };
        properties: { traceId: string; scopeKey: string; timestamp: string };
      };
      const totalPairs = (ids.length * (ids.length - 1)) / 2;
      const budget = MemoryStore.ENTITY_GRAPH_RELATION_BATCH_BUDGET;
      if (totalPairs <= budget) {
        const relationInputs: CoOccursRelationInput[] = [];
        for (let i = 0; i < ids.length; i++) {
          for (let j = i + 1; j < ids.length; j++) {
            const a = ids[i] < ids[j] ? ids[i] : ids[j];
            const b = ids[i] < ids[j] ? ids[j] : ids[i];
            relationInputs.push({
              id: `co:${traceScopeKey}:${trace.id}:${a}:${b}`,
              sourceId: a,
              targetId: b,
              type: 'related_to',
              label: 'co_occurs',
              weight: 1,
              bidirectional: true,
              confidence: 1,
              source: { type: 'conversation', timestamp: now },
              properties: { traceId: trace.id, scopeKey: traceScopeKey, timestamp: now },
            });
          }
        }
        try {
          await batchUpsert.call(kg, entityInputs, relationInputs);
          return;
        } catch (error) {
          if (error instanceof EntityGraphBatchInTransactionError) {
            // The batch ran on the caller's open transaction and rolled back to its savepoint:
            // per-item writes would go through the pool on another connection and risk hanging
            // on the caller's locks or failing foreign keys against uncommitted rows.
            console.warn(
              `[MemoryStore] entity-graph batch (${entityInputs.length} entities, ${relationInputs.length} edges) failed inside the caller transaction for trace ${trace.id}: ${error.message}`,
            );
            return;
          }
          // Fall through to per-entity / per-relation recovery so a failing entity write
          // never discards the other entities or the co-occurrence edges among them.
        }
      } else {
        // Large caller-supplied entity list: flush all entities first as a prerequisite so foreign
        // keys on `knowledge_edges` are satisfied, then stream relation chunks bounded by `budget`.
        let targetIds = ids;
        try {
          await batchUpsert.call(kg, entityInputs, []);
        } catch (error) {
          if (error instanceof EntityGraphBatchInTransactionError) {
            // Entities rolled back to the batch savepoint on the caller's transaction: skip
            // per-entity pool fallbacks (which could hang on the caller's locks) and do not
            // emit relation chunks whose foreign keys depend on these entity rows.
            console.warn(
              `[MemoryStore] entity-graph entity flush (${entityInputs.length} entities) failed inside the caller transaction for trace ${trace.id}: ${error.message}`,
            );
            return;
          }
          // Batch entity flush failed: fall back to per-entity upserts so healthy entities still
          // persist and only surviving entities receive co-occurrence edges.
          const recoveredIds: string[] = [];
          for (const entity of entityInputs) {
            try {
              await kg.upsertEntity(entity);
              recoveredIds.push(entity.id);
            } catch {
              // Non-critical.
            }
          }
          if (recoveredIds.length < 2) return;
          targetIds = recoveredIds;
        }

        const flushRelationChunk = async (chunk: CoOccursRelationInput[], chunkIndex: number): Promise<boolean> => {
          try {
            await batchUpsert.call(kg, [], chunk);
            return true;
          } catch (firstError) {
            if (firstError instanceof EntityGraphBatchInTransactionError && !firstError.recovered) {
              // Savepoint creation or rollback/release failed: the caller's transaction is broken,
              // so skip retrying this chunk, skip per-edge pool fallbacks, and stop flushing later chunks.
              console.warn(
                `[MemoryStore] entity-graph relation chunk ${chunkIndex} (${chunk.length} edges) failed inside the caller transaction for trace ${trace.id}: ${firstError.message}`,
              );
              return false;
            }
            try {
              // Deterministic edge IDs make a single bounded retry idempotent for transient failures.
              // Retrying `upsertEntityGraphBatch` inside a recovered caller transaction stays on the same
              // transaction handle via a fresh savepoint.
              await batchUpsert.call(kg, [], chunk);
              return true;
            } catch (batchError) {
              const inTxError =
                batchError instanceof EntityGraphBatchInTransactionError
                  ? batchError
                  : firstError instanceof EntityGraphBatchInTransactionError
                    ? firstError
                    : undefined;
              if (inTxError) {
                // Do not fall back to per-edge `upsertRelation` through the pool: those writes
                // run on another connection that cannot see uncommitted entities from the caller's
                // transaction and can hang on its locks.
                console.warn(
                  `[MemoryStore] entity-graph relation chunk ${chunkIndex} (${chunk.length} edges) failed inside the caller transaction for trace ${trace.id}: ${inTxError.message}`,
                );
                return inTxError.recovered;
              }
              // Batch relation writes failed twice: fall back to per-edge upserts so surviving
              // edges still persist even when the batch call or an individual edge fails.
              let failedEdges = 0;
              let lastError: unknown = batchError;
              for (const relation of chunk) {
                try {
                  await kg.upsertRelation(relation);
                } catch (edgeError) {
                  failedEdges += 1;
                  lastError = edgeError;
                }
              }
              if (failedEdges > 0) {
                const message = lastError instanceof Error ? lastError.message : String(lastError);
                console.warn(
                  `[MemoryStore] entity-graph relation chunk ${chunkIndex} (${failedEdges} of ${chunk.length} edges) failed for trace ${trace.id}: ${message}`,
                );
              }
              return true;
            }
          }
        };

        let chunkIndex = 0;
        let relationChunk: CoOccursRelationInput[] = [];
        for (let i = 0; i < targetIds.length; i++) {
          for (let j = i + 1; j < targetIds.length; j++) {
            const a = targetIds[i] < targetIds[j] ? targetIds[i] : targetIds[j];
            const b = targetIds[i] < targetIds[j] ? targetIds[j] : targetIds[i];
            relationChunk.push({
              id: `co:${traceScopeKey}:${trace.id}:${a}:${b}`,
              sourceId: a,
              targetId: b,
              type: 'related_to',
              label: 'co_occurs',
              weight: 1,
              bidirectional: true,
              confidence: 1,
              source: { type: 'conversation', timestamp: now },
              properties: { traceId: trace.id, scopeKey: traceScopeKey, timestamp: now },
            });
            if (relationChunk.length >= budget) {
              const canContinue = await flushRelationChunk(relationChunk, chunkIndex);
              if (!canContinue) return;
              chunkIndex += 1;
              relationChunk = [];
            }
          }
        }
        if (relationChunk.length > 0) {
          await flushRelationChunk(relationChunk, chunkIndex);
        }
        return;
      }
    }

    const persistedIds: string[] = [];
    for (const entity of entityInputs) {
      try {
        await kg.upsertEntity(entity);
        persistedIds.push(entity.id);
      } catch {
        // Non-critical.
      }
    }

    for (let i = 0; i < persistedIds.length; i++) {
      for (let j = i + 1; j < persistedIds.length; j++) {
        const a = persistedIds[i] < persistedIds[j] ? persistedIds[i] : persistedIds[j];
        const b = persistedIds[i] < persistedIds[j] ? persistedIds[j] : persistedIds[i];
        try {
          await kg.upsertRelation({
            id: `co:${traceScopeKey}:${trace.id}:${a}:${b}`,
            sourceId: a,
            targetId: b,
            type: 'related_to',
            label: 'co_occurs',
            weight: 1,
            bidirectional: true,
            confidence: 1,
            source: { type: 'conversation', timestamp: now },
            properties: { traceId: trace.id, scopeKey: traceScopeKey, timestamp: now },
          });
        } catch {
          // Non-critical.
        }
      }
    }
  }

  /**
   * Removes `co_occurs` entity edges written by {@link ingestEntityGraph} for a batch of
   * deleted or moved traces across both standard {@link IKnowledgeGraph} relation methods
   * and persisted Brain `knowledge_edges` rows. Performs at most one durable SQL scan per
   * batch and deduplicates entity relation lookups across all traces in the batch.
   * Non-critical: swallows KG/SQL errors.
   */
  private async removeEntityGraphEdgesForTraces(
    targets: ReadonlyArray<{
      traceId: string;
      entities?: readonly string[];
      scopeKeys?: readonly string[];
    }>,
  ): Promise<void> {
    if (targets.length === 0) return;
    const traceIdSet = new Set<string>();
    for (const t of targets) {
      if (t.traceId) traceIdSet.add(t.traceId);
    }
    if (traceIdSet.size === 0) return;

    const kg = this.config.knowledgeGraph;
    const deletedRelIds = new Set<string>();
    const deleteRel = async (relId: string): Promise<void> => {
      if (deletedRelIds.has(relId)) return;
      deletedRelIds.add(relId);
      try {
        await kg.deleteRelation(relId);
      } catch {
        // Non-critical.
      }
    };

    const uniqueEntityIds = new Set<string>();
    for (const target of targets) {
      const slugs = [...new Set((target.entities ?? []).map(slugifyEntityId).filter((id) => id.length > 0))];
      if (slugs.length === 0) continue;
      for (const slug of slugs) uniqueEntityIds.add(slug);
      if (target.scopeKeys && target.scopeKeys.length > 0) {
        for (const sk of target.scopeKeys) {
          for (let i = 0; i < slugs.length; i++) {
            for (let j = i + 1; j < slugs.length; j++) {
              const a = slugs[i] < slugs[j] ? slugs[i] : slugs[j];
              const b = slugs[i] < slugs[j] ? slugs[j] : slugs[i];
              await deleteRel(`co:${sk}:${target.traceId}:${a}:${b}`);
            }
          }
        }
      }
    }

    for (const entityId of uniqueEntityIds) {
      try {
        const rels = await kg.getRelations(entityId, { direction: 'both', types: ['related_to'] });
        for (const rel of rels) {
          const relTraceId = rel.properties?.traceId;
          if (rel.label === 'co_occurs' && typeof relTraceId === 'string' && traceIdSet.has(relTraceId)) {
            await deleteRel(rel.id);
          }
        }
      } catch {
        // Non-critical.
      }
    }

    const brain = this.brain;
    if (brain) {
      try {
        let rows: Array<{ id: string; metadata: string }>;
        if (traceIdSet.size === 1) {
          const [singleId] = traceIdSet;
          const needle = `"traceId":${JSON.stringify(singleId)}`;
          const escaped = needle.replace(/[!%_]/g, '!$&');
          rows = await brain.all<{ id: string; metadata: string }>(
            `SELECT id, metadata
               FROM ${brain.tables.knowledge_edges}
              WHERE brain_id = ? AND type = 'related_to' AND metadata LIKE ? ESCAPE '!'`,
            [brain.brainId, `%${escaped}%`],
          );
        } else {
          // One single scan over `co_occurs` edges for the entire batch rather than N scans per trace.
          const coOccursEscaped = 'co_occurs'.replace(/[!%_]/g, '!$&');
          rows = await brain.all<{ id: string; metadata: string }>(
            `SELECT id, metadata
               FROM ${brain.tables.knowledge_edges}
              WHERE brain_id = ? AND type = 'related_to' AND metadata LIKE ? ESCAPE '!'`,
            [brain.brainId, `%${coOccursEscaped}%`],
          );
        }
        const sqlEdgeIds: string[] = [];
        for (const row of rows) {
          const meta = row.metadata
            ? safeParseJson<{ _label?: unknown; _properties?: Record<string, unknown> }>(row.metadata)
            : undefined;
          const rowTraceId = meta?._properties?.traceId;
          if (meta?._label === 'co_occurs' && typeof rowTraceId === 'string' && traceIdSet.has(rowTraceId)) {
            sqlEdgeIds.push(row.id);
          }
        }
        // Delete durable rows directly through the Brain SQL table so they are removed even when
        // this store uses an in-memory KnowledgeGraph over a shared durable Brain.
        for (let offset = 0; offset < sqlEdgeIds.length; offset += 400) {
          const chunk = sqlEdgeIds.slice(offset, offset + 400);
          const placeholders = chunk.map(() => '?').join(', ');
          await brain.run(
            `DELETE FROM ${brain.tables.knowledge_edges} WHERE brain_id = ? AND id IN (${placeholders})`,
            [brain.brainId, ...chunk],
          );
        }
        for (const id of sqlEdgeIds) {
          await deleteRel(id);
        }
      } catch {
        // Non-critical: table may not hold edges when a non-SQL knowledge graph is in use.
      }
    }
  }

  /**
   * Removes any remaining persisted `co_occurs` entity edges stamped with `(scope, scopeId)`
   * after full scope deletion. Non-critical: swallows KG/SQL errors.
   */
  private async removeEntityGraphEdgesForScope(scope: MemoryScope, scopeId: string): Promise<void> {
    const brain = this.brain;
    if (!brain) return;
    const targetScopeKey = scopeKey(scope, scopeId);
    try {
      const needle = `"scopeKey":${JSON.stringify(targetScopeKey)}`;
      const escaped = needle.replace(/[!%_]/g, '!$&');
      const rows = await brain.all<{ id: string; metadata: string }>(
        `SELECT id, metadata
           FROM ${brain.tables.knowledge_edges}
          WHERE brain_id = ? AND type = 'related_to' AND metadata LIKE ? ESCAPE '!'`,
        [brain.brainId, `%${escaped}%`],
      );
      const sqlEdgeIds: string[] = [];
      for (const row of rows) {
        const meta = row.metadata
          ? safeParseJson<{ _label?: unknown; _properties?: Record<string, unknown> }>(row.metadata)
          : undefined;
        if (meta?._label === 'co_occurs' && meta._properties?.scopeKey === targetScopeKey) {
          sqlEdgeIds.push(row.id);
        }
      }
      for (let offset = 0; offset < sqlEdgeIds.length; offset += 400) {
        const chunk = sqlEdgeIds.slice(offset, offset + 400);
        const placeholders = chunk.map(() => '?').join(', ');
        await brain.run(
          `DELETE FROM ${brain.tables.knowledge_edges} WHERE brain_id = ? AND id IN (${placeholders})`,
          [brain.brainId, ...chunk],
        );
      }
      for (const id of sqlEdgeIds) {
        await this.config.knowledgeGraph.deleteRelation(id).catch(() => undefined);
      }
    } catch {
      // Non-critical.
    }
  }
}
