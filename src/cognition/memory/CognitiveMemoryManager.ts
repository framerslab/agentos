/**
 * @fileoverview Top-level orchestrator for the Cognitive Memory System.
 *
 * Ties together encoding, decay, working memory, store, prompt assembly,
 * and Batch 2 modules (observer, reflector, graph, prospective, consolidation).
 *
 * Batch 2 hooks activate automatically when the relevant config is provided.
 * They degrade gracefully (no-op) when modules are absent.
 *
 * @module agentos/memory/CognitiveMemoryManager
 */

import { uuid } from './core/util/crossPlatformCrypto.js';

import type {
  MemoryTrace,
  MemoryType,
  MemoryScope,
  MemoryExchangeMetadata,
  RelativeDateAnnotation,
  ScoredMemoryTrace,
  CognitiveRetrievalOptions,
  CognitiveRetrievalResult,
  AssembledMemoryContext,
  AssembledLineOutcome,
  MemoryHealthReport,
  ContentFeatures,
} from './core/types.js';
import { DEFAULT_TRUST_POLICY_BY_SOURCE, isQuarantinedFromSemanticPromotion, PREMISE_QUARANTINE_TAG } from './core/types.js';
import type { CognitiveMemoryConfig, ManagerRecallConfig, PADState, HexacoTraits } from './core/config.js';
import type {
  ExtractionCallOptions,
  ExtractionObservationOptions,
  ExtractionRole,
} from './extraction/policy.js';
import {
  DEFAULT_ENCODING_CONFIG,
  DEFAULT_DECAY_CONFIG,
  DEFAULT_BUDGET_ALLOCATION,
  DEFAULT_GRAPH_CONFIG,
} from './core/config.js';
import { computeEncodingStrength, buildEmotionalContext } from './core/encoding/EncodingModel.js';
import {
  createFeatureDetector,
  type IContentFeatureDetector,
} from './core/encoding/ContentFeatureDetector.js';
import { computeCurrentStrength } from './core/decay/DecayModel.js';
import { eventTimeOf } from './core/eventTime.js';
import {
  MemoryStore,
  isUsableEmbedding,
  mindFilingRefusal,
} from './retrieval/store/MemoryStore.js';
import {
  MEMORY_RECALL_CAPTURE_VERSION,
  candidatesFrom,
  type MemoryRecallCapture,
  type RankedRecallCandidate,
  type RecallCaptureMode,
  type RetrievalRecallReport,
} from './retrieval/recall/capture.js';
import { assertRecallConfig } from './retrieval/recall/budget.js';
import { dedupeTokens, nearDuplicate } from './retrieval/recall/dedupe.js';
import { isEligibleForRecall } from './retrieval/recall/eligibility.js';
import { RECALL_CONSTANTS } from './retrieval/recall/fuse.js';
import { RecallPipeline } from './retrieval/recall/pipeline.js';
import {
  ScopedGraphRagManager,
  filterVerifiedGraphRagContextItems,
  liveBrainGraphRags,
  loadTracesWithinDeadline,
  registerBrainGraphRag,
  verifyGraphRagContextItems,
  type GraphRagContextEligibilityQuery,
  type GraphRagContextItem,
} from './retrieval/recall/scopedGraphRag.js';
import { recallLog } from './retrieval/recall/log.js';
import { extractEntities } from './retrieval/graph/extraction/index.js';
import { CognitiveWorkingMemory } from './core/working/CognitiveWorkingMemory.js';
import {
  assembleMemoryContext,
  type MemoryAssemblerInput,
  type MemoryGraphAssociation,
} from './core/prompt/MemoryPromptAssembler.js';
import {
  asShownInMemoryBlock,
  projectCurrentTraceContent,
} from './core/prompt/MemoryFormatters.js';

// Batch 2 imports
import type { IMemoryGraph, ActivatedNode } from './retrieval/graph/IMemoryGraph.js';
import { GraphologyMemoryGraph } from './retrieval/graph/GraphologyMemoryGraph.js';
import { KnowledgeGraphMemoryGraph } from './retrieval/graph/KnowledgeGraphMemoryGraph.js';
import { MemoryObserver, type ObservationNote } from './pipeline/observation/MemoryObserver.js';
import { MemoryReflector } from './pipeline/observation/MemoryReflector.js';
import {
  ProspectiveMemoryManager,
  type ProspectiveMemoryItem,
} from './retrieval/prospective/ProspectiveMemoryManager.js';
import {
  ConsolidationPipeline,
  type ConsolidationResult,
} from './pipeline/consolidation/ConsolidationPipeline.js';
import { FactStore } from './retrieval/fact-graph/FactStore.js';
import {
  AsyncFactSupersession,
  type SupersessionCycleResult,
} from './retrieval/fact-supersession/AsyncFactSupersession.js';
import { isHistoricalPriorQuery } from './retrieval/hybrid/HybridRetriever.js';
import {
  TypedNetworkStore,
  TypedNetworkObserver,
  TypedSpreadingActivation,
  TypedNetworkRetriever,
} from './retrieval/typed-network/index.js';

// Batch 3: Infinite Context
import { ContextWindowManager } from './pipeline/context/ContextWindowManager.js';
import { createLogger } from '../../core/logging/index.js';
import type { ContextMessage, CompactionEntry } from './pipeline/context/types.js';
import type { ContextWindowStats } from './pipeline/context/ContextWindowManager.js';
import {
  evaluateRetrievalConfidence,
  resolveMemoryRetrievalPolicy,
} from '../rag/unified/index.js';

import { traceUsersOf } from './retrieval/store/tracePersistence.js';

// HyDE (Hypothetical Document Embedding) for improved memory retrieval
import type { HydeRetriever } from '../rag/HydeRetriever.js';
import { createContentSafeConsole } from '../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('cognitive_memory');

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

/**
 * Result from a forced reflection via {@link CognitiveMemoryManager.flushReflection}.
 * Step-8: used to surface reflection-derived trace IDs so downstream
 * consumers (e.g. a hybrid BM25 index) can apply side effects.
 */
export interface FlushReflectionResult {
  /** IDs of traces newly encoded from the reflection result. */
  encodedTraceIds: string[];
  /** IDs of existing traces soft-deleted because they were superseded. */
  supersededTraceIds: string[];
  /** Compression ratio achieved by the reflection. */
  compressionRatio: number;
}

function reminderLine(item: ProspectiveMemoryItem): string {
  return `[${item.triggerType}] ${item.content}`;
}

/** What {@link ICognitiveMemoryManager.deleteScope} and `deleteTraces` did. */
export interface MemoryDeletion {
  /**
   * Traces deleted: those with a Brain row or live in the store (with no Brain, a live document of the vector index
   * counts), so a call made again counts none.
   */
  deleted: number;
  /** Whether the knowledge graph's episodic copies were deleted with them (`IKnowledgeGraph.deleteMemories`). */
  graph: 'reached' | 'not_supported';
}

/** Limits a guard's read to the scopes already authorized for this turn. */
interface GuardrailSearchOptions {
  scopes: NonNullable<CognitiveRetrievalOptions['scopes']>;
  assistantOnly?: boolean;
  now?: number;
}

/** Per-trace options accepted by {@link ICognitiveMemoryManager.encode} and {@link EncodeBatchItem.options}. */
export type EncodeOptions = ExtractionCallOptions & {
  type?: MemoryType;
  scope?: MemoryScope;
  scopeId?: string;
  sourceType?: MemoryTrace['provenance']['sourceType'];
  importance?: number;
  contentSentiment?: number;
  /** Keep this trace as an episode only, even if the caller requested a fact. */
  quarantinedFromSemanticPromotion?: boolean;
  /** The verdict and speaker classification contain no turn text. */
  premiseGuardVerdict?: import('../../safety/guardrails/builtin/PremiseContradictionGuardrail.js').PremiseGuardVerdict;
  speakerProvenance?: 'user_asserted' | 'agreed';
  confidence?: number;
  tags?: string[];
  entities?: string[];
  /** {@link MemoryTrace.turnUserId}: set on a trace a turn with no learner files for a second user. */
  turnUserId?: string;
  /** Other users named by a restored trace. @internal */
  contributorIds?: string[];
  /** Who filed a restored thread trace. @internal */
  threadFiler?: string;
  /**
   * {@link MemoryTrace.filing}: set on a trace a souled agent's mind files for a turn. A manager configured with
   * `rows: 'mind'` files a `conversation` trace that carries one, under the conversation key of its subject
   * (`scopeId`), and rejects any other before its text reaches the feature detector or the embedding model.
   *
   * @internal
   */
  filing?: MemoryTrace['filing'];
  /**
   * When encoding a subjective trace from `PerspectiveObserver`
   * (`@framers/agentos/memory/pipeline/observation/PerspectiveObserver`),
   * thread the source-event identifiers through so the resulting
   * {@link MemoryTrace} carries the `MechanismMetadata` fields that
   * `applyReconsolidation` reads at retrieval time.
   */
  perspectiveSource?: { eventId: string; eventHash: string };
  /**
   * When the input was said, in Unix milliseconds; unset is `Date.now()`. A host that files a past conversation
   * (an import, a migration, a replay) passes each turn's own time. The trace's `createdAt`,
   * `provenance.sourceTimestamp` and first `lastAccessedAt` take it, and the memory graph's node its
   * `createdAt`; `updatedAt` stays the wall clock, as does every other clock the write reads (working memory,
   * the mechanisms, durability stamps). Consolidation's decay sweep and the mechanisms that age a trace (temporal
   * gist, involuntary recall, feeling-of-knowing) compare the wall clock with the `createdAt` or `lastAccessedAt`
   * this sets, so a trace filed at a past time is that old to them, and is pruned or gisted at their next run
   * unless a recall with no `at` reaches it first. A store opened afresh over the Brain loads its 1,000 traces
   * newest by `createdAt`, so after a restart a past-dated trace loads only while it is among them; a host filing
   * past conversations calls `getStore().hydrateScope(scope, scopeId)` for the scopes it serves. A value that is
   * not a finite number is refused with a `TypeError` naming `at`, and one that is not a whole number of
   * milliseconds, is at or before the epoch, or lies more than a day after the wall clock with a `RangeError`
   * naming it, before anything is filed.
   */
  at?: number;
  /** Optional clamped [0.85, 1.35] relational salience multiplier supplied by RelationshipEngine. */
  relationshipSalience?: number;
  /**
   * Typed conversational exchange metadata (`episodeGroupId`, `chunkIndex`, `turnRange`, `participants`,
   * `prevTraceId`, `nextTraceId`) stored under `trace.structuredData.exchange` without exposing open
   * `structuredData` fields that could overwrite `premiseGuard`.
   */
  exchange?: MemoryExchangeMetadata;
  /**
   * Structured deterministic relative-date annotations stored under `trace.structuredData.temporalAnnotations`.
   */
  temporalAnnotations?: RelativeDateAnnotation[];
};

/** One item passed to {@link ICognitiveMemoryManager.encodeBatch}. */
export interface EncodeBatchItem {
  input: string;
  mood?: PADState;
  gmiMood?: string;
  options?: EncodeOptions;
}

/** Batch execution options for {@link ICognitiveMemoryManager.encodeBatch}. */
export interface EncodeBatchOptions {
  /** Maximum texts embedded per `embeddingManager.generateEmbeddings` call. @default 64 */
  batchSize?: number;
  /**
   * Skip recording redundant episodic memory copies in `knowledgeGraph` and `IMemoryGraph`
   * when `enableGraphActivation` is false. @default false
   */
  skipGraphCopy?: boolean;
  /**
   * Skip enqueuing background async fact-supersession scans during bulk historical loads.
   * @default false
   */
  skipAsyncSupersession?: boolean;
}

export interface ICognitiveMemoryManager {
  /** Read exact words for premise verification without triggering ordinary recall side effects. */
  searchExactWordsForGuardrail?(query: string, options: GuardrailSearchOptions): Promise<MemoryTrace[]>;
  initialize(config: CognitiveMemoryConfig): Promise<void>;

  /**
   * Encode a new input into a memory trace. Called after each user message.
   *
   * The `ExtractionCallOptions` fields of `options` (`inputKind`, `turnId`, `role`,
   * `subjectId`, `extraction`) are reserved for the conversational extraction pipeline
   * and have no effect in this release: the manager does not read them, and
   * `extraction: false` does not keep the input from a configured model callback.
   *
   * `sourceType` defaults to `user_statement`. A trace with that sourceType whose first tag is `user` is the form a
   * GMI files a person's message in, and the memory block shows its line as the person's words, starting `They said: `;
   * a host filing a fact of its own names another first tag or another sourceType.
   */
  encode(
    input: string,
    mood: PADState,
    gmiMood: string,
    options?: EncodeOptions
  ): Promise<MemoryTrace>;

  /**
   * Encode a batch of inputs into long-term memory traces in bulk, pre-computing
   * embeddings in `batchSize` chunks (default `64`) at most once per unique text
   * and committing vector and durable SQL rows in a single batched write.
   */
  encodeBatch?(
    items: readonly EncodeBatchItem[],
    batchOptions?: EncodeBatchOptions,
  ): Promise<MemoryTrace[]>;

  /** Retrieve relevant memories for a query. Called before prompt construction. */
  retrieve(
    query: string,
    mood: PADState,
    options?: CognitiveRetrievalOptions
  ): Promise<CognitiveRetrievalResult>;

  /** Assemble memory context for prompt injection within a token budget. */
  assembleForPrompt(
    query: string,
    tokenBudget: number,
    mood: PADState,
    options?: CognitiveRetrievalOptions
  ): Promise<AssembledMemoryContext>;

  /**
   * Renders again, at `tokenBudget`, a context this manager returned from `assembleForPrompt` (or from this method):
   * the same candidates and sections through the assembler alone, with no retrieval, embedding or rerank call. A GMI
   * calls it when a model's share of the prompt is smaller than the block it assembled for the turn. Optional: a
   * caller without it asks `assembleForPrompt` again at the lower budget.
   *
   * @throws {Error} For a context this manager did not return.
   */
  reassembleForBudget?(context: AssembledMemoryContext, tokenBudget: number): Promise<AssembledMemoryContext>;

  /**
   * Feed a message to the observer (Batch 2). Returns notes if threshold reached.
   *
   * Name the owner with `scope` and `scopeId` to keep reminders from this message.
   */
  observe?(
    role: ExtractionRole,
    content: string,
    mood?: PADState,
    options?: ExtractionObservationOptions & { contentSentiment?: number; quarantinedFromSemanticPromotion?: boolean }
  ): Promise<ObservationNote[] | null>;

  /** Check prospective memory triggers (Batch 2). */
  checkProspective?(context: {
    now?: number;
    events?: string[];
    scopes?: CognitiveRetrievalOptions['scopes'];
    queryText?: string;
    queryEmbedding?: number[];
    /**
     * Policy-tier ceiling: drop prospective items whose `tierRank` exceeds it,
     * matching the assembly path. Forwarded to `prospective.check`.
     */
    maxTierRank?: number;
  }): Promise<ProspectiveMemoryItem[]>;

  /** Register a new prospective reminder/intention. */
  registerProspective?(
    input: Omit<ProspectiveMemoryItem, 'id' | 'triggered' | 'createdAt' | 'cueEmbedding'> & {
      cueText?: string;
    }
  ): Promise<ProspectiveMemoryItem>;

  /** List active prospective reminders. */
  listProspective?(): Promise<ProspectiveMemoryItem[]>;

  /** Remove a prospective reminder. */
  removeProspective?(id: string): Promise<boolean>;

  /** Run consolidation cycle (Batch 2). */
  runConsolidation?(): Promise<ConsolidationResult>;

  /** Flush all debounced per-scope async fact supersession queues immediately. */
  flushSupersession?(): Promise<SupersessionCycleResult>;

  /** Access the attached FactStore synchronized by async supersession and GDPR deletions. */
  getFactStore?(): FactStore | null;

  /** Get memory health diagnostics. */
  getMemoryHealth(): Promise<MemoryHealthReport>;

  /** Access the underlying long-term memory store for diagnostics/devtools. */
  getStore(): MemoryStore;

  /**
   * Total number of memory traces currently resident in the manager's
   * in-memory trace cache. Ergonomic passthrough to
   * {@link MemoryStore.getTraceCount}; used by agentos-bench for
   * memory-footprint telemetry.
   */
  getTraceCount(): number;

  /** Access the working-memory model for diagnostics/devtools. */
  getWorkingMemory(): CognitiveWorkingMemory;

  /** Get the resolved cognitive-memory runtime config. */
  getConfig(): CognitiveMemoryConfig;

  /** Get graph module when enabled. */
  getGraph(): IMemoryGraph | null;

  /** Get observer module when enabled. */
  getObserver(): MemoryObserver | null;

  /** Get the memory reflector if configured, or `null`. */
  getReflector(): MemoryReflector | null;

  /**
   * Step-8: Force the memory reflector to run over any pending observation
   * notes regardless of accumulated-token threshold. Encoded reflection
   * traces land in the memory store; superseded trace IDs are soft-deleted.
   * Returns the IDs so callers can apply side effects (e.g. BM25 indexing).
   *
   * @param mood - Optional mood override passed to each encoded trace.
   * @param scopeOverride - When set, overrides the `scope` + `scopeId` on
   *   every reflection-derived trace before encoding. Needed when the
   *   caller (e.g. bench adapter) needs all reflection traces to land in
   *   the same scope the retrieval path queries, regardless of what the
   *   reflector LLM invented.
   */
  flushReflection(
    mood?: PADState,
    scopeOverride?: { scope: MemoryScope; scopeId: string },
  ): Promise<FlushReflectionResult>;

  /** Get prospective-memory manager when enabled. */
  getProspective(): ProspectiveMemoryManager | null;

  /**
   * Attach a HyDE retriever for hypothesis-driven memory recall.
   * Pass `null` to disable.
   */
  setHydeRetriever?(retriever: HydeRetriever | null): void;

  /** Get the HyDE retriever if configured, or `null`. */
  getHydeRetriever?(): HydeRetriever | null;

  /**
   * The `rerankerService` the manager's configuration was given, or `null`.
   * The manager never calls it: memory rerank is `recall.rerank`. A caller
   * reads it to build a retriever of its own (a `HybridRetriever`, a
   * `SessionRetriever`) over the same service.
   */
  getRerankerService?(): import('../rag/reranking/RerankerService.js').RerankerService | null;

  /**
   * Resolves when memory rerank's model has loaded or been found
   * unavailable; at once with no `recall.rerank` or with `{ kind: 'llm' }`.
   * For a deploy step that warms the local model before the process reports
   * healthy. Never rejects.
   */
  recallReady?(): Promise<void>;

  /**
   * Resolves once every worker in a configured multi-worker local reranker pool
   * has settled startup; at once with no `recall.rerank` or with `{ kind: 'llm' }`.
   * Never rejects.
   */
  recallAllReady?(): Promise<void>;

  /**
   * Replaces recall settings on a built manager, field by field over the
   * ones it holds: for a host or a bench that is handed a manager it did
   * not construct. The values are checked as at construction. A `rerank`
   * builds that provider and starts its load, and the call resolves when
   * the load has settled or that reranker is stopped. While it loads, turns run
   * unreranked, reason `loading`. This is the only way to change `rerank`
   * on a built manager: its provider is built once.
   *
   * @throws {RecallOptionError} Naming the field, after one
   *   `memory.recall.option_rejected` line; the settings stay as they were.
   */
  applyRecallConfig?(recall: ManagerRecallConfig): Promise<void>;

  /** Get infinite-context runtime stats when enabled. */
  getContextWindowStats(): ContextWindowStats | null;

  /** Get a human-readable compaction/transparency report when enabled. */
  getContextTransparencyReport(): string | null;

  /**
   * Return the verbatim content that was archived when this trace was
   * consolidated, or `null` if the trace is not gisted/archived or the
   * archive is unreachable.
   *
   * @param traceId - The trace id to rehydrate.
   * @param requestContext - Optional caller hint for audit.
   * @returns The original verbatim content, or `null`.
   */
  rehydrate?(traceId: string, requestContext?: string): Promise<string | null>;

  /**
   * Delete every trace of one scope for good, as an account deletion needs: its memory-graph node, its original in
   * the configured archive and the typed facts extracted from it, then the trace in the cache (every store over the
   * Brain in this process keeps none of its words), the vector index and the Brain, and the knowledge graph's
   * episodic copy (`MemoryStore.deleteScope`). With no Brain, the scope's documents in the vector index are found and
   * deleted too, those another store filed before a restart included. With `turnUserId`, only the scope's traces
   * that name the user as a speaker or contributor. Optional, so a host's own
   * implementation keeps compiling.
   *
   * @throws TypeError when `scopeId` is empty, so a caller's missing id never deletes every trace filed under no scope
   *   id, or when `turnUserId` is given and is not a non-empty string.
   */
  deleteScope?(scope: MemoryScope, scopeId: string, options?: { turnUserId?: string }): Promise<MemoryDeletion>;

  /**
   * Delete the given traces for good, as {@link deleteScope} does for a scope. An id with no Brain row and no trace in
   * the store is skipped; with no Brain, a trace the store never loaded is reached through `deleteScope` alone.
   */
  deleteTraces?(traceIds: readonly string[]): Promise<MemoryDeletion>;

  /**
   * Runs `run` with what encoding `text` calls a model for worked out first: its content features and its vector. An
   * {@link encode} of that text made while `run` runs takes them as they are and calls no model for them. A souled
   * agent's mind encodes inside a guarded write, which on a PostgreSQL store holds the store's write barrier and a
   * connection: it works these out here, before the write starts. A model call that fails here is made again by the
   * encode, inside the write: the store keeps no trace without a vector. Optional, so a host's own implementation keeps
   * compiling.
   */
  withPreparedEncoding?<T>(text: string, run: () => Promise<T>): Promise<T>;

  /**
   * Re-files the Brain's plain `user` and `persona` scope ids that hold a `/`, a `%` or a `:` in the encoded form a
   * learning layer reads, once per Brain, and moves what the manager's store holds of the traces it moved; on a Brain
   * another handle or process re-filed, the store follows the Brain's rows (`MemoryStore.ensureEncodedScopeIds`). The
   * layer calls it when it first opens the manager. Optional, so a host's own implementation keeps compiling.
   *
   * @returns How many traces its re-file moved: none when the Brain held the record already.
   */
  ensureEncodedScopeIds?(): Promise<number>;

  /** Shutdown and release resources. */
  shutdown(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * Generate a globally unique trace ID.
 * Previous implementation used a monotonic counter (`mt_{timestamp}_{counter}`)
 * which could collide across multiple processes or rapid restarts.
 */
function generateTraceId(): string {
  return `mt_${uuid()}`;
}

function sanitizeExchangeMetadata(
  exchange: MemoryExchangeMetadata | undefined,
): MemoryExchangeMetadata | undefined {
  if (!exchange || typeof exchange !== 'object') return undefined;
  if (typeof exchange.episodeGroupId !== 'string' || exchange.episodeGroupId.trim().length === 0) {
    return undefined;
  }
  if (
    typeof exchange.chunkIndex !== 'number' ||
    !Number.isSafeInteger(exchange.chunkIndex) ||
    exchange.chunkIndex < 0
  ) {
    return undefined;
  }
  const cleaned: MemoryExchangeMetadata = {
    episodeGroupId: exchange.episodeGroupId.trim(),
    chunkIndex: exchange.chunkIndex,
  };
  if (
    Array.isArray(exchange.turnRange) &&
    exchange.turnRange.length === 2 &&
    Number.isFinite(exchange.turnRange[0]) &&
    Number.isFinite(exchange.turnRange[1])
  ) {
    cleaned.turnRange = [exchange.turnRange[0], exchange.turnRange[1]];
  }
  if (Array.isArray(exchange.turnIds)) {
    cleaned.turnIds = exchange.turnIds.filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
  }
  if (Array.isArray(exchange.participants)) {
    cleaned.participants = exchange.participants.filter(
      (p): p is string => typeof p === 'string' && p.length > 0,
    );
  }
  if (typeof exchange.prevTraceId === 'string' && exchange.prevTraceId.length > 0) {
    cleaned.prevTraceId = exchange.prevTraceId;
  }
  if (typeof exchange.nextTraceId === 'string' && exchange.nextTraceId.length > 0) {
    cleaned.nextTraceId = exchange.nextTraceId;
  }
  return cleaned;
}

function sanitizeTemporalAnnotations(
  annotations: readonly RelativeDateAnnotation[] | undefined,
): RelativeDateAnnotation[] | undefined {
  if (!Array.isArray(annotations) || annotations.length === 0) return undefined;
  const out: RelativeDateAnnotation[] = [];
  for (const ann of annotations) {
    if (!ann || typeof ann !== 'object') continue;
    if (
      typeof ann.phrase === 'string' &&
      typeof ann.resolvedText === 'string' &&
      typeof ann.startIso === 'string' &&
      typeof ann.startOffset === 'number' &&
      typeof ann.endOffset === 'number'
    ) {
      out.push({
        phrase: ann.phrase,
        resolvedText: ann.resolvedText,
        startIso: ann.startIso,
        ...(typeof ann.endIso === 'string' ? { endIso: ann.endIso } : {}),
        startOffset: ann.startOffset,
        endOffset: ann.endOffset,
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

export class CognitiveMemoryManager implements ICognitiveMemoryManager {
  private config!: CognitiveMemoryConfig;
  private store!: MemoryStore;
  private workingMemory!: CognitiveWorkingMemory;
  private featureDetector!: IContentFeatureDetector;
  /** Content features worked out before an encode of their text began, by text ({@link withPreparedEncoding}). */
  private readonly preparedFeatures = new Map<string, { features: ContentFeatures; holds: number }>();
  private initialized = false;
  private lifecycleState: 'uninitialized' | 'initializing' | 'initialized' | 'shutting-down' =
    'uninitialized';
  private lifecycleRequest = 0;
  private lifecycleTail: Promise<void> = Promise.resolve();

  // Batch 2 modules (optional)
  private graph: IMemoryGraph | null = null;
  private graphRag: ScopedGraphRagManager | null = null;
  private unregisterBrainGraphRag: (() => void) | null = null;
  private unregisterBrainListener: (() => void) | null = null;
  private observer: MemoryObserver | null = null;
  private reflector: MemoryReflector | null = null;
  private prospective: ProspectiveMemoryManager | null = null;
  private consolidation: ConsolidationPipeline | null = null;
  private asyncSupersession: AsyncFactSupersession | null = null;
  private factStore: FactStore | null = null;
  private unregisterFactStoreDeleteListener: (() => void) | null = null;

  // Batch 3: Infinite Context (optional)
  private contextWindow: ContextWindowManager | null = null;

  // Cognitive Mechanisms (optional)
  private mechanismsEngine: import('./mechanisms/CognitiveMechanismsEngine.js').CognitiveMechanismsEngine | null = null;

  // The reranker service of the configuration, held for `getRerankerService()` and never called for memory recall.
  private rerankerService: import('../rag/reranking/RerankerService.js').RerankerService | null = null;

  /**
   * The recall legs a retrieval runs and the reranker `recall.rerank` names ({@link RecallPipeline}), over this
   * manager's store and graph as they are at each run.
   */
  private readonly recall = new RecallPipeline({
    store: () => this.store,
    graph: () => this.graph,
    graphConfig: () => this.config?.graph,
    graphRag: () => this.graphRag,
    recall: () => this.config?.recall,
  });

  /**
   * What each context `assembleWith` or `reassembleForBudget` returned was rendered from: the assembler's input, the
   * budget the turn asked for and the context's capture. Keyed by the context object, so an entry goes with it.
   */
  private readonly rendered = new WeakMap<
    AssembledMemoryContext,
    {
      /** Original immutable assembler input from first assembly (never overwritten by transient rerender timeouts). */
      input: MemoryAssemblerInput;
      reminders: ProspectiveMemoryItem[];
      /** Original Layer 1 graph associations from first assembly. */
      baseGraphContext: Array<string | MemoryGraphAssociation>;
      /** Original `shownTexts` snapshot from first assembly, when text capture was active. */
      shownTexts?: AssembledMemoryContext['shownTexts'];
      /** Caller-supplied candidate IDs, kept separate from stored traces during rerender revalidation. */
      suppliedIds: ReadonlySet<string>;
      /** Explicit scope filter passed at first assembly (empty when omitted), matching `filterRecallableTraceIds`. */
      associationScopes: ReadonlyArray<{ scope: MemoryScope; scopeId: string }>;
      /** Original trace content snapshot for each Layer 1 association so edited traces are excluded on rerender. */
      associationContents: ReadonlyMap<string, string>;
      recallEligibility?: GraphRagContextEligibilityQuery;
      /** Original verified GraphRAG provenance items from first assembly. */
      graphRagContextItems?: GraphRagContextItem[];
      graphRagEligibility?: GraphRagContextEligibilityQuery;
      requested: number;
      capture?: MemoryRecallCapture;
    }
  >();

  /**
   * What the block needs of each result `retrieveWith` returned, whatever `recall.capture` says: the candidates a
   * memory question reserved room for, the supplied ones, which seed no graph walk, and any scope-isolated GraphRAG
   * summary lines. Keyed by the result object.
   */
  private readonly recallSelections = new WeakMap<
    CognitiveRetrievalResult,
    {
      reserveFired: boolean;
      reservedIds: string[];
      suppliedIds: string[];
      relevanceTraces?: ScoredMemoryTrace[];
      seedRelevanceTraces?: ScoredMemoryTrace[];
      graphRagContext?: string[];
      graphRagContextItems?: GraphRagContextItem[];
      graphRagEligibility?: GraphRagContextEligibilityQuery;
    }
  >();

  // Memory archive for write-ahead verbatim preservation
  private archive: import('./archive/IMemoryArchive.js').IMemoryArchive | null = null;

  /**
   * Optional HyDE retriever for hypothesis-driven memory recall.
   *
   * When set and `options.hyde` is `true` on a `retrieve()` call, the manager
   * generates a hypothetical memory trace via LLM and uses that text for the
   * embedding-based memory search. This improves recall for vague or abstract
   * queries (e.g. "that deployment discussion last week").
   */
  private hydeRetriever: HydeRetriever | null = null;

  // Stage E: Hindsight 4-network typed observer wiring (optional)
  private typedNetworkStore: TypedNetworkStore | null = null;
  private typedNetworkObserver: TypedNetworkObserver | null = null;
  private typedSpreadingActivation: TypedSpreadingActivation | null = null;
  private typedNetworkRetriever: TypedNetworkRetriever | null = null;
  private typedNetworkVariant: 'minimal' | 'full' | null = null;
  private typedNetworkExtractAtEncode = false;

  /**
   * Builds the manager's resources from `config`.
   *
   * @throws {RecallOptionError} When `config.recall` holds a value of the wrong kind (a `budget.totalTokens` that is
   *   not an integer of at least 0, an unknown `capture`), naming the field, after one `memory.recall.option_rejected`
   *   line; nothing is built.
   * @throws {Error} When the manager is already initialized, or a resource fails to start.
   */
  async initialize(config: CognitiveMemoryConfig): Promise<void> {
    const request = ++this.lifecycleRequest;
    this.lifecycleState = 'initializing';
    await this.enqueueLifecycle(async () => {
      let initializationStarted = false;
      try {
        if (this.initialized) {
          throw new Error('CognitiveMemoryManager is already initialized');
        }
        // The recall settings are checked before anything is built, so a refused value leaves nothing to clean up.
        assertRecallConfig(config.recall, 'CognitiveMemoryManager');
        initializationStarted = true;
        await this.initializeResources(config);
      } catch (error) {
        if (initializationStarted) {
          try {
            await this.cleanupResources();
          } catch (cleanupError) {
            throw new AggregateError(
              [error, cleanupError],
              'CognitiveMemoryManager initialization failed and cleanup also failed',
            );
          }
        }
        throw error;
      } finally {
        if (request === this.lifecycleRequest) {
          this.lifecycleState = this.initialized ? 'initialized' : 'uninitialized';
        }
      }
    });
  }

  private async initializeResources(config: CognitiveMemoryConfig): Promise<void> {
    this.config = config;

    // Cognitive Mechanisms (optional — dynamic import to avoid loading when unused)
    if (config.cognitiveMechanisms) {
      const { CognitiveMechanismsEngine } = await import('./mechanisms/CognitiveMechanismsEngine.js');
      this.mechanismsEngine = new CognitiveMechanismsEngine(config.cognitiveMechanisms, config.traits);
    }

    // Memory store — in-memory vector index for fast reads, with optional
    // Brain write-through for durable persistence across restarts.
    this.store = new MemoryStore({
      vectorStore: config.vectorStore,
      embeddingManager: config.embeddingManager,
      knowledgeGraph: config.knowledgeGraph,
      collectionPrefix: config.collectionPrefix ?? 'cogmem',
      decayConfig: config.decay ? { ...DEFAULT_DECAY_CONFIG, ...config.decay } : undefined,
      mechanismsEngine: this.mechanismsEngine ?? undefined,
      moodProvider: config.moodProvider,
      enableGraphActivation: config.enableGraphActivation ?? false,
      ...(config.persistAccessState === false ? { persistAccessState: false } : {}),
      ...(config.rows === 'mind' ? { rows: 'mind' as const } : {}),
      ...(config.hydration === 'scopes' ? { hydration: 'scopes' as const } : {}),
    });

    // Attach Brain for durable write-through when configured.
    // All store/softDelete/recordAccess operations mirror to SQL.
    if (config.brain) {
      this.store.setBrain(config.brain);
    }

    // A reranker service is kept for `getRerankerService()` and never called: memory recall reranks only with the
    // provider `recall.rerank` names, so a remote provider registered in the service receives no memory.
    if (config.rerankerService) {
      this.rerankerService = config.rerankerService;
      recallLog.warn('memory.recall.option_ignored', { option: 'remote_provider' });
    }
    // Memory rerank's provider is built here and its model's load started, never inside a turn.
    this.recall.configureRerank();

    // Cognitive working memory (wraps the existing IWorkingMemory)
    this.workingMemory = this.createWorkingMemory(config);

    // Feature detector
    this.featureDetector = createFeatureDetector(
      config.featureDetectionStrategy,
      config.featureDetectionLlmInvoker
    );

    // --- Memory Graph (enabled by default, opt-out via disabled: true) ---
    // The knowledge graph powers spreading activation (Collins & Quillian model),
    // Hebbian co-activation learning ("neurons that fire together wire together"),
    // and graph-boosted retrieval scoring. It is fundamental to associative memory.
    if (config.graph?.disabled !== true) {
      const graphConfig = { ...DEFAULT_GRAPH_CONFIG, ...config.graph };
      const backend = graphConfig.backend;
      if (backend === 'graphology') {
        this.graph = new GraphologyMemoryGraph();
      } else {
        this.graph = new KnowledgeGraphMemoryGraph(config.knowledgeGraph);
      }
      await this.graph.initialize();
    }

    // --- Layer 2: Per-scope GraphRAG (optional, stacks cleanly with Layer 1 MemoryGraph) ---
    if (config.graphRag?.enabled === true) {
      const graphRag = new ScopedGraphRagManager(config.graphRag, config.embeddingManager);
      this.graphRag = graphRag;
      const bindGraphRagToBrain = (token: object | undefined): void => {
        this.unregisterBrainGraphRag?.();
        this.unregisterBrainGraphRag = token ? registerBrainGraphRag(token, graphRag) : null;
      };
      bindGraphRagToBrain(this.store.getBrain()?.coordinationToken ?? config.brain?.coordinationToken);
      this.unregisterBrainListener = this.store.addBrainListener((attachedBrain) => {
        bindGraphRagToBrain(attachedBrain.coordinationToken);
      });
    }

    // --- Batch 2: Observer ---
    if (config.observer?.llmInvoker) {
      this.observer = new MemoryObserver(config.traits, config.observer);
    }

    // --- Batch 2: Reflector ---
    if (config.reflector?.llmInvoker) {
      this.reflector = new MemoryReflector(config.traits, config.reflector);
    }

    // --- Batch 2: Prospective Memory ---
    const store = this.store;
    this.prospective = new ProspectiveMemoryManager(config.embeddingManager, {
      brain: config.rows === 'mind' ? () => null : () => store.getBrain(),
      agentId: config.agentId,
      hasTrace: (id) => Boolean(store.getTrace(id)?.isActive && !store.isDeletePending(id)),
    });
    if (typeof store.addBrainListener === 'function' && !config.brain && config.rows !== 'mind') {
      store.addBrainListener((brain) => this.prospective?.attach(brain));
    }

    // --- B1: Browser-Safe Decoupled Async FactSupersession & FactStore ---
    // Decoupled from `consolidation.enabled` (which only gates the periodic setInterval timer)
    // and never auto-inherits reflector/observer/featureDetection LLM invokers (`F11`).
    this.factStore = config.factStore ?? new FactStore();
    if (typeof this.store.addHardDeleteListener === 'function') {
      const attachedFactStore = this.factStore;
      this.unregisterFactStoreDeleteListener = this.store.addHardDeleteListener((deletedTraceId) => {
        attachedFactStore.deleteByTraceIds([deletedTraceId]);
        this.prospective?.forget((item) => item.sourceTraceId === deletedTraceId);
      });
    }
    if (config.consolidation?.asyncSupersession?.enabled !== false) {
      this.asyncSupersession = new AsyncFactSupersession({
        store: this.store,
        graph: () => this.graph,
        factStore: this.factStore,
        config: config.consolidation?.asyncSupersession,
      });
    }

    // --- Batch 2: Consolidation Pipeline ---
    // We construct the pipeline whenever consolidation config is
    // supplied OR a graph is present (so `runConsolidation()` is
    // always callable on-demand). The auto-started periodic timer is
    // only armed when `config.consolidation.enabled !== false`.
    // Short-lived contexts (bench runs, tests, one-shot scripts) can
    // suppress the timer by passing `{ enabled: false }` so they
    // don't leak setInterval handles that keep the Node event loop
    // alive past the meaningful work.
    if (config.consolidation || this.graph) {
      this.consolidation = new ConsolidationPipeline({
        store: this.store,
        graph: this.graph ?? undefined,
        traits: config.traits,
        agentId: config.agentId,
        decay: config.decay,
        consolidation: config.consolidation,
        llmInvoker: config.reflector?.llmInvoker ?? config.featureDetectionLlmInvoker,
        mechanismsEngine: this.mechanismsEngine ?? undefined,
        getRelationshipDeltas: config.getRelationshipDeltas,
        asyncSupersession: this.asyncSupersession ?? undefined,
      });
    }

    // --- Batch 3: Infinite Context Window ---
    if (config.infiniteContext?.enabled && config.maxContextTokens) {
      // The summarizer: infiniteContext's own single-prompt invoker, else a
      // (system, user) invoker of the reflector, the observer or feature
      // detection. Without one, compaction writes extractive summaries from the
      // conversation itself, so the window is managed offline too.
      const twoPartInvoker = config.reflector?.llmInvoker
        ?? config.observer?.llmInvoker
        ?? config.featureDetectionLlmInvoker;
      const summarizer: ((prompt: string) => Promise<string>) | undefined =
        config.infiniteContext.llmInvoker
        ?? (twoPartInvoker
          ? (prompt: string) => twoPartInvoker('You are a conversation summarizer.', prompt)
          : undefined);
      if (!summarizer) {
        createLogger('CognitiveMemoryManager').info(
          'Infinite context compacts with extractive summaries: no summarizer is configured',
          { strategy: config.infiniteContext.strategy ?? 'sliding' },
        );
      }

      this.contextWindow = new ContextWindowManager({
        maxContextTokens: config.maxContextTokens,
        infiniteContext: config.infiniteContext,
        llmInvoker: summarizer,
        observer: this.observer ?? undefined,
        reflector: this.reflector ?? undefined,
        onTracesCreated: async (traces) => {
          const encoded: string[] = [];
          for (const partial of traces) {
            if (partial.content) {
              const mood = config.moodProvider();
              const trace = await this.encode(
                partial.content,
                mood,
                'neutral',
                {
                  type: partial.type ?? 'semantic',
                  scope: partial.scope ?? 'user',
                  sourceType: 'reflection',
                  tags: partial.tags,
                  entities: partial.entities,
                },
              );
              encoded.push(trace.id);
            }
          }
          return encoded;
        },
      });
    }

    // --- HyDE Retriever (auto-attached when any LLM invoker is available) ---
    // Generates hypothetical memory traces for improved recall on vague queries.
    // Opt-in per query via retrieve({ hyde: true }). Based on the "generation
    // effect" — generating what a memory WOULD look like activates retrieval
    // pathways more effectively than raw query embedding.
    const anyLlmInvoker = config.reflector?.llmInvoker
      ?? config.observer?.llmInvoker
      ?? config.featureDetectionLlmInvoker;
    if (anyLlmInvoker && !this.hydeRetriever) {
      const { MemoryHydeRetriever } = await import('./retrieval/hyde/MemoryHydeRetriever.js');
      this.hydeRetriever = new MemoryHydeRetriever(anyLlmInvoker) as unknown as HydeRetriever;
    }

    // --- Memory Archive ---
    if (config.archive) {
      this.archive = config.archive;
    }

    // --- Stage E: Hindsight 4-network typed observer (optional) ---
    // The observer needs an LLM invoker to do extraction; if config
    // declares typedNetwork without observerLLM, fail fast with a
    // descriptive error rather than constructing TypedNetworkObserver
    // with an undefined LLM (which would throw deep inside extraction
    // at first encode() call). Mirrors the `config.observer?.llmInvoker`
    // gating used by the legacy observer above.
    if (config.typedNetwork) {
      if (!config.typedNetwork.observerLLM) {
        throw new Error(
          'CognitiveMemoryManager: config.typedNetwork is present but ' +
          'config.typedNetwork.observerLLM is missing. The Stage E ' +
          'typed-network observer requires an LLM invoker. Either supply ' +
          'observerLLM or omit config.typedNetwork to disable the feature.',
        );
      }
      this.typedNetworkVariant = config.typedNetwork.variant;
      this.typedNetworkExtractAtEncode = config.typedNetwork.extractAtEncode ?? false;
      this.typedNetworkStore = new TypedNetworkStore();
      this.typedNetworkObserver = new TypedNetworkObserver({
        llm: config.typedNetwork.observerLLM,
      });
      // Spreading activation only for the 'full' variant. 'minimal' performs
      // bank routing at encode but skips graph traversal at retrieve.
      if (config.typedNetwork.variant === 'full') {
        this.typedSpreadingActivation = new TypedSpreadingActivation({
          decay: config.typedNetwork.decay ?? 0.5,
        });
        // Single retriever instance owned by the manager. Used by retrieve()
        // for both seed-finding and spreading activation. The retriever's
        // internal logic is the single source of truth (case-insensitive
        // entity match, quoted-string extraction, store.iterateFacts walk),
        // so retrieve() calls into it instead of duplicating helpers.
        this.typedNetworkRetriever = new TypedNetworkRetriever({
          store: this.typedNetworkStore,
          spreading: this.typedSpreadingActivation,
          maxDepth: config.typedNetwork.maxDepth ?? 3,
        });
      }
    }

    if (this.consolidation && config.consolidation?.enabled !== false) {
      this.consolidation.start();
    }
    this.initialized = true;
  }

  /** A slot-based working memory over the configured backing store, with this manager's capacity and eviction rule. */
  private createWorkingMemory(config: CognitiveMemoryConfig): CognitiveWorkingMemory {
    return new CognitiveWorkingMemory(config.workingMemory, {
      baseCapacity: config.workingMemoryCapacity ?? 7,
      traits: config.traits,
      activationDecayRate: 0.1,
      minActivation: 0.15,
      onEvict: async (_slotId, traceId) => {
        const trace = this.store.getTrace(traceId);
        // Never resurrect a soft-deleted trace: its isActive=false is a
        // tombstone, not a working-memory focus state. Re-activating it let
        // the spaced-repetition sweep re-embed and re-upsert the deleted
        // document into shared vector recall.
        if (trace && !trace.isActive && !this.store.isDeleted(traceId)) {
          trace.isActive = true;
        }
      },
    });
  }

  /**
   * This manager as one session sees it: the same store, graph and mechanisms,
   * with a working memory of its own. `encode`, `retrieve` and
   * `assembleForPrompt` on the view focus traces in that working memory, and the
   * view's active context lists only the traces the session encoded or recalled.
   * Sessions that call the manager directly share its one working memory, whose
   * slot list (trace ids and activations) is part of every assembled context.
   *
   * `shutdown()` on the view does nothing: whoever owns the manager shuts it down.
   *
   * @returns A view to hand to one session (one GMI).
   */
  forSession(): ICognitiveMemoryManager {
    this.ensureInitialized();
    const workingMemory = this.createWorkingMemory(this.config);
    const own: Pick<ICognitiveMemoryManager, 'encode' | 'encodeBatch' | 'retrieve' | 'assembleForPrompt' | 'getWorkingMemory' | 'shutdown'> = {
      encode: (input, mood, gmiMood, options) => this.encodeInto(workingMemory, input, mood, gmiMood, options),
      encodeBatch: (items, batchOptions) => this.encodeBatchInto(workingMemory, items, batchOptions),
      retrieve: (query, mood, options) => this.retrieveWith(workingMemory, query, mood, options),
      assembleForPrompt: (query, tokenBudget, mood, options) => this.assembleWith(own.retrieve, query, tokenBudget, mood, options),
      getWorkingMemory: () => workingMemory,
      shutdown: async () => undefined,
    };
    return new Proxy<ICognitiveMemoryManager>(this, {
      get: (manager, property) => {
        if (Object.prototype.hasOwnProperty.call(own, property)) return own[property as keyof typeof own];
        const value: unknown = Reflect.get(manager, property, manager);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(manager) : value;
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Stage E typed-network accessors
  // ---------------------------------------------------------------------------

  /** Stage E: typed-network store, or `null` when typed-network not configured. */
  getTypedNetworkStore(): TypedNetworkStore | null {
    return this.typedNetworkStore;
  }

  /** Stage E: typed-network observer (LLM extractor), or `null`. */
  getTypedNetworkObserver(): TypedNetworkObserver | null {
    return this.typedNetworkObserver;
  }

  /** Stage E: typed spreading activation, or `null` (only set for 'full' variant). */
  getTypedSpreadingActivation(): TypedSpreadingActivation | null {
    return this.typedSpreadingActivation;
  }

  // =========================================================================
  // Encode
  // =========================================================================

  async encode(
    input: string,
    mood: PADState,
    gmiMood: string,
    options: EncodeOptions = {}
  ): Promise<MemoryTrace> {
    return this.encodeInto(this.workingMemory, input, mood, gmiMood, options);
  }

  async encodeBatch(
    items: readonly EncodeBatchItem[],
    batchOptions: EncodeBatchOptions = {},
  ): Promise<MemoryTrace[]> {
    return this.encodeBatchInto(this.workingMemory, items, batchOptions);
  }

  /**
   * Runs `run` with the content features and the vector of `text` worked out first: an {@link encode} of that text
   * made meanwhile takes them as they are. A detector or an embedding model that fails here leaves the encode to call
   * it again, inside the caller's write when `run` makes one. Before {@link initialize} has run, `run` runs as it is.
   */
  async withPreparedEncoding<T>(text: string, run: () => Promise<T>): Promise<T> {
    if (!this.initialized || this.lifecycleState !== 'initialized') return run();
    const releases: Array<() => void> = [];
    try {
      try {
        const features = await this.featureDetector.detect(text);
        const entry = this.preparedFeatures.get(text) ?? { features, holds: 0 };
        entry.holds += 1;
        this.preparedFeatures.set(text, entry);
        releases.push(() => {
          if (--entry.holds <= 0 && this.preparedFeatures.get(text) === entry) this.preparedFeatures.delete(text);
        });
      } catch {
        // The encode detects them itself.
      }
      try {
        const response = await this.config.embeddingManager.generateEmbeddings({ texts: text });
        releases.push(this.store.holdPreparedEmbedding(text, response.embeddings[0]));
      } catch {
        // The store generates the vector itself.
      }
      return await run();
    } finally {
      for (const release of releases) release();
    }
  }

  /** {@link encode}, with the new trace focused in `workingMemory`. */
  private async encodeInto(
    workingMemory: CognitiveWorkingMemory,
    input: string,
    mood: PADState,
    gmiMood: string,
    options: EncodeOptions = {}
  ): Promise<MemoryTrace> {
    this.ensureInitialized();
    // The time the input was said: the trace's own times read it, `updatedAt` the wall clock.
    const at = eventTimeOf(options.at, 'CognitiveMemoryManager.encode');

    // A manager of a souled agent's mind refuses here what its store would refuse, before the text reaches the feature
    // detector, the mechanisms or the embedding model.
    if (this.config.rows === 'mind') {
      const refused = mindFilingRefusal(options.scope ?? 'user', options.scopeId ?? this.config.agentId, options.filing);
      if (refused) throw new Error(`CognitiveMemoryManager.encode: ${refused}`);
    }

    const now = Date.now();
    const filedAt = at ?? now;
    const encodingConfig = { ...DEFAULT_ENCODING_CONFIG, ...this.config.encoding };

    // Detect content features, unless they were worked out before the encode began
    const features: ContentFeatures =
      this.preparedFeatures.get(input)?.features ?? (await this.featureDetector.detect(input));

    // Compute encoding strength
    const encoding = computeEncodingStrength(
      mood,
      this.config.traits,
      features,
      options.contentSentiment ?? 0,
      encodingConfig,
      options.relationshipSalience
    );

    // Build emotional context
    const emotionalContext = buildEmotionalContext(mood, gmiMood, options.contentSentiment);

    const resolvedEntities =
      options.entities !== undefined
        ? options.entities
        : this.config.enableGraphActivation
          ? extractEntities(input)
          : [];

    // Create trace
    const resolvedSourceType = options.sourceType ?? 'user_statement';
    const quarantined = options.quarantinedFromSemanticPromotion === true || isQuarantinedFromSemanticPromotion(options);
    const tags = options.tags ?? [];
    const trace: MemoryTrace = {
      id: generateTraceId(),
      type: quarantined ? 'episodic' : options.type ?? 'episodic',
      scope: options.scope ?? 'user',
      scopeId: options.scopeId ?? this.config.agentId,
      content: input,
      entities: resolvedEntities,
      tags: quarantined && !tags.includes(PREMISE_QUARANTINE_TAG) ? [...tags, PREMISE_QUARANTINE_TAG] : tags,
      provenance: {
        sourceType: resolvedSourceType,
        sourceTimestamp: filedAt,
        confidence: quarantined ? Math.min(options.confidence ?? 0.25, 0.35) : options.confidence ?? 0.8,
        verificationCount: 0,
      },
      // Stamp trust policy from the source-type defaults table so callers
      // can immediately gate `usableForAuthorization` / `usableForFactClaim`
      // checks without writing a policy manually. Callers can mutate the
      // returned trace if they need a tighter policy.
      policy: {
        ...DEFAULT_TRUST_POLICY_BY_SOURCE[resolvedSourceType],
        ...(quarantined ? { usableForAuthorization: false, usableForFactClaim: false } : {}),
      },
      emotionalContext,
      ...(typeof options.importance === 'number' && Number.isFinite(options.importance)
        ? { importance: options.importance }
        : {}),
      encodingStrength: encoding.initialStrength,
      stability: encoding.stability,
      retrievalCount: 0,
      lastAccessedAt: filedAt,
      accessCount: 0,
      reinforcementInterval: 3_600_000,
      associatedTraceIds: [],
      createdAt: filedAt,
      updatedAt: now,
      isActive: true,
    };
    if (quarantined || options.speakerProvenance) {
      trace.structuredData = {
        premiseGuard: {
          quarantinedFromSemanticPromotion: quarantined,
          ...(options.premiseGuardVerdict ? { verdict: options.premiseGuardVerdict } : {}),
          ...(options.speakerProvenance ? { speakerProvenance: options.speakerProvenance } : {}),
        },
      };
    }
    Object.assign(trace, traceUsersOf(options));
    // A copy, so the caller's object never changes the stored trace; the store checks its shape.
    if (options.filing) trace.filing = { ...options.filing, subject: { ...options.filing.subject } };

    // Stamp PerspectiveObserver provenance into MechanismMetadata when this
    // trace originated from a subjective rewrite of an objective event. The
    // ID + content hash give downstream queries a back-reference to the source
    // event (e.g. for fan-in across multiple witnesses) and the
    // `perspectiveEncoded` flag tells Reconsolidation to halve drift.
    if (options.perspectiveSource) {
      trace.structuredData = {
        ...(trace.structuredData ?? {}),
        mechanismMetadata: {
          ...(((trace.structuredData ?? {}) as Record<string, unknown>).mechanismMetadata ?? {}),
          perspectiveEncoded: true,
          perspectiveSourceEventId: options.perspectiveSource.eventId,
          perspectiveSourceHash: options.perspectiveSource.eventHash,
        },
      };
    }
    const cleanExchange = sanitizeExchangeMetadata(options.exchange);
    const cleanTemporal = sanitizeTemporalAnnotations(options.temporalAnnotations);
    if (cleanExchange || (cleanTemporal && cleanTemporal.length > 0)) {
      trace.structuredData = {
        ...(trace.structuredData ?? {}),
        ...(cleanExchange ? { exchange: cleanExchange } : {}),
        ...(cleanTemporal && cleanTemporal.length > 0
          ? { temporalAnnotations: cleanTemporal }
          : {}),
      };
    }

    // Cognitive mechanisms: schema encoding (before store, so adjusted strength persists)
    if (!quarantined && this.mechanismsEngine) {
      try {
        const embedding =
          this.store.preparedEmbeddingOf(input) ??
          (await this.config.embeddingManager.generateEmbeddings({ texts: input })).embeddings[0];
        this.mechanismsEngine.onEncoding(trace, embedding);
      } catch {
        // Non-critical — schema encoding is best-effort
      }
    }

    // Store in long-term memory
    await this.store.store(trace);

    // When encoding sequential live turns with `exchange.prevTraceId`, back-link `nextTraceId`
    // onto the preceding same-scope, same-episode trace so forward neighbor expansion works out-of-the-box.
    if (cleanExchange?.prevTraceId && cleanExchange.prevTraceId !== trace.id) {
      if (typeof this.store.linkNextExchangeTrace === 'function') {
        try {
          await this.store.linkNextExchangeTrace(cleanExchange.prevTraceId, trace.id, {
            scope: trace.scope,
            scopeId: trace.scopeId,
            turnUserId: trace.turnUserId ?? null,
            episodeGroupId: cleanExchange.episodeGroupId,
            filingSubject: trace.filing
              ? { kind: trace.filing.subject.kind, id: trace.filing.subject.id }
              : null,
          });
        } catch {
          // Best-effort forward neighbor back-link; never fail the current turn's encode.
        }
      } else {
        const prevTrace = this.store.getTrace(cleanExchange.prevTraceId);
        const prevExchange =
          prevTrace && typeof prevTrace.structuredData?.exchange === 'object'
            ? (prevTrace.structuredData.exchange as Record<string, unknown>)
            : undefined;
        const existingNextId =
          typeof prevExchange?.nextTraceId === 'string' && prevExchange.nextTraceId.length > 0
            ? prevExchange.nextTraceId
            : undefined;
        const canSetNextId =
          existingNextId === undefined ||
          this.store.isDeleted(existingNextId) ||
          this.store.getTrace(existingNextId)?.isActive === false;
        if (
          prevTrace &&
          prevTrace.isActive &&
          !this.store.isDeleted(prevTrace.id) &&
          prevTrace.scope === trace.scope &&
          prevTrace.scopeId === trace.scopeId &&
          (prevTrace.turnUserId ?? null) === (trace.turnUserId ?? null) &&
          prevExchange &&
          prevExchange.episodeGroupId === cleanExchange.episodeGroupId &&
          canSetNextId
        ) {
          const sameSubject =
            !prevTrace.filing && !trace.filing
              ? true
              : Boolean(
                  prevTrace.filing &&
                    trace.filing &&
                    prevTrace.filing.subject.kind === trace.filing.subject.kind &&
                    prevTrace.filing.subject.id === trace.filing.subject.id,
                );
          if (sameSubject) {
            prevTrace.structuredData = {
              ...(prevTrace.structuredData ?? {}),
              exchange: {
                ...(prevTrace.structuredData?.exchange as MemoryExchangeMetadata),
                nextTraceId: trace.id,
              },
            };
            try {
              await this.store.persistTraceMetadata(prevTrace.id);
            } catch {
              // Best-effort forward neighbor back-link; never fail the current turn's encode.
            }
          }
        }
      }
    }

    // Add to working memory
    await workingMemory.focus(trace.id, encoding.initialStrength);

    // Episodes remain recallable, but no graph, supersession or typed fact may be derived from them.
    if (quarantined) return trace;

    // --- Batch 2: Register in memory graph ---
    if (this.graph) {
      await this.graph.addNode(trace.id, {
        type: trace.type,
        scope: trace.scope,
        scopeId: trace.scopeId,
        strength: trace.encodingStrength,
        createdAt: trace.createdAt,
      });
    }

    // --- Layer 2: Buffer for per-scope GraphRAG lazy batch ingestion (O(1)) ---
    this.graphRag?.enqueue(trace);

    // --- B1: Fire-and-forget post-turn async fact supersession (0 ms hot-path tax) ---
    const isAssistantReply =
      resolvedSourceType === 'agent_inference' &&
      Array.isArray(trace.tags) &&
      trace.tags.includes('assistant');
    if (
      !isAssistantReply &&
      (resolvedSourceType === 'user_statement' ||
        resolvedSourceType === 'fact_graph' ||
        trace.type === 'semantic')
    ) {
      this.asyncSupersession?.enqueue(trace);
    }

    // --- Stage E: typed-network extraction (optional, OFF by default) ---
    // Gated on `config.typedNetwork.extractAtEncode` (default false). When
    // false, the consumer is responsible for invoking
    // `getTypedNetworkObserver()?.extract(...)` at the granularity that
    // makes sense (typically session boundaries). This default prevents
    // the bench-style double-extraction pattern: a bench that extracts
    // per-session at LongMemEvalS would otherwise pay 2× the LLM cost.
    //
    // Routes the encoded content through the LLM observer to produce 0+
    // typed facts (W/E/O/S banks) when enabled. Facts are namespaced by
    // the parent trace ID. Best effort: extraction failures are logged
    // to stderr but do not abort the encode (the trace is already persisted).
    if (
      this.typedNetworkExtractAtEncode &&
      this.typedNetworkObserver &&
      this.typedNetworkStore
    ) {
      try {
        const facts = await this.typedNetworkObserver.extract(input, trace.id);
        for (const fact of facts) {
          this.typedNetworkStore.addFact(fact);
        }
      } catch (err) {
        console.warn('[CognitiveMemoryManager] typed-network extraction failed:', err);
      }
    }

    return trace;
  }

  /** {@link encodeBatch}, focusing only the tail `workingMemory` capacity traces into `workingMemory`. */
  private async encodeBatchInto(
    workingMemory: CognitiveWorkingMemory,
    items: readonly EncodeBatchItem[],
    batchOptions: EncodeBatchOptions = {},
  ): Promise<MemoryTrace[]> {
    this.ensureInitialized();
    if (items.length === 0) return [];

    const rawBatchSize = batchOptions.batchSize;
    const batchSize =
      typeof rawBatchSize === 'number' && Number.isFinite(rawBatchSize) && rawBatchSize >= 1
        ? Math.floor(rawBatchSize)
        : 64;

    // Up-front validation of `at` and `rows === 'mind'` across every item before any model or DB call.
    const parsedTimes: Array<number | undefined> = new Array(items.length);
    for (let i = 0; i < items.length; i++) {
      const options = items[i].options ?? {};
      parsedTimes[i] = eventTimeOf(options.at, 'CognitiveMemoryManager.encodeBatch');
      if (this.config.rows === 'mind') {
        const refused = mindFilingRefusal(
          options.scope ?? 'user',
          options.scopeId ?? this.config.agentId,
          options.filing,
        );
        if (refused) throw new Error(`CognitiveMemoryManager.encodeBatch: ${refused}`);
      }
    }

    const now = Date.now();
    const encodingConfig = { ...DEFAULT_ENCODING_CONFIG, ...this.config.encoding };
    const defaultMood: PADState =
      typeof this.config.moodProvider === 'function'
        ? this.config.moodProvider()
        : { valence: 0, arousal: 0, dominance: 0 };

    // Detect content features once per unique text across the batch (reusing preparedFeatures when present).
    const featuresByText = new Map<string, ContentFeatures>();
    const uncachedFeatureTexts: string[] = [];
    for (const item of items) {
      if (featuresByText.has(item.input)) continue;
      const prepared = this.preparedFeatures.get(item.input)?.features;
      if (prepared) {
        featuresByText.set(item.input, prepared);
      } else {
        featuresByText.set(item.input, undefined as unknown as ContentFeatures);
        uncachedFeatureTexts.push(item.input);
      }
    }
    for (let offset = 0; offset < uncachedFeatureTexts.length; offset += batchSize) {
      const slice = uncachedFeatureTexts.slice(offset, offset + batchSize);
      const detected = await Promise.all(slice.map((text) => this.featureDetector.detect(text)));
      for (let i = 0; i < slice.length; i++) {
        featuresByText.set(slice[i], detected[i]);
      }
    }

    const traces: MemoryTrace[] = new Array(items.length);
    const quarantinedFlags: boolean[] = new Array(items.length);
    const initialStrengths: number[] = new Array(items.length);
    const batchExchanges: Array<MemoryExchangeMetadata | undefined> = new Array(items.length);
    const batchTemporals: Array<RelativeDateAnnotation[] | undefined> = new Array(items.length);

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const options = item.options ?? {};
      const mood = item.mood ?? defaultMood;
      const gmiMood = item.gmiMood ?? 'neutral';
      const filedAt = parsedTimes[i] ?? now;
      const features = featuresByText.get(item.input)!;

      const encoding = computeEncodingStrength(
        mood,
        this.config.traits,
        features,
        options.contentSentiment ?? 0,
        encodingConfig,
        options.relationshipSalience,
      );
      const emotionalContext = buildEmotionalContext(mood, gmiMood, options.contentSentiment);
      const resolvedEntities =
        options.entities !== undefined
          ? options.entities
          : this.config.enableGraphActivation
            ? extractEntities(item.input)
            : [];

      const resolvedSourceType = options.sourceType ?? 'user_statement';
      const quarantined =
        options.quarantinedFromSemanticPromotion === true ||
        isQuarantinedFromSemanticPromotion(options);
      const tags = options.tags ?? [];

      const trace: MemoryTrace = {
        id: generateTraceId(),
        type: quarantined ? 'episodic' : options.type ?? 'episodic',
        scope: options.scope ?? 'user',
        scopeId: options.scopeId ?? this.config.agentId,
        content: item.input,
        ...(typeof options.importance === 'number' && Number.isFinite(options.importance)
          ? { importance: options.importance }
          : {}),
        entities: resolvedEntities,
        tags:
          quarantined && !tags.includes(PREMISE_QUARANTINE_TAG)
            ? [...tags, PREMISE_QUARANTINE_TAG]
            : tags,
        provenance: {
          sourceType: resolvedSourceType,
          sourceTimestamp: filedAt,
          confidence: quarantined
            ? Math.min(options.confidence ?? 0.25, 0.35)
            : (options.confidence ?? 0.8),
          verificationCount: 0,
        },
        policy: {
          ...DEFAULT_TRUST_POLICY_BY_SOURCE[resolvedSourceType],
          ...(quarantined ? { usableForAuthorization: false, usableForFactClaim: false } : {}),
        },
        emotionalContext,
        encodingStrength: encoding.initialStrength,
        stability: encoding.stability,
        retrievalCount: 0,
        lastAccessedAt: filedAt,
        accessCount: 0,
        reinforcementInterval: 3_600_000,
        associatedTraceIds: [],
        createdAt: filedAt,
        updatedAt: now,
        isActive: true,
      };

      if (quarantined || options.speakerProvenance) {
        trace.structuredData = {
          premiseGuard: {
            quarantinedFromSemanticPromotion: quarantined,
            ...(options.premiseGuardVerdict ? { verdict: options.premiseGuardVerdict } : {}),
            ...(options.speakerProvenance ? { speakerProvenance: options.speakerProvenance } : {}),
          },
        };
      }
      if (options.turnUserId) trace.turnUserId = options.turnUserId;
      if (options.filing) {
        trace.filing = { ...options.filing, subject: { ...options.filing.subject } };
      }
      if (options.perspectiveSource) {
        trace.structuredData = {
          ...(trace.structuredData ?? {}),
          mechanismMetadata: {
            ...(((trace.structuredData ?? {}) as Record<string, unknown>).mechanismMetadata ?? {}),
            perspectiveEncoded: true,
            perspectiveSourceEventId: options.perspectiveSource.eventId,
            perspectiveSourceHash: options.perspectiveSource.eventHash,
          },
        };
      }

      batchExchanges[i] = sanitizeExchangeMetadata(options.exchange);
      batchTemporals[i] = sanitizeTemporalAnnotations(options.temporalAnnotations);

      traces[i] = trace;
      quarantinedFlags[i] = quarantined;
      initialStrengths[i] = encoding.initialStrength;
    }

    // Automatically doubly-link `prevTraceId` / `nextTraceId` across consecutive batch items
    // sharing the same `episodeGroupId`, consecutive `chunkIndex`, and identical scope/user/subject,
    // without overwriting caller-supplied links.
    for (let i = 1; i < traces.length; i++) {
      const prevEx = batchExchanges[i - 1];
      const currEx = batchExchanges[i];
      if (!prevEx || !currEx) continue;
      if (prevEx.episodeGroupId !== currEx.episodeGroupId) continue;
      if (prevEx.chunkIndex + 1 !== currEx.chunkIndex) continue;
      const prevTrace = traces[i - 1];
      const currTrace = traces[i];
      if (prevTrace.scope !== currTrace.scope || prevTrace.scopeId !== currTrace.scopeId) continue;
      if ((prevTrace.turnUserId ?? null) !== (currTrace.turnUserId ?? null)) continue;
      if (prevTrace.filing || currTrace.filing) {
        if (
          !prevTrace.filing ||
          !currTrace.filing ||
          prevTrace.filing.subject.kind !== currTrace.filing.subject.kind ||
          prevTrace.filing.subject.id !== currTrace.filing.subject.id
        ) {
          continue;
        }
      }
      if (currEx.prevTraceId === undefined) {
        currEx.prevTraceId = prevTrace.id;
      }
      if (prevEx.nextTraceId === undefined) {
        prevEx.nextTraceId = currTrace.id;
      }
    }

    for (let i = 0; i < traces.length; i++) {
      const cleanExchange = batchExchanges[i];
      const cleanTemporal = batchTemporals[i];
      if (cleanExchange || (cleanTemporal && cleanTemporal.length > 0)) {
        traces[i].structuredData = {
          ...(traces[i].structuredData ?? {}),
          ...(cleanExchange ? { exchange: cleanExchange } : {}),
          ...(cleanTemporal && cleanTemporal.length > 0
            ? { temporalAnnotations: cleanTemporal }
            : {}),
        };
      }
    }

    // Pre-embed uncached unique texts in `batchSize` slices and hold prepared embeddings across
    // both `mechanismsEngine.onEncoding` and `store.storeBatch` so embeddings are generated at most ONCE.
    const releases: Array<() => void> = [];
    try {
      const textsToEmbed: string[] = [];
      const seenTexts = new Set<string>();
      for (const trace of traces) {
        if (seenTexts.has(trace.content)) continue;
        seenTexts.add(trace.content);
        if (!this.store.preparedEmbeddingOf(trace.content)) {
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
            const failingTrace = traces.find((t) => t.content === chunkTexts[i]);
            throw new Error(
              `CognitiveMemoryManager.encodeBatch: refusing to persist an empty embedding vector for trace ${failingTrace?.id ?? 'unknown'} ` +
                `(the embedding manager returned no vector for its content); a zero-vector would corrupt recall.`,
            );
          }
          releases.push(this.store.holdPreparedEmbedding(chunkTexts[i], emb));
        }
      }

      if (this.mechanismsEngine) {
        for (let i = 0; i < traces.length; i++) {
          if (quarantinedFlags[i]) continue;
          try {
            const emb = this.store.preparedEmbeddingOf(traces[i].content);
            if (emb) {
              this.mechanismsEngine.onEncoding(traces[i], emb);
            }
          } catch {
            // Non-critical — schema encoding is best-effort
          }
        }
      }

      await this.store.storeBatch(traces, {
        batchSize,
        skipGraphCopy: batchOptions.skipGraphCopy,
      });
    } finally {
      for (const release of releases) release();
    }

    // Focus only the tail working-memory capacity traces to avoid wasted intermediate slot evictions.
    const wmCapacity =
      typeof workingMemory.getCapacity === 'function' ? workingMemory.getCapacity() : 7;
    const focusStart = Math.max(0, traces.length - wmCapacity);
    for (let i = focusStart; i < traces.length; i++) {
      await workingMemory.focus(traces[i].id, initialStrengths[i]);
    }

    const shouldAddGraphNode =
      Boolean(this.graph) &&
      !(batchOptions.skipGraphCopy === true && !this.config.enableGraphActivation);
    const shouldEnqueueSupersession = batchOptions.skipAsyncSupersession !== true;

    for (let i = 0; i < traces.length; i++) {
      if (quarantinedFlags[i]) continue;
      const trace = traces[i];

      if (shouldAddGraphNode) {
        await this.graph!.addNode(trace.id, {
          type: trace.type,
          scope: trace.scope,
          scopeId: trace.scopeId,
          strength: trace.encodingStrength,
          createdAt: trace.createdAt,
        });
      }

      this.graphRag?.enqueue(trace);

      if (shouldEnqueueSupersession) {
        const resolvedSourceType = trace.provenance.sourceType;
        const isAssistantReply =
          resolvedSourceType === 'agent_inference' &&
          Array.isArray(trace.tags) &&
          trace.tags.includes('assistant');
        if (
          !isAssistantReply &&
          (resolvedSourceType === 'user_statement' ||
            resolvedSourceType === 'fact_graph' ||
            trace.type === 'semantic')
        ) {
          this.asyncSupersession?.enqueue(trace);
        }
      }

      if (
        this.typedNetworkExtractAtEncode &&
        this.typedNetworkObserver &&
        this.typedNetworkStore
      ) {
        try {
          const facts = await this.typedNetworkObserver.extract(trace.content, trace.id);
          for (const fact of facts) {
            this.typedNetworkStore.addFact(fact);
          }
        } catch (err) {
          console.warn('[CognitiveMemoryManager] typed-network extraction failed:', err);
        }
      }
    }

    return traces;
  }

  // =========================================================================
  // Retrieve
  // =========================================================================

  /** Read up to six exact matches or four matching assistant replies for this turn. */
  async searchExactWordsForGuardrail(query: string, { scopes, ...opts }: GuardrailSearchOptions): Promise<MemoryTrace[]> {
    this.ensureInitialized();
    return this.recall.searchExactWords(query, scopes, opts);
  }

  async retrieve(
    query: string,
    mood: PADState,
    options: CognitiveRetrievalOptions = {}
  ): Promise<CognitiveRetrievalResult> {
    return this.retrieveWith(this.workingMemory, query, mood, options);
  }

  /** {@link retrieve}, with the recalled traces focused, and the per-turn decay applied, in `workingMemory`. */
  private async retrieveWith(
    workingMemory: CognitiveWorkingMemory,
    query: string,
    mood: PADState,
    options: CognitiveRetrievalOptions = {}
  ): Promise<CognitiveRetrievalResult> {
    this.ensureInitialized();
    // The call's own time: the recall scores, checks trust policies and records its accesses at it.
    const at = eventTimeOf(options.at, 'CognitiveMemoryManager.retrieve');

    const startTime = Date.now();
    // The recall capture's report (dense ranks, rerank scores and record, the dense leg's time) is built only when the
    // manager records a capture; under `recall.capture: 'off'` none of it is computed.
    const capturing = this.recallCaptureMode() !== 'off';
    // The dense leg's time for the recall capture: the query's embedding (and HyDE), the vector search and the scoring.
    const denseStartedAt = capturing ? performance.now() : 0;
    const resolvedPolicy = options.policy ? resolveMemoryRetrievalPolicy(options.policy) : null;
    // The call's cut, else its policy's, else the manager's `recall.maxTraces`; unset, the store's 20 and the hybrid `topK`.
    const effectiveTopK = options.topK ?? resolvedPolicy?.topK ?? this.config.recall?.maxTraces ?? undefined;
    const effectiveHyde = options.hyde ?? (resolvedPolicy?.hyde === 'always');

    const hasExplicitEmptyScopes =
      Array.isArray(options.scopes) && options.scopes.length === 0;
    if (
      hasExplicitEmptyScopes &&
      !options.supplied?.length &&
      !capturing
    ) {
      return {
        retrieved: [],
        partiallyRetrieved: [],
        diagnostics: {
          candidatesScanned: 0,
          vectorSearchTimeMs: 0,
          scoringTimeMs: 0,
          totalTimeMs: 0,
          policyProfile: resolvedPolicy?.profile,
          escalations: resolvedPolicy ? [] : undefined,
          retrievedTypedTraces: this.typedNetworkRetriever ? [] : undefined,
        },
      };
    }

    // When HyDE is enabled and a retriever is available, generate a
    // hypothetical memory trace and use it as the search query. The
    // hypothesis is a plausible memory that the agent *would* have stored,
    // producing an embedding that's semantically closer to actual stored
    // traces than the raw recall query.
    let effectiveQuery = query;
    if (!hasExplicitEmptyScopes && effectiveHyde && this.hydeRetriever) {
      try {
        const hypoResult = await this.hydeRetriever.generateHypothesis(
          `Recall a memory about: ${query}`,
        );
        if (hypoResult.hypothesis) {
          effectiveQuery = hypoResult.hypothesis;
        }
      } catch {
        // HyDE generation is non-critical — fall through to raw query.
      }
    }

    // The recall pipeline: the dense leg (the store's vector query, the trust-policy filter and the graph's
    // activation), and under `retrieval: 'hybrid'` the exact-words and recency legs fused with it into one deduped
    // pool, with each leg's report for the recall capture.
    const hydeMs = capturing ? performance.now() - denseStartedAt : 0;
    const includeSuperseded = options.includeSuperseded ?? isHistoricalPriorQuery(query);
    const run = await this.recall.run({
      denseQuery: effectiveQuery,
      query,
      mood,
      options: { ...options, topK: effectiveTopK, includeSuperseded },
    });
    const { scored, partial, storeTimings } = run;
    const denseMs = capturing ? hydeMs + (run.legs.find((leg) => leg.leg === 'dense')?.ms ?? 0) : 0;

    // The rerank ran inside the recall (`recall.rerank`): the pipeline blended the scores and ordered the candidates.
    // What the turn's recall capture says of it is carried only when the manager records a capture.
    const rerankerRecord = capturing && run.reranker.reason !== 'none_configured' ? run.reranker : undefined;
    const rerankScores = capturing ? run.rerankScores : undefined;
    // Each trace's rank in the dense leg, before a rerank reorders them: the capture reports it beside the final order.
    // Under `hybrid` the pool holds them, beside the other legs' ranks.
    const denseRanks: Record<string, number> | undefined = !capturing
      ? undefined
      : run.ranked
        ? Object.fromEntries(run.ranked.flatMap((candidate) => (candidate.ranks.dense !== undefined ? [[candidate.id, candidate.ranks.dense]] : [])))
        : Object.fromEntries((run.denseOrder ?? scored.map((trace) => trace.id)).map((id, i) => [id, i + 1]));
    const recallReport: RetrievalRecallReport | undefined = denseRanks
      ? {
          denseRanks,
          denseMs,
          legs: run.legs,
          ...(rerankScores ? { rerankScores } : {}),
          ...(run.rerankMs > 0 ? { rerankMs: run.rerankMs } : {}),
          retrieval: run.retrieval,
          ...(run.ranked ? { ranked: run.ranked } : {}),
          ...(run.lexicalBackend ? { lexicalBackend: run.lexicalBackend } : {}),
          ...(run.timings ? { timings: run.timings } : {}),
          ...(run.retrieval === 'hybrid' ? { reserve: { fired: run.reserve.fired, ids: [...run.reserve.ids] } } : {}),
          ...(run.suppliedRejected ? { suppliedRejected: { ...run.suppliedRejected } } : {}),
        }
      : undefined;
    const relevanceBase = run.relevanceScored ?? scored;
    const seedRelevanceBase = run.seedRelevanceScored ?? relevanceBase;
    const selection = {
      reserveFired: run.reserve.fired,
      reservedIds: run.reserve.ids,
      suppliedIds: run.suppliedIds,
      relevanceTraces: relevanceBase,
      seedRelevanceTraces: seedRelevanceBase,
      ...(run.graphRagContext && run.graphRagContext.length > 0 ? { graphRagContext: run.graphRagContext } : {}),
      ...(run.graphRagContextItems && run.graphRagContextItems.length > 0 ? { graphRagContextItems: run.graphRagContextItems } : {}),
      ...(run.graphRagEligibility ? { graphRagEligibility: run.graphRagEligibility } : {}),
    };
    // A supplied candidate is the caller's data: never recorded as accessed, focused or used to seed the graph.
    const suppliedIds = new Set(run.suppliedIds);

    // The confidence policy, spaced-repetition access recording, typed-memory scope selection, and working-memory
    // focus read the unexpanded seed relevance ranking preserved before neighbor insertion and chronological output
    // sorting so weak inserted neighbors and chronological reordering never displace top relevance winners.
    const recalledByRelevance =
      suppliedIds.size > 0
        ? relevanceBase.filter((t) => !suppliedIds.has(t.id))
        : relevanceBase;
    const seedRecalledByRelevance =
      suppliedIds.size > 0
        ? seedRelevanceBase.filter((t) => !suppliedIds.has(t.id))
        : seedRelevanceBase;
    const confidence = evaluateRetrievalConfidence(seedRecalledByRelevance, {
      adaptive: resolvedPolicy?.adaptive ?? false,
      minScore: resolvedPolicy?.minScore ?? 0,
    });

    if (resolvedPolicy && confidence.suppressResults) {
      await workingMemory.decayActivations();
      const totalTime = Date.now() - startTime;
      // A suppressed recall returns the caller's supplied candidates alone.
      const keptSupplied = scored.filter((t) => suppliedIds.has(t.id));
      const suppressed: CognitiveRetrievalResult = {
        retrieved: keptSupplied,
        partiallyRetrieved: partial,
        diagnostics: {
          candidatesScanned: scored.length + partial.length,
          vectorSearchTimeMs: storeTimings.vectorSearchMs,
          scoringTimeMs: storeTimings.scoringMs,
          totalTimeMs: totalTime,
          policyProfile: resolvedPolicy.profile,
          suppressed: 'weak_hits',
          confidence,
          escalations: [],
          ...(rerankerRecord ? { reranker: rerankerRecord } : {}),
          ...(recallReport ? { recall: recallReport } : {}),
        },
      };
      this.recallSelections.set(suppressed, { reserveFired: selection.reserveFired, reservedIds: [], suppliedIds: keptSupplied.map((t) => t.id) });
      return suppressed;
    }

    // --- Stage E: typed-network retrieval (optional, 'full' variant only) ---
    // Delegates to the manager-owned TypedNetworkRetriever for both seed-
    // finding (proper-noun + quoted-string extraction, case-insensitive
    // entity intersection) and spreading activation. Single source of
    // truth: the standalone TypedNetworkRetriever defines the algorithm
    // and the manager calls into it. This eliminates the prior divergence
    // where the manager and the bench's standalone retriever used different
    // entity-matching code paths.
    //
    // Result is surfaced as ScoredMemoryTrace[] (drop-in compatible with
    // the canonical retrieval pipeline; bank-prefixed content + namespaced
    // IDs `typed-network:<factId>`) on `diagnostics.retrievedTypedTraces`.
    //
    // NOTE: Phase 4.3 MVP exposes the typed traces in diagnostics but
    // does not merge them into the primary `retrieved` ranking. Phase 4.4
    // fusion lands when the consumer is ready to consume merged output.
    let retrievedTypedTraces: ScoredMemoryTrace[] | undefined;
    if (!hasExplicitEmptyScopes && this.typedNetworkRetriever) {
      try {
        // Use the scope from the top relevance-ranked trace (never an oldest chronological trace) as the typed-fact scope.
        // Falls back to ('user', agentId) when no traces scored.
        const scopeRef =
          seedRecalledByRelevance[0] ?? recalledByRelevance[0] ?? scored[0] ?? null;
        const typedScope = scopeRef
          ? { scope: scopeRef.scope, scopeId: scopeRef.scopeId }
          : { scope: 'user' as const, scopeId: this.config.agentId };
        retrievedTypedTraces = await this.typedNetworkRetriever.retrieve(query, {
          topK: 10,
          scope: typedScope,
        });
      } catch (err) {
        console.warn('[CognitiveMemoryManager] typed-network retrieval failed:', err);
        retrievedTypedTraces = [];
      }
    }

    // Record access for retrieved memories (spaced repetition). A recall that skips reconsolidation still counts
    // the access, and leaves the emotional context of what it read. An access at the call's own time leaves a later
    // access where it is (a replay never moves a trace's clock back).
    const accessOptions =
      options.skipReconsolidation === true || at !== undefined
        ? { ...(options.skipReconsolidation === true ? { reconsolidate: false } : {}), ...(at !== undefined ? { at } : {}) }
        : undefined;
    for (const trace of seedRecalledByRelevance.slice(0, 5)) {
      await this.store.recordAccess(trace.id, accessOptions);
      await workingMemory.focus(trace.id, trace.retrievalScore);
    }

    // Decay working memory activations each turn
    await workingMemory.decayActivations();

    const totalTime = Date.now() - startTime;

    const result: CognitiveRetrievalResult = {
      retrieved: scored,
      partiallyRetrieved: partial,
      diagnostics: {
        candidatesScanned: scored.length + partial.length,
        vectorSearchTimeMs: storeTimings.vectorSearchMs,
        scoringTimeMs: storeTimings.scoringMs,
        totalTimeMs: totalTime,
        policyProfile: resolvedPolicy?.profile,
        confidence: resolvedPolicy ? confidence : undefined,
        escalations: resolvedPolicy ? [] : undefined,
        retrievedTypedTraces,
        ...(rerankerRecord ? { reranker: rerankerRecord } : {}),
        ...(recallReport ? { recall: recallReport } : {}),
      },
    };
    this.recallSelections.set(result, selection);
    return result;
  }

  // =========================================================================
  // Assemble for prompt
  // =========================================================================

  async assembleForPrompt(
    query: string,
    tokenBudget: number,
    mood: PADState,
    options: CognitiveRetrievalOptions = {}
  ): Promise<AssembledMemoryContext> {
    return this.assembleWith(
      (q, m, o) => this.retrieve(q, m, o),
      query,
      tokenBudget,
      mood,
      options,
    );
  }

  /**
   * {@link assembleForPrompt}, with `retrieve` as the recall, which focuses the
   * traces it returns in its working memory. The block shows no Active Context
   * section: working memory holds trace ids and activations without the traces'
   * words, and a line naming a memory the model cannot read tells it nothing it
   * can use (through 0.21.8 every block listed six or seven such ids). The
   * traces in focus reach the block through recall, with their text.
   */
  private async assembleWith(
    retrieve: ICognitiveMemoryManager['retrieve'],
    query: string,
    tokenBudget: number,
    mood: PADState,
    options: CognitiveRetrievalOptions = {}
  ): Promise<AssembledMemoryContext> {
    this.ensureInitialized();
    // The call's own time: the recall reads it, and the block's lines are dated from it.
    const at = eventTimeOf(options.at, 'CognitiveMemoryManager.assembleForPrompt');
    const frozenNow = at ?? Date.now();
    // Under `recall.capture: 'off'` the assembly takes no timings and builds no capture.
    const captureMode = this.recallCaptureMode();
    const capturing = captureMode !== 'off';
    const startedAt = capturing ? performance.now() : 0;

    const hasExplicitEmptyScopes =
      Array.isArray(options.scopes) && options.scopes.length === 0;
    if (
      hasExplicitEmptyScopes &&
      !this.config.persistentMemory &&
      !options.supplied?.length &&
      !capturing
    ) {
      const emptyInput: MemoryAssemblerInput = {
        totalTokenBudget: tokenBudget,
        allocation: this.config.tokenBudget,
        traits: this.config.traits,
        retrievedTraces: [],
        graphContext: [],
        observationNotes: [],
        prospectiveAlerts: [],
        now: frozenNow,
        isolateStaticPrefix: options.isolateStaticPrefix,
        staticPrefixMaxTokens: options.staticPrefixMaxTokens,
        ...(options.person ? { person: { ...options.person } } : {}),
        speakerLabelStyle: this.config.recall?.speakerLabelStyle,
        includeSuperseded: options.includeSuperseded ?? false,
      };
      const emptyContext = assembleMemoryContext(emptyInput);
      this.rendered.set(emptyContext, {
        input: emptyInput,
        reminders: [],
        baseGraphContext: [],
        ...(emptyContext.shownTexts ? { shownTexts: emptyContext.shownTexts } : {}),
        suppliedIds: new Set(),
        associationScopes: [],
        associationContents: new Map(),
        requested: tokenBudget,
      });
      return emptyContext;
    }

    // The three pre-assembly stages that hit a backend — retrieval (vector
    // search + rerank), the persistent-memory read, and the prospective
    // trigger check (query embed + cue match) — are mutually independent,
    // so they run concurrently instead of stacking their latencies on every
    // turn. Only the graph-association walk below is a real data dependency
    // (it seeds from the retrieved trace ids), so it alone waits on
    // retrieval. The auxiliary stages never reject: each degrades to its
    // empty value so a rejected retrieval is the only fatal path (unchanged)
    // and no auxiliary promise is left to reject unhandled behind it.
    const includeSuperseded = options.includeSuperseded ?? isHistoricalPriorQuery(query);
    const effectiveOptions: CognitiveRetrievalOptions = {
      ...options,
      includeSuperseded,
    };
    const retrievePromise = retrieve(query, mood, effectiveOptions);

    const persistentPromise: Promise<string | undefined> = this.config.persistentMemory
      ? Promise.resolve()
          .then(() => this.config.persistentMemory!.read())
          .then((text) => {
            const trimmed = typeof text === 'string' ? text.trim() : '';
            return trimmed.length > 0 ? trimmed : undefined;
          })
          .catch(() => undefined /* non-critical */)
      : Promise.resolve(undefined);

    // --- Batch 2: Check prospective memory ---
    // Best-effort like the other auxiliary stages: a throwing prospective
    // backend degrades to "no alerts" instead of failing the whole turn's
    // assembly (pre-2026-07 the check ran unguarded and was fatal).
    const prospectivePromise: Promise<ProspectiveMemoryItem[]> =
      this.prospective && !hasExplicitEmptyScopes
        ? (async () => {
          try {
            let queryEmbedding: number[] | undefined;
            try {
              const resp = await this.config.embeddingManager.generateEmbeddings({ texts: query });
              queryEmbedding = resp.embeddings[0];
            } catch {
              /* non-critical — check falls back to text-only cue matching */
            }
            return await this.prospective!.check({
              queryText: query,
              queryEmbedding,
              scopes: options.scopes,
              maxTierRank: options.maxTierRank,
            }, true);
          } catch {
            return [];
          }
        })()
      : Promise.resolve([]);

    const [result, persistentMemoryText, due] = await Promise.all([
      retrievePromise,
      persistentPromise,
      prospectivePromise,
    ]);
    const recalledAt = capturing ? performance.now() : 0;

    // A hybrid recall's pool is shown as one Relevant Memories section. Its report says which recall ran; under
    // `recall.capture: 'off'` there is none, and the setting says.
    const recallReport = result.diagnostics.recall;
    const hybrid = (recallReport?.retrieval ?? this.config.recall?.retrieval) === 'hybrid';
    // Under hybrid an association whose memory the pool already holds, in other words or the same ones, is left out,
    // so a memory the dedupe made one is not shown again through the graph.
    const pooledTokens = hybrid ? result.retrieved.map((trace) => dedupeTokens(trace.content)) : [];
    const nearDuplicateAt = hybrid ? (this.config.recall?.constants?.nearDuplicate ?? RECALL_CONSTANTS.nearDuplicate) : 0;
    const repeatsPooled = (content: string): boolean => {
      if (!hybrid) return false;
      const tokens = dedupeTokens(content);
      return pooledTokens.some((pooled) => nearDuplicate(pooled, tokens, nearDuplicateAt));
    };

    // The reserve and the supplied candidates of this recall; none for a result another retrieve returned.
    const selection = this.recallSelections.get(result);
    const suppliedIds = new Set(selection?.suppliedIds ?? []);
    // Pack prompt token budgets in relevance order first (keeping each seed adjacent to its expanded neighbor and
    // reserved exact-words candidates at the tail), then sort only the surviving lines chronologically at render time.
    const relevancePackTraces =
      selection?.relevanceTraces ??
      (effectiveOptions.orderOutput === 'chronological'
        ? [...result.retrieved].sort((a, b) => b.retrievalScore - a.retrievalScore)
        : result.retrieved);
    const seedRelevanceTraces =
      selection?.seedRelevanceTraces ??
      relevancePackTraces.filter((trace) => !trace.expandedFrom);
    const reservedIds = hybrid
      ? (selection?.reservedIds ?? []).filter((id) =>
          relevancePackTraces.some((trace) => trace.id === id),
        )
      : [];
    const textTraces = captureMode === 'metadata+text'
      ? new Map<string, MemoryTrace>(result.retrieved.map((trace) => [trace.id, trace]))
      : undefined;

    // --- Batch 2: Graph associations (Layer 1) + Layer 2 GraphRAG summaries ---
    const graphContext: Array<string | MemoryGraphAssociation> = [];
    const associationContents = new Map<string, string>();
    // A supplied candidate seeds no walk: it is the caller's data, not a memory the graph holds.
    // Select graph seeds from unexpanded true relevance winners rather than weak neighbors or oldest chronological items.
    const graphSeedCandidates =
      seedRelevanceTraces.length > 0 ? seedRelevanceTraces : relevancePackTraces;
    const seeds = graphSeedCandidates.filter((trace) => !suppliedIds.has(trace.id));
    if (this.graph && seeds.length > 0) {
      const seedIds = seeds.slice(0, 3).map((t) => t.id);
      try {
        const activated = await this.graph.spreadingActivation(seedIds, { maxResults: 5 });
        // An association may lead to a trace of another scope (traces of several
        // scopes recalled together are linked); only the scopes this assembly
        // reads may reach its context.
        const recallableIds = await this.store.filterRecallableTraceIds(
          activated.map((node) => node.memoryId),
          effectiveOptions.scopes,
          { includeSuperseded },
        );
        for (const node of activated) {
          const trace = this.store.getTrace(node.memoryId);
          if (
            trace?.isActive &&
            (includeSuperseded || !trace.supersededBy) &&
            recallableIds.has(node.memoryId) &&
            !this.store.isDeleted(node.memoryId) &&
            !repeatsPooled(trace.content)
          ) {
            // Whole: the assembler shows an association whole or leaves it out when it does not fit its section, and
            // leaves it out when the block already holds its trace (a retrieved trace past the three seeds may be
            // associated). The agent's own earlier reply reads as its words there too.
            const shownTrace = asShownInMemoryBlock(trace);
            const shownContent = projectCurrentTraceContent(shownTrace, { includeSuperseded });
            graphContext.push({
              traceId: node.memoryId,
              text: `[associated, activation=${node.activation.toFixed(2)}] ${shownContent}`,
            });
            associationContents.set(node.memoryId, trace.content);
            textTraces?.set(trace.id, trace);
          }
        }
      } catch {
        /* non-critical */
      }
    }

    const baseGraphContext: Array<string | MemoryGraphAssociation> = [...graphContext];
    const recallEligibility: GraphRagContextEligibilityQuery | undefined = selection
      ? (selection.graphRagEligibility ?? {
          scopes: effectiveOptions.scopes ?? [],
          types: effectiveOptions.types,
          minConfidence: effectiveOptions.minConfidence,
          after: effectiveOptions.timeRange?.after,
          before: effectiveOptions.timeRange?.before,
          now: frozenNow,
          includeSuperseded,
          usableFor:
            effectiveOptions.usableFor === undefined
              ? undefined
              : Array.isArray(effectiveOptions.usableFor)
                ? effectiveOptions.usableFor
                : [effectiveOptions.usableFor],
        })
      : undefined;
    let verifiedGraphRagItems: GraphRagContextItem[] | undefined;
    let graphRagEligibility: GraphRagContextEligibilityQuery | undefined;
    if (selection?.graphRagContextItems && selection.graphRagContextItems.length > 0) {
      // Authoritatively recheck source liveness, scope, content version, and eligibility after assembly waits
      // (`spreadingActivation`, `filterRecallableTraceIds`, etc.) so moved/deleted/edited traces never render.
      graphRagEligibility = recallEligibility!;
      verifiedGraphRagItems = await verifyGraphRagContextItems(
        this.store,
        this.graphRag,
        selection.graphRagContextItems,
        graphRagEligibility,
      );
      for (const item of verifiedGraphRagItems) {
        graphContext.push(item.text);
      }
    } else if (selection?.graphRagContext && selection.graphRagContext.length > 0) {
      graphContext.push(...selection.graphRagContext);
    }

    const input: MemoryAssemblerInput = {
      totalTokenBudget: tokenBudget,
      allocation: this.config.tokenBudget,
      traits: this.config.traits,
      persistentMemoryText,
      retrievedTraces: relevancePackTraces,
      ...(hybrid ? { recallTraces: relevancePackTraces } : {}),
      ...(reservedIds.length > 0 ? { reservedIds } : {}),
      ...(effectiveOptions.orderOutput ? { orderOutput: effectiveOptions.orderOutput } : {}),
      graphContext,
      observationNotes: [], // Filled externally by the GMI turn loop
      captureRecallEntries: textTraces !== undefined,
      // Kept with the input, so a rendering again for a smaller budget dates its lines as this one does.
      now: frozenNow,
      isolateStaticPrefix: options.isolateStaticPrefix,
      staticPrefixMaxTokens: options.staticPrefixMaxTokens,
      // Kept too, so a rendering again names a line's speaker as this one does.
      ...(options.person ? { person: { ...options.person } } : {}),
      speakerLabelStyle: this.config.recall?.speakerLabelStyle,
      includeSuperseded,
    };

    // The assembler can skip a long line and include a shorter one. Keep its exact selection by index.
    let shown: ProspectiveMemoryItem[] = [];
    let context = assembleMemoryContext({
      ...input,
      prospectiveAlerts: due.map(reminderLine),
      onRemindersShown: (indexes) => { shown = indexes.map((index) => due[index]!); },
    });
    const reminders = shown.length && this.prospective ? await this.prospective.claim(shown).catch(() => []) : [];
    if (reminders.length !== shown.length) {
      context = assembleMemoryContext({ ...input, prospectiveAlerts: reminders.map(reminderLine) });
    }
    if (textTraces) {
      context.shownTexts = Array.from(textTraces.values(), (trace) => {
        const speaker = trace.filing?.speaker ?? trace.tags.find((tag): tag is 'user' | 'assistant' => tag === 'user' || tag === 'assistant');
        return { id: trace.id, text: asShownInMemoryBlock(trace).content, ...(speaker ? { speaker } : {}), createdAt: trace.createdAt };
      });
    }
    // How many reserved lines the block shows, read from its lines, so the count is the same with the capture off.
    const reserveAdded = (lines: readonly AssembledLineOutcome[] | undefined): number => {
      const ids = new Set(reservedIds);
      return (lines ?? []).filter((line) => ids.has(line.id) && line.outcome === 'included').length;
    };
    if (hybrid && selection?.reserveFired) recallLog.debug('memory.recall.reserve_fired', { added: reserveAdded(context.lineOutcomes) });
    if (capturing) {
      const assembledAt = performance.now();
      const recall = recallReport;
      // Under hybrid the whole pool, in fused order, the candidates the cut at topK and the dedupe left out included.
      // A recall the retrieval policy suppressed returned no memory, so it records no recalled candidate, as under
      // dense: only the supplied candidates it returned.
      const returned = new Set(result.retrieved.map((trace) => trace.id));
      const ranked: RankedRecallCandidate[] =
        hybrid && recall?.ranked
          ? (result.diagnostics.suppressed ? recall.ranked.filter((candidate) => returned.has(candidate.id)) : recall.ranked).map((candidate) => {
              const rerankScore = recall.rerankScores?.[candidate.id];
              return { ...candidate, ...(typeof rerankScore === 'number' ? { rerankScore } : {}) };
            })
          : result.retrieved.map((trace, i) => {
              const dense = recall?.denseRanks[trace.id];
              const rerankScore = recall?.rerankScores?.[trace.id];
              return {
                id: trace.id,
                ranks: { dense: typeof dense === 'number' ? dense : i + 1 },
                fusedScore: trace.retrievalScore,
                ...(typeof rerankScore === 'number' ? { rerankScore } : {}),
              };
            });
      context.capture = {
        version: MEMORY_RECALL_CAPTURE_VERSION,
        retrieval: hybrid ? 'hybrid' : 'dense',
        budget: { requested: tokenBudget, effective: tokenBudget },
        tokensUsed: context.tokensUsed,
        allocation: context.allocation,
        // The recall's own report of its legs; the dense leg's time takes in a HyDE hypothesis, as its embedding does.
        legs: recall?.legs
          ? recall.legs.map((leg) => (leg.leg === 'dense' ? { ...leg, ms: Math.round(recall.denseMs) } : { ...leg }))
          : [{ leg: 'dense', ran: true, candidates: result.retrieved.length, ineligible: 0, ms: Math.round(recall?.denseMs ?? result.diagnostics.totalTimeMs) }],
        lexicalBackend: hybrid ? (recall?.lexicalBackend ?? 'none') : 'none',
        ...(this.config.recall?.embedder ? { embedder: { ...this.config.recall.embedder } } : {}),
        reranker: result.diagnostics.reranker ?? { provider: 'none', reason: 'none_configured' },
        memoryQuestionReserve: { fired: hybrid && (recall?.reserve?.fired ?? false), added: hybrid ? reserveAdded(context.lineOutcomes) : 0 },
        ...(recall?.suppliedRejected ? { suppliedRejected: { ...recall.suppliedRejected } } : {}),
        candidates: candidatesFrom(ranked, context.lineOutcomes ?? []),
        timings: {
          legsMs: Math.round(recalledAt - startedAt),
          fuseMs: recall?.timings?.fuseMs ?? 0,
          dedupeMs: recall?.timings?.dedupeMs ?? 0,
          rerankMs: recall?.rerankMs ?? result.diagnostics.reranker?.ms ?? 0,
          assembleMs: Math.round(assembledAt - recalledAt),
          totalMs: Math.round(assembledAt - startedAt),
        },
      };
    }
    this.rendered.set(context, {
      input,
      reminders,
      baseGraphContext,
      ...(context.shownTexts ? { shownTexts: context.shownTexts } : {}),
      suppliedIds,
      associationScopes: options.scopes ? options.scopes.map((s) => ({ scope: s.scope, scopeId: s.scopeId })) : [],
      associationContents,
      ...(recallEligibility ? { recallEligibility } : {}),
      ...(verifiedGraphRagItems && verifiedGraphRagItems.length > 0
        ? { graphRagContextItems: verifiedGraphRagItems, graphRagEligibility }
        : {}),
      requested: tokenBudget,
      ...(context.capture ? { capture: context.capture } : {}),
    });
    return context;
  }

  /** @inheritdoc */
  async reassembleForBudget(context: AssembledMemoryContext, tokenBudget: number): Promise<AssembledMemoryContext> {
    const kept = this.rendered.get(context);
    if (!kept) throw new Error('reassembleForBudget: this memory manager did not return that context.');
    const startedAt = performance.now();

    // Gather all stored (non-supplied) candidate IDs, Layer 1 association IDs, and GraphRAG summary
    // source IDs into ONE single bounded authoritative load so candidates and summaries are evaluated
    // against one consistent snapshot immediately before assembly.
    const prevRetrieved = kept.input.retrievedTraces ?? [];
    const prevRecall = kept.input.recallTraces;
    const hasGraphRagItems = Boolean(
      kept.graphRagContextItems && kept.graphRagContextItems.length > 0 && kept.graphRagEligibility,
    );
    const idsToLoad = new Set<string>();
    for (const trace of prevRetrieved) {
      if (!kept.suppliedIds.has(trace.id)) idsToLoad.add(trace.id);
    }
    for (const trace of prevRecall ?? []) {
      if (!kept.suppliedIds.has(trace.id)) idsToLoad.add(trace.id);
    }
    for (const item of kept.baseGraphContext) {
      if (typeof item !== 'string' && !kept.suppliedIds.has(item.traceId)) {
        idsToLoad.add(item.traceId);
      }
    }
    if (hasGraphRagItems) {
      for (const item of kept.graphRagContextItems!) {
        for (const id of item.sourceTraceIds) idsToLoad.add(id);
      }
    }

    let loadedById: Map<string, MemoryTrace> | null = null;
    let loadFailed = false;
    if (
      (kept.recallEligibility || hasGraphRagItems) &&
      idsToLoad.size > 0 &&
      typeof this.store.loadTracesForRecall === 'function'
    ) {
      const loaded = await loadTracesWithinDeadline(
        this.store,
        [...idsToLoad],
        this.graphRag?.queryTimeoutMs,
        'reassemble verification',
      );
      if (!loaded || (loaded.unread > 0 && loaded.traces.size === 0)) {
        loadFailed = true;
      } else {
        loadedById = loaded.traces;
      }
    }

    const eligibility = kept.recallEligibility;
    const isStoredCandidateLive = (trace: ScoredMemoryTrace): boolean => {
      if (kept.suppliedIds.has(trace.id)) return true;
      if (typeof this.store.isDeleted === 'function' && this.store.isDeleted(trace.id)) return false;
      if (this.graphRag?.isDeleting(trace.id)) return false;
      if (loadFailed) return false;
      const current = loadedById
        ? loadedById.get(trace.id)
        : typeof this.store.getTrace === 'function'
          ? this.store.getTrace(trace.id)
          : undefined;
      if (loadedById && !current) return false;
      if (!current) return true;
      if (!current.isActive) return false;
      if (current.content !== trace.content) return false;
      if (current.scope !== trace.scope || current.scopeId !== trace.scopeId) return false;
      if (eligibility) {
        const effectiveEligibility =
          eligibility.scopes.length > 0
            ? eligibility
            : { ...eligibility, scopes: [{ scope: trace.scope, scopeId: trace.scopeId }] };
        if (!isEligibleForRecall(current, effectiveEligibility)) return false;
      }
      return true;
    };

    const nextRetrievedTraces = prevRetrieved.filter(isStoredCandidateLive);
    const nextRecallTraces = prevRecall ? prevRecall.filter(isStoredCandidateLive) : undefined;
    const survivingTraceIds = new Set<string>([
      ...nextRetrievedTraces.map((trace) => trace.id),
      ...(nextRecallTraces ?? []).map((trace) => trace.id),
    ]);
    const nextReservedIds = kept.input.reservedIds
      ? kept.input.reservedIds.filter((id) => survivingTraceIds.has(id))
      : undefined;

    // Layer 1 associations use the exact same scope + liveness rule as first assembly (`filterRecallableTraceIds`),
    // never filtering associations by `types`, and allowing any active scope when `scopes` was omitted.
    const nextBaseGraphContext = kept.baseGraphContext.filter((item) => {
      if (typeof item === 'string') return true;
      if (kept.suppliedIds.has(item.traceId)) return true;
      if (typeof this.store.isDeleted === 'function' && this.store.isDeleted(item.traceId)) return false;
      if (this.graphRag?.isDeleting(item.traceId)) return false;
      if (loadFailed) return false;
      const current = loadedById
        ? loadedById.get(item.traceId)
        : typeof this.store.getTrace === 'function'
          ? this.store.getTrace(item.traceId)
          : undefined;
      if (loadedById && !current) return false;
      if (!current) return true;
      if (!current.isActive) return false;
      if (!kept.input.includeSuperseded && Boolean(current.supersededBy)) return false;
      const expectedContent = kept.associationContents.get(item.traceId);
      if (expectedContent !== undefined && current.content !== expectedContent) return false;
      if (
        kept.associationScopes.length > 0 &&
        !kept.associationScopes.some((s) => s.scope === current.scope && s.scopeId === current.scopeId)
      ) {
        return false;
      }
      return true;
    });

    // Evaluate GraphRAG summaries against the exact same snapshot + current tombstones (independent of
    // whether any source trace fits as a regular memory line in this budget).
    const nextGraphRagItems = hasGraphRagItems
      ? loadFailed
        ? []
        : filterVerifiedGraphRagContextItems(
            this.store,
            this.graphRag,
            kept.graphRagContextItems,
            kept.graphRagEligibility!,
            loadedById,
          )
      : undefined;

    const prevGraphContext = kept.input.graphContext ?? [];
    const graphContext: Array<string | MemoryGraphAssociation> = hasGraphRagItems
      ? [...nextBaseGraphContext, ...(nextGraphRagItems ?? []).map((item) => item.text)]
      : prevGraphContext.length > kept.baseGraphContext.length
        ? [...nextBaseGraphContext, ...prevGraphContext.slice(kept.baseGraphContext.length)]
        : nextBaseGraphContext;

    const { recallTraces: _prevRecall, reservedIds: _prevReserved, ...baseInput } = kept.input;
    const reminders = await this.prospective?.retained(kept.reminders).catch(() => []);
    const nextInput: MemoryAssemblerInput = {
      ...baseInput,
      prospectiveAlerts: reminders?.map(reminderLine),
      retrievedTraces: nextRetrievedTraces,
      ...(nextRecallTraces !== undefined ? { recallTraces: nextRecallTraces } : {}),
      ...(nextReservedIds && nextReservedIds.length > 0 ? { reservedIds: nextReservedIds } : {}),
      graphContext,
      totalTokenBudget: tokenBudget,
    };
    const next = assembleMemoryContext(nextInput);
    const sourceShownTexts = kept.shownTexts ?? context.shownTexts;
    if (sourceShownTexts) {
      const allowedShownIds = new Set<string>(survivingTraceIds);
      for (const item of nextBaseGraphContext) {
        if (typeof item !== 'string') allowedShownIds.add(item.traceId);
      }
      next.shownTexts = sourceShownTexts.filter((entry) => allowedShownIds.has(entry.id));
    }
    if (kept.capture) {
      // The same candidates in the same order, with this rendering's outcomes: one no section had a line for is left
      // out for the budget.
      const candidates = candidatesFrom(
        kept.capture.candidates.map(({ id, ranks, fusedScore, rerankScore, duplicateOf, reserve }) => ({
          id,
          ranks,
          fusedScore,
          ...(rerankScore !== undefined ? { rerankScore } : {}),
          ...(duplicateOf !== undefined ? { duplicateOf } : {}),
          ...(reserve ? { reserve } : {}),
        })),
        next.lineOutcomes ?? [],
      );
      next.capture = {
        ...kept.capture,
        budget: { requested: kept.requested, effective: tokenBudget, reassembled: true },
        tokensUsed: next.tokensUsed,
        allocation: next.allocation,
        // Whether the turn was a memory question stays; how many reserved lines this rendering shows is its own.
        memoryQuestionReserve: {
          fired: kept.capture.memoryQuestionReserve.fired,
          added: candidates.filter((candidate) => candidate.reserve && candidate.outcome === 'included').length,
        },
        candidates,
        timings: { ...kept.capture.timings, assembleMs: Math.round(performance.now() - startedAt) },
      };
    }
    // Preserve the original candidates, Layer 1 associations, GraphRAG provenance, and `shownTexts` across
    // rerenders so a transient verification timeout on one render does not permanently discard live items.
    this.rendered.set(next, {
      ...kept,
      ...(next.capture ? { capture: next.capture } : {}),
    });
    return next;
  }

  // =========================================================================
  // Batch 2: Observer
  // =========================================================================

  /**
   * Feed a conversation message to the observation pipeline.
   *
   * Pipeline flow:
   * 1. Observer extracts typed observation notes from buffered messages
   * 2. Notes are fed to the Reflector for consolidation into long-term traces
   * 3. Reflected traces are encoded via `encode()` (typed as semantic/episodic/etc.)
   * 4. Superseded traces are soft-deleted
   * 5. Commitment and intention notes are auto-registered with ProspectiveMemoryManager
   *
   * @param role - Message role (user, assistant, system, tool)
   * @param content - Message text content
   * @param mood - Optional PAD emotional state at observation time
   * @param options - The message's owner for reminders and the sentiment for reflection.
   * @returns Observation notes if threshold was reached, null otherwise
   */
  async observe(
    role: ExtractionRole,
    content: string,
    mood?: PADState,
    options?: ExtractionObservationOptions & { contentSentiment?: number; quarantinedFromSemanticPromotion?: boolean }
  ): Promise<ObservationNote[] | null> {
    const observer = this.observer;
    if (options?.quarantinedFromSemanticPromotion || !observer) return null;

    const filing = options?.scope && options.scopeId ? { scope: options.scope, scopeId: options.scopeId } : undefined;
    const notes = await observer.observe(role, content, mood, filing);
    const owner = filing && notes && observer.ownerOf(notes);

    // If notes were produced, feed them to the reflector (partitioned per verified note owner)
    if (notes && notes.length > 0 && this.reflector) {
      const reflectionResult = await this.reflector.addNotes(notes, owner ?? undefined);

      // If reflection produced traces, encode them and mark superseded traces via applySupersession
      if (reflectionResult) {
        const pairedReplacements: Array<{
          winner: MemoryTrace;
          supersededIds: readonly string[];
        }> = [];
        for (const traceData of reflectionResult.traces) {
          const encoded = await this.encode(
            traceData.content,
            mood ?? { valence: 0, arousal: 0, dominance: 0 },
            '',
            {
              type: traceData.type,
              scope: traceData.scope,
              scopeId: traceData.scopeId,
              sourceType: traceData.provenance.sourceType,
              tags: traceData.tags,
              entities: traceData.entities,
              contentSentiment: options?.contentSentiment,
            }
          );
          pairedReplacements.push({
            winner: encoded,
            supersededIds: traceData.supersededTraceIds ?? [],
          });
        }

        await this.supersedeReflectedTraces(
          pairedReplacements,
          reflectionResult.supersededTraceIds,
        );
      }
    }

    // Auto-register commitment and intention notes as prospective memory items.
    // Commitment notes above 0.5 importance represent real intentions, not hedging
    // ("maybe I'll..." vs "I will..."). Preference notes expressing future desire
    // also register as low-priority context-based items so they surface naturally
    // when the topic comes up again.
    if (owner && notes && notes.length > 0 && this.prospective) {
      for (const note of notes) {
        const isCommitment = note.type === 'commitment' && note.importance >= 0.5;
        const isFuturePreference = note.type === 'preference' && note.importance >= 0.6
          && /\b(love to|want to|been meaning to|plan to|going to|hope to)\b/i.test(note.content);

        if (isCommitment || isFuturePreference) {
          try {
            await this.prospective.register({
              ...owner,
              heard: true,
              content: note.content,
              triggerType: 'context_based',
              cueText: note.content,
              // Future preferences get a lower importance than explicit commitments
              importance: isFuturePreference ? note.importance * 0.7 : note.importance,
              recurring: false,
            });
          } catch {
            // Prospective registration is non-critical — don't fail the observe() call
          }
        }
      }
    }

    return notes;
  }

  // =========================================================================
  // Batch 2: Prospective Memory
  // =========================================================================

  async checkProspective(context: {
    now?: number;
    events?: string[];
    scopes?: CognitiveRetrievalOptions['scopes'];
    queryText?: string;
    queryEmbedding?: number[];
    /**
     * Policy-tier ceiling forwarded to `prospective.check`, so the direct
     * prospective-check path gates by session tier exactly like the assembly
     * path (`assembleForPrompt`) already does.
     */
    maxTierRank?: number;
  }): Promise<ProspectiveMemoryItem[]> {
    if (!this.prospective) return [];
    return this.prospective.check(context);
  }

  async registerProspective(
    input: Omit<ProspectiveMemoryItem, 'id' | 'triggered' | 'createdAt' | 'cueEmbedding'> & {
      cueText?: string;
    }
  ): Promise<ProspectiveMemoryItem> {
    if (!this.prospective) {
      throw new Error('Prospective memory is not initialized.');
    }
    return this.prospective.register(input);
  }

  async listProspective(): Promise<ProspectiveMemoryItem[]> {
    const prospective = this.prospective;
    if (!prospective) return [];
    return prospective.refresh();
  }

  async removeProspective(id: string): Promise<boolean> {
    const prospective = this.prospective;
    if (!prospective) return false;
    await prospective.refresh();
    const removed = prospective.remove(id);
    await prospective.settled();
    return removed;
  }

  // =========================================================================
  // Archive: Rehydration
  // =========================================================================

  /**
   * Rehydrate a gisted/archived trace to its original verbatim content.
   *
   * Delegates to the configured `IMemoryArchive`. Returns `null` when no
   * archive is configured or when the trace is not found/integrity fails.
   *
   * @param traceId - The trace id to rehydrate.
   * @param requestContext - Optional caller hint for audit.
   * @returns The original verbatim content, or `null`.
   */
  async rehydrate(traceId: string, requestContext?: string): Promise<string | null> {
    if (!this.archive) return null;
    const result = await this.archive.rehydrate(traceId, requestContext);
    return result?.verbatimContent ?? null;
  }

  // =========================================================================
  // Batch 2: Consolidation
  // =========================================================================

  async runConsolidation(): Promise<ConsolidationResult> {
    if (this.lifecycleState === 'shutting-down') {
      throw new Error('CognitiveMemoryManager is shutting down');
    }
    this.ensureInitialized();
    if (!this.consolidation) {
      return {
        prunedCount: 0,
        edgesCreated: 0,
        schemasCreated: 0,
        conflictsResolved: 0,
        reinforcedCount: 0,
        totalProcessed: 0,
        durationMs: 0,
        archivedPruned: 0,
      };
    }
    return this.consolidation.run();
  }

  /**
   * Immediately drains all debounced per-scope async fact-supersession queues and awaits any
   * in-flight background passes. Used by deterministic tests and batch ingestion pipelines.
   */
  async flushSupersession(): Promise<SupersessionCycleResult> {
    if (this.lifecycleState === 'shutting-down' || !this.asyncSupersession) {
      return {
        scopesProcessed: 0,
        tracesInspected: 0,
        supersessionsApplied: 0,
        slotOnlyUpdates: 0,
        llmCalls: 0,
      };
    }
    this.ensureInitialized();
    return this.asyncSupersession.flush();
  }

  /** Returns the FactStore synchronized by async supersession and GDPR deletions. */
  getFactStore(): FactStore | null {
    return this.factStore;
  }

  // =========================================================================
  // Health
  // =========================================================================

  async getMemoryHealth(): Promise<MemoryHealthReport> {
    this.ensureInitialized();

    const now = Date.now();
    const totalTraces = this.store.getTraceCount();
    const activeTraces = this.store.getActiveTraceCount();

    let totalStrength = 0;
    let count = 0;
    const tracesPerType: Record<string, number> = {
      episodic: 0,
      semantic: 0,
      procedural: 0,
      prospective: 0,
    };
    const tracesPerScope: Record<string, number> = {
      thread: 0,
      user: 0,
      persona: 0,
      organization: 0,
      conversation: 0,
    };
    let weakestStrength = 1;

    for (const scope of ['user'] as const) {
      const traces = await this.store.getByScope(scope, this.config.agentId);
      for (const trace of traces) {
        if (!trace.isActive) continue;
        const strength = computeCurrentStrength(trace, now);
        totalStrength += strength;
        count++;
        tracesPerType[trace.type] = (tracesPerType[trace.type] ?? 0) + 1;
        tracesPerScope[trace.scope] = (tracesPerScope[trace.scope] ?? 0) + 1;
        if (strength < weakestStrength) weakestStrength = strength;
      }
    }

    return {
      totalTraces,
      activeTraces,
      avgStrength: count > 0 ? totalStrength / count : 0,
      weakestTraceStrength: count > 0 ? weakestStrength : 0,
      workingMemoryUtilization: this.workingMemory.getUtilization(),
      lastConsolidationAt: this.consolidation?.getLastRunAt(),
      tracesPerType: tracesPerType as Record<MemoryType, number>,
      tracesPerScope: tracesPerScope as Record<MemoryScope, number>,
    };
  }

  // =========================================================================
  // Batch 3: Infinite Context Window
  // =========================================================================

  /**
   * Track a conversation message for context window management.
   * Call for every user/assistant/system/tool message in the conversation.
   */
  trackMessage(role: 'user' | 'assistant' | 'system' | 'tool', content: string): void {
    this.contextWindow?.addMessage(role, content);
  }

  /**
   * Run context window compaction if needed. Call BEFORE assembling the LLM prompt.
   * Returns the (potentially compacted) message list for the conversation.
   * If infinite context is disabled, returns null (caller should use original messages).
   */
  async compactIfNeeded(
    systemPromptTokens: number,
    memoryBudgetTokens: number,
  ): Promise<ContextMessage[] | null> {
    if (!this.contextWindow?.enabled) return null;
    const mood = this.config.moodProvider();
    const emotionalContext = buildEmotionalContext(
      { valence: mood.valence, arousal: mood.arousal, dominance: mood.dominance },
      'neutral',
    );
    return this.contextWindow.beforeTurn(
      systemPromptTokens,
      memoryBudgetTokens,
      emotionalContext,
    );
  }

  /** Get the rolling summary chain text for prompt injection. */
  getSummaryContext(): string {
    return this.contextWindow?.getSummaryContext() ?? '';
  }

  /** Get context window transparency stats. */
  getContextWindowStats(): ContextWindowStats | null {
    return this.contextWindow?.getStats() ?? null;
  }

  /** Get full transparency report (for agent self-inspection or UI). */
  getContextTransparencyReport(): string | null {
    return this.contextWindow?.formatTransparencyReport() ?? null;
  }

  /** Get compaction history for audit/UI. */
  getCompactionHistory(): readonly CompactionEntry[] {
    return this.contextWindow?.getCompactionHistory() ?? [];
  }

  /** Search compaction history for a keyword. */
  searchCompactionHistory(keyword: string): CompactionEntry[] {
    return this.contextWindow?.searchHistory(keyword) ?? [];
  }

  /** Get the context window manager (for advanced usage). */
  getContextWindowManager(): ContextWindowManager | null {
    return this.contextWindow;
  }

  // =========================================================================
  // Lifecycle
  // =========================================================================

  async shutdown(): Promise<void> {
    const request = ++this.lifecycleRequest;
    this.lifecycleState = 'shutting-down';
    await this.enqueueLifecycle(async () => {
      try {
        await this.cleanupResources();
      } finally {
        if (request === this.lifecycleRequest) {
          this.lifecycleState = 'uninitialized';
        }
      }
    });
  }

  // =========================================================================
  // Accessors
  // =========================================================================

  getStore(): MemoryStore {
    return this.store;
  }

  /**
   * Delete every trace of one scope for good (`MemoryStore.deleteScope`), a batch at a time. What this manager keeps
   * of each trace in a batch goes before the batch's traces ({@link forgetTraces}), so a call that fails part way can
   * be made again and finds the same traces. With `turnUserId`, only the scope's traces that name the user
   * as a speaker or contributor.
   *
   * @throws TypeError when `scopeId` is empty, or when `turnUserId` is given and is not a non-empty string.
   */
  /** All live per-scope GraphRAG managers attached to this manager or sibling managers on the same Brain. */
  private affectedGraphRags(): ScopedGraphRagManager[] {
    const managers = new Set<ScopedGraphRagManager>();
    if (this.graphRag) managers.add(this.graphRag);
    const token = typeof this.store?.getBrain === 'function' ? this.store.getBrain()?.coordinationToken : undefined;
    for (const sibling of liveBrainGraphRags(token)) {
      managers.add(sibling);
    }
    return [...managers];
  }

  async deleteScope(scope: MemoryScope, scopeId: string, options: { turnUserId?: string } = {}): Promise<MemoryDeletion> {
    this.ensureInitialized();
    const fencedIds = new Set<string>();
    const fencedTargets = new Map<ScopedGraphRagManager, Set<string>>();
    const fence = (ids: readonly string[]): void => {
      for (const id of ids) fencedIds.add(id);
      for (const target of this.affectedGraphRags()) {
        let held = fencedTargets.get(target);
        if (!held) {
          held = new Set();
          fencedTargets.set(target, held);
        }
        const added: string[] = [];
        for (const id of ids) {
          if (!held.has(id)) {
            held.add(id);
            added.push(id);
          }
        }
        if (added.length > 0) target.beginDeleting(added);
      }
    };
    try {
      const deleted = await this.store.deleteScope(scope, scopeId, {
        ...(options.turnUserId !== undefined ? { turnUserId: options.turnUserId } : {}),
        beforeDelete: async (traceIds) => {
          fence(traceIds);
          await this.forgetTraces(traceIds);
        },
      });
      const targets = this.affectedGraphRags();
      if (options.turnUserId === undefined) {
        this.factStore?.deleteScope(scope, scopeId);
        this.prospective?.forget((item) => item.scope === scope && item.scopeId === scopeId);
        await Promise.all(targets.map((target) => target.deleteScope(scope, scopeId)));
      } else if (targets.length > 0 && fencedIds.size > 0) {
        // Re-purge only the IDs selected for `turnUserId` across every attached GraphRAG manager.
        const selected = [...fencedIds];
        await Promise.all(targets.map((target) => target.forgetTraces(selected)));
      }
      return this.deletionOf(deleted);
    } finally {
      for (const [target, ids] of fencedTargets) {
        if (ids.size > 0) target.endDeleting([...ids]);
      }
    }
  }

  /**
   * Delete the given traces for good, as {@link deleteScope} does for a scope. An id the store finds no trace of (no
   * Brain row, nothing it holds) is skipped, and nothing this manager keeps under that id is touched.
   */
  async deleteTraces(traceIds: readonly string[]): Promise<MemoryDeletion> {
    this.ensureInitialized();
    const uniqueIds = [...new Set(traceIds)];
    const fencedIds = new Set<string>();
    const fencedTargets = new Map<ScopedGraphRagManager, Set<string>>();
    const fence = (ids: readonly string[]): void => {
      for (const id of ids) fencedIds.add(id);
      for (const target of this.affectedGraphRags()) {
        let held = fencedTargets.get(target);
        if (!held) {
          held = new Set();
          fencedTargets.set(target, held);
        }
        const added: string[] = [];
        for (const id of ids) {
          if (!held.has(id)) {
            held.add(id);
            added.push(id);
          }
        }
        if (added.length > 0) target.beginDeleting(added);
      }
    };
    fence(uniqueIds);
    try {
      const deleted = await this.store.deleteTraces(uniqueIds, {
        beforeDelete: async (found) => {
          fence(found);
          await this.forgetTraces(found);
        },
      });
      const targets = this.affectedGraphRags();
      if (targets.length > 0 && fencedIds.size > 0) {
        // Re-purge after MemoryStore tombstoning across this manager and every sibling on the same Brain.
        const ids = [...fencedIds];
        await Promise.all(targets.map((target) => target.forgetTraces(ids)));
      }
      return this.deletionOf(deleted);
    } finally {
      for (const [target, ids] of fencedTargets) {
        if (ids.size > 0) target.endDeleting([...ids]);
      }
    }
  }

  async ensureEncodedScopeIds(): Promise<number> {
    this.ensureInitialized();
    return this.store.ensureEncodedScopeIds();
  }

  /**
   * Remove what this manager keeps of each trace about to be deleted for good, the store having found it: its memory
   * graph node with the node's edges (the node names the trace's scope id, its Hebbian edges the traces it was
   * recalled with), its original in the archive (`IMemoryArchive.drop`, with its access log), and the typed facts this
   * manager extracted from it at encode (`<traceId>-fact-<n>`, with their edges).
   */
  private async forgetTraces(traceIds: readonly string[]): Promise<void> {
    const graph = this.graph;
    if (graph) for (const id of traceIds) await graph.removeNode(id);
    this.factStore?.deleteByTraceIds(traceIds);
    const graphRags = this.affectedGraphRags();
    if (graphRags.length > 0) {
      await Promise.all(graphRags.map((target) => target.forgetTraces(traceIds)));
    }
    const archive = this.archive;
    if (archive) for (const id of traceIds) await archive.drop(id);
    const typedFacts = this.typedNetworkStore;
    if (typedFacts) {
      const traces = new Set(traceIds);
      const factIds: string[] = [];
      for (const fact of typedFacts.iterateFacts()) {
        const cut = fact.id.lastIndexOf('-fact-');
        if (cut > 0 && traces.has(fact.id.slice(0, cut))) factIds.push(fact.id);
      }
      typedFacts.deleteFacts(factIds);
    }
  }

  private deletionOf(deleted: number): MemoryDeletion {
    return { deleted, graph: this.store.reachesGraphCopies() ? 'reached' : 'not_supported' };
  }

  /**
   * Total number of memory traces currently resident in the manager's
   * in-memory trace cache. Ergonomic passthrough to
   * {@link MemoryStore.getTraceCount}; used by agentos-bench for
   * memory-footprint telemetry without reaching into `getStore()`.
   */
  getTraceCount(): number {
    this.ensureInitialized();
    return this.store.getTraceCount();
  }

  getWorkingMemory(): CognitiveWorkingMemory {
    return this.workingMemory;
  }

  getConfig(): CognitiveMemoryConfig {
    return this.config;
  }

  /** The manager's `recall.capture`, `'metadata'` when unset (or before a config is set); read at each retrieval and assembly. */
  private recallCaptureMode(): RecallCaptureMode {
    return this.config?.recall?.capture ?? 'metadata';
  }

  getGraph(): IMemoryGraph | null {
    return this.graph;
  }

  /** Layer 2 per-scope GraphRAG manager, or `null` when `config.graphRag?.enabled` is not true. */
  getGraphRag(): ScopedGraphRagManager | null {
    return this.graphRag;
  }

  getObserver(): MemoryObserver | null {
    return this.observer;
  }

  /** Step-8: accessor mirror of {@link getObserver}, for the reflector. */
  getReflector(): MemoryReflector | null {
    return this.reflector;
  }

  /**
   * Step-8: Force the reflector to run over pending notes regardless of
   * threshold. Encodes reflection traces, soft-deletes superseded IDs.
   * Safe to call when no reflector or no pending notes exist (returns
   * an empty result). Errors do not propagate — reflection is non-critical.
   *
   * `scopeOverride` forces every encoded reflection trace to use the
   * caller-supplied scope + scopeId, overriding whatever the reflector
   * LLM invented. Callers that want all reflection traces to land in a
   * single canonical scope (e.g. bench adapters that retrieve under
   * `user/bench`) should pass this override.
   */
  async flushReflection(
    mood?: PADState,
    scopeOverride?: { scope: MemoryScope; scopeId: string },
  ): Promise<FlushReflectionResult> {
    if (!this.reflector) {
      return { encodedTraceIds: [], supersededTraceIds: [], compressionRatio: 1 };
    }
    const reflection = await this.reflector.reflect();
    if (reflection.traces.length === 0 && reflection.supersededTraceIds.length === 0) {
      return {
        encodedTraceIds: [],
        supersededTraceIds: [],
        compressionRatio: reflection.compressionRatio,
      };
    }
    const pairedReplacements: Array<{
      winner: MemoryTrace;
      supersededIds: readonly string[];
    }> = [];
    const encodedIds: string[] = [];
    const effMood = mood ?? { valence: 0, arousal: 0, dominance: 0 };
    for (const traceData of reflection.traces) {
      const encoded = await this.encode(
        traceData.content,
        effMood,
        '',
        {
          type: traceData.type,
          scope: scopeOverride?.scope ?? traceData.scope,
          scopeId: scopeOverride?.scopeId ?? traceData.scopeId,
          sourceType: traceData.provenance.sourceType,
          tags: traceData.tags,
          entities: traceData.entities,
        },
      );
      pairedReplacements.push({
        winner: encoded,
        supersededIds: traceData.supersededTraceIds ?? [],
      });
      encodedIds.push(encoded.id);
    }
    await this.supersedeReflectedTraces(pairedReplacements, reflection.supersededTraceIds);
    return {
      encodedTraceIds: encodedIds,
      supersededTraceIds: reflection.supersededTraceIds,
      compressionRatio: reflection.compressionRatio,
    };
  }

  /**
   * Stamps `applySupersession(winner.id, loserId, ...)` using each reflected item's explicit
   * `supersededIds` pairing so unrelated replacements in the same scope never link to the wrong
   * loser. Isolates storage faults after replacement encoding, honors store fence rejections,
   * and falls back to `softDelete` only when reflection produced zero replacement traces or the
   * backing store lacks `applySupersession`.
   */
  private async supersedeReflectedTraces(
    pairedReplacements: ReadonlyArray<{
      winner: MemoryTrace;
      supersededIds: readonly string[];
    }>,
    supersededTraceIds: readonly string[],
  ): Promise<void> {
    if (supersededTraceIds.length === 0) return;
    const clip = (value: string): string => {
      let compact = '';
      let inSpace = true;
      for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 32) {
          if (!inSpace && compact.length > 0) {
            compact += ' ';
            inSpace = true;
          }
        } else {
          compact += value[i]!;
          inSpace = false;
        }
      }
      const trimmed = compact.endsWith(' ') ? compact.slice(0, -1) : compact;
      return trimmed.length <= 60 ? trimmed : trimmed.slice(0, 60).trimEnd();
    };

    const winnerByLoserId = new Map<string, MemoryTrace>();
    for (const { winner, supersededIds } of pairedReplacements) {
      for (const loserId of supersededIds) {
        if (loserId) winnerByLoserId.set(loserId, winner);
      }
    }

    const now = Date.now();
    for (const loserId of supersededTraceIds) {
      if (pairedReplacements.length === 0 || typeof this.store.applySupersession !== 'function') {
        try {
          await this.store.softDelete(loserId);
        } catch {
          // Non-critical: replacements are already persisted.
        }
        continue;
      }

      // Use explicit item-level winner pairing; fall back to single replacement ONLY when reflection
      // produced exactly one replacement trace (legacy/custom reflector without per-item `supersededTraceIds`).
      const explicitWinner = winnerByLoserId.get(loserId);
      const winner =
        explicitWinner ??
        (pairedReplacements.length === 1 ? pairedReplacements[0]!.winner : undefined);
      if (!winner) {
        // Multiple replacements with no explicit pairing for `loserId`: never fabricate an unrelated link.
        continue;
      }

      const loser = this.store.getTrace(loserId);
      try {
        await this.store.applySupersession(
          winner.id,
          loserId,
          {
            traceId: loserId,
            currentTraceId: winner.id,
            previousValue: clip(loser?.content ?? loserId),
            currentValue: clip(winner.content),
            previousTimestamp: loser?.createdAt ?? winner.createdAt,
            supersededAt: now,
          },
          { mode: 'whole-trace', allowOlderWinner: true },
        );
      } catch {
        // Non-critical: keep loser intact if transaction rejects so already-encoded replacements never fail observe()/flushReflection().
      }
    }
  }

  getProspective(): ProspectiveMemoryManager | null {
    return this.prospective;
  }

  /**
   * Export the full brain state as a JSON string.
   * Delegates to JsonExporter through the MemoryStore's brain.
   * Throws if no brain is attached.
   */
  async exportToString(options?: import('./io/facade/types.js').ExportOptions): Promise<string> {
    const brain = this.store.getBrain();
    if (!brain) {
      throw new Error('Cannot export: no Brain attached to MemoryStore');
    }
    const { JsonExporter } = await import('./io/JsonExporter.js');
    return new JsonExporter(brain).exportToString(options);
  }

  /**
   * Import a JSON brain payload into the attached brain.
   * Delegates to JsonImporter through the MemoryStore's brain.
   * Throws if no brain is attached.
   */
  async importFromString(
    json: string,
    options?: Pick<import('./io/facade/types.js').ImportOptions, 'dedup'>
  ): Promise<import('./io/facade/types.js').ImportResult> {
    const brain = this.store.getBrain();
    if (!brain) {
      throw new Error('Cannot import: no Brain attached to MemoryStore');
    }
    const { JsonImporter } = await import('./io/JsonImporter.js');
    return new JsonImporter(brain).importFromString(json, options);
  }

  /**
   * Attach a HyDE retriever to enable hypothesis-driven memory recall.
   *
   * When set, the `retrieve()` and `assembleForPrompt()` methods can accept
   * `options.hyde = true` to generate a hypothetical memory trace before
   * searching. This improves recall for vague or abstract queries by
   * producing embeddings that are semantically closer to stored traces.
   *
   * @param retriever - A pre-configured HydeRetriever instance, or `null`
   *   to disable HyDE.
   *
   * @example
   * ```typescript
   * memoryManager.setHydeRetriever(new HydeRetriever({
   *   llmCaller: myLlmCaller,
   *   embeddingManager: myEmbeddingManager,
   *   config: { enabled: true },
   * }));
   * ```
   */
  setHydeRetriever(retriever: HydeRetriever | null): void {
    this.hydeRetriever = retriever;
  }

  /** Get the HyDE retriever if configured, or `null`. */
  getHydeRetriever(): HydeRetriever | null {
    return this.hydeRetriever;
  }

  /**
   * The `rerankerService` the configuration was given, or `null`. The
   * manager never calls it (memory rerank is `recall.rerank`); a caller reads
   * it to build a retriever of its own, such as a `HybridRetriever`, over the
   * same service.
   */
  getRerankerService(): import('../rag/reranking/RerankerService.js').RerankerService | null {
    return this.rerankerService;
  }

  /** @inheritdoc */
  recallReady(): Promise<void> {
    return this.recall.ready();
  }

  /** Resolves once every worker in a configured multi-worker local reranker pool has settled startup. */
  recallAllReady(): Promise<void> {
    return this.recall.allReady();
  }

  /** @inheritdoc */
  async applyRecallConfig(recall: ManagerRecallConfig): Promise<void> {
    this.ensureInitialized();
    // The settings given are checked alone first, so one that is not an object is refused before it is merged.
    assertRecallConfig(recall, 'CognitiveMemoryManager');
    const next: ManagerRecallConfig = { ...this.config.recall, ...recall };
    assertRecallConfig(next, 'CognitiveMemoryManager');
    this.config.recall = next;
    // The provider is rebuilt only when the call names a rerank: another field leaves the loaded model as it is.
    if (recall != null && 'rerank' in recall) this.recall.configureRerank();
    // GMI shutdown waits for the synchronous configuration write above, then
    // disposing the reranker can settle this readiness wait.
    await this.recall.ready();
  }

  // =========================================================================
  // Internal
  // =========================================================================

  private enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycleTail.then(operation, operation);
    this.lifecycleTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async cleanupResources(): Promise<void> {
    const asyncSupersession = this.asyncSupersession;
    const consolidation = this.consolidation;
    const graph = this.graph;
    const graphRag = this.graphRag;
    const store = this.store;
    try {
      try {
        asyncSupersession?.stop();
        consolidation?.stop();
        const parts = await Promise.allSettled([
          asyncSupersession?.waitForIdle(5_000),
          consolidation?.waitForIdle(),
          this.prospective?.settled(),
        ]);
        for (const part of parts) if (part.status === 'rejected') throw part.reason;
      } finally {
        try {
          await graph?.shutdown();
        } finally {
          this.unregisterFactStoreDeleteListener?.();
          this.unregisterFactStoreDeleteListener = null;
          this.unregisterBrainListener?.();
          this.unregisterBrainListener = null;
          this.unregisterBrainGraphRag?.();
          this.unregisterBrainGraphRag = null;
          await graphRag?.dispose();
        }
      }
    } finally {
      try {
        this.recall.dispose();
        store?.dispose();
      } finally {
        this.initialized = false;
        this.graph = null;
        this.graphRag = null;
        this.observer = null;
        this.reflector = null;
        this.prospective = null;
        this.consolidation = null;
        this.asyncSupersession = null;
        this.factStore = null;
        this.contextWindow = null;
        this.mechanismsEngine = null;
        this.rerankerService = null;
        this.archive = null;
        this.hydeRetriever = null;
        this.typedNetworkStore = null;
        this.typedNetworkObserver = null;
        this.typedSpreadingActivation = null;
        this.typedNetworkRetriever = null;
        this.typedNetworkVariant = null;
        this.typedNetworkExtractAtEncode = false;
      }
    }
  }

  private ensureInitialized(): void {
    if (!this.initialized || this.lifecycleState !== 'initialized') {
      throw new Error('CognitiveMemoryManager not initialized. Call initialize() first.');
    }
  }
}
