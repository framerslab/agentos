/**
 * @fileoverview Memory facade -- unified public API for the complete memory system.
 *
 * The `Memory` class wires together every subsystem built in Tasks 1-12:
 * - Brain (unified SQLite connection with WAL, full schema)
 * - SqlKnowledgeGraph (IKnowledgeGraph backed by SQLite)
 * - SqlMemoryGraph (IMemoryGraph with spreading activation)
 * - LoaderRegistry (document loaders: text, md, html, pdf, docx)
 * - FolderScanner (recursive directory scanning)
 * - ChunkingEngine (4 chunking strategies)
 * - RetrievalFeedbackSignal (used/ignored detection)
 * - ConsolidationLoop (6-step self-improvement)
 * - I/O exporters and importers (JSON, Markdown, Obsidian, SQLite, ChatGPT)
 *
 * Consumers only need to import this single class to interact with the entire
 * memory subsystem.
 *
 * @module memory/facade/Memory
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { sha256 as crossSha256, uuid } from '../../core/util/crossPlatformCrypto.js';
import { createContentSafeConsole } from '../../../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('cognitive_memory');

const _isNode = typeof process !== 'undefined' && !!process.versions?.node;

/** What {@link Memory.ingest} reads an address with: public addresses alone, 25 MB at most, in 30 seconds. */
async function fetchPublicDocument(url: string): Promise<{ url: string; contentType: string; body: Buffer }> {
  const { guardedFetch } = await import('../ingestion/guardedFetch.js');
  return guardedFetch(url, {
    maxBytes: 25 * 1024 * 1024,
    deadlineMs: 30_000,
    maxRedirects: 10,
    // What a loader or a reader of plain text can use. An answer with no type counts as the last one.
    accept: [
      'text/html', 'application/xhtml+xml', 'application/pdf',
      'text/plain', 'text/markdown', 'text/x-markdown', 'text/csv', 'text/tab-separated-values',
      'application/json', 'application/ld+json', 'application/x-ndjson',
      'application/xml', 'text/xml', 'application/rss+xml', 'application/atom+xml',
      'application/yaml', 'application/x-yaml', 'text/yaml', 'text/x-yaml',
      'application/octet-stream',
    ],
  });
}

async function _getFs(): Promise<typeof import('node:fs/promises')> {
  if (!_isNode) throw new Error('Filesystem operations are not available in browser environments.');
  return import('node:fs/promises');
}

async function _getPath(): Promise<typeof import('node:path')> {
  if (!_isNode) throw new Error('Path operations are not available in browser environments.');
  return import('node:path');
}

async function _getOs(): Promise<typeof import('node:os')> {
  if (!_isNode) throw new Error('OS operations are not available in browser environments.');
  return import('node:os');
}

import type { StorageAdapter } from '@framers/sql-storage-adapter';
import type { MemorySourceType, MemoryTrace } from '../../core/types.js';
import { canUseFor, isQuarantinedFromSemanticPromotion } from '../../core/types.js';
import type { CompileResult } from '../../../substrate/memory/wiki/types.js';
import type { WikiCompilerStorePort } from '../../../substrate/memory/wiki/WikiCompiler.js';
import type { ITool } from '../../../../core/tools/ITool.js';
import type {
  MemoryConfig,
  MemoryPageChunk,
  MemoryPageRow,
  RememberOptions,
  RecallOptions,
  IngestOptions,
  IngestResult,
  ExportOptions,
  ExportResult,
  ImportOptions,
  ImportResult,
  ConsolidationResult,
  MemoryHealth,
  LoadedDocument,
} from './types.js';
import type {
  IKnowledgeGraph,
  KnowledgeEntity,
  KnowledgeRelation,
} from '../../retrieval/graph/knowledge/IKnowledgeGraph.js';
import { deletePagesBuiltFrom } from '../pagesBuiltFrom.js';
import type { LoaderRegistry } from '../ingestion/LoaderRegistry.js';
import type { FolderScanner } from '../ingestion/FolderScanner.js';

import { Brain, publishWithoutReplacing } from '../../retrieval/store/Brain.js';
import { parseScopeSubject, parseThreadSubject } from '../../../learning/scopes.js';
import { deleteScopeReminders, reminderTables, restoreReminders } from '../../retrieval/prospective/reminderRows.js';
import { hasBrainMarker } from '../../retrieval/store/brain-tables.js';
import { isMissingTableError } from '../../retrieval/store/missingTable.js';
import {
  bindingsFor,
  buildNaturalLanguageFtsQuery,
  buildInitialTraceMetadata,
  defaultTracePolicy,
  parseTraceMetadata,
  readPersistedDecayState,
  withPersistedDecayState,
  withSourceAgain,
  writeTraceSnapshot,
  deleteTraceRows,
  softDeleteTraceRow,
  holdsEncodedScopeIdForm,
  readTraceSnapshot,
  traceNamesUser,
  traceOfRow,
  type TraceRow,
  type TraceSnapshot,
} from '../../retrieval/store/tracePersistence.js';
import { fillScopeIds } from '../../retrieval/store/migrations/v2-to-v3.js';
import { ForgottenLedger, type SuppressionSubject } from '../../suppression/ForgottenLedger.js';
import { writeBarrierFor } from '../../suppression/writeBarrier.js';
import { heldBarrier, onBarrierEnd, withBarrier } from '../../retrieval/store/barrierSpan.js';
import { CONVERSATION_SCOPE, conversationScopeKey, parseConversationScopeKey } from '../../retrieval/store/conversationScopeKey.js';
import { notFiledByMindCondition } from '../../retrieval/store/mindFiled.js';
import { usableForCondition } from '../../retrieval/store/usableFor.js';
import { listSqlLearningUserIds } from '../../../learning/store/SqlLearningStore.js';
import { ensureScopeRow, registerUnregisteredConversationScopes } from '../../retrieval/store/conversationScopes.js';
import { memoryLog } from '../../log.js';
import { errorFields } from '../../../../core/logging/events.js';
import { assertWikiPageId } from '../../../substrate/memory/wiki/WikiPageId.js';
import { parsePage } from '../../../substrate/memory/wiki/WikiPageCodec.js';
import { OperatorWikiStore } from '../../../substrate/memory/wiki/OperatorWikiStore.js';
import { wikiUtcDay } from '../../../substrate/memory/wiki/WikiCompiler.js';
import type { PagesListing, WikiPage } from '../../../substrate/memory/wiki/types.js';
import { SemanticChunker } from '../../../rag/chunking/SemanticChunker.js';
import { WikiMemoryError } from '../../../../api/runtime/wikiMemoryError.js';
import { outsideSqliteRefiles, readScopeIdFormRecord, refileBrainScopeIds, snapshotInEncodedForm, takeScopeIdFormLock } from '../../retrieval/store/scopeIdForm.js';
import { SqlKnowledgeGraph } from '../../retrieval/store/SqlKnowledgeGraph.js';
import { SqlMemoryGraph } from '../../retrieval/store/SqlMemoryGraph.js';
import { registerHandedBrain } from './handedBrain.js';
import { ChunkingEngine } from '../ingestion/ChunkingEngine.js';
import { UrlLoader } from '../ingestion/UrlLoader.js';
import { RetrievalFeedbackSignal } from '../../retrieval/feedback/RetrievalFeedbackSignal.js';
import type { RetrievalFeedback } from '../../retrieval/feedback/RetrievalFeedbackSignal.js';
import { ConsolidationLoop } from '../../pipeline/consolidation/ConsolidationLoop.js';
import { penalizeUnused, updateOnRetrieval } from '../../core/decay/DecayModel.js';
import { eventTimeOf } from '../../core/eventTime.js';
import {
  evaluateRetrievalConfidence,
  getCandidateLimit,
  resolveMemoryRetrievalPolicy,
} from '../../../rag/unified/index.js';
import {
  MemoryAddTool,
  MemoryUpdateTool,
  MemoryDeleteTool,
  MemoryMergeTool,
  MemorySearchTool,
  MemoryReflectTool,
} from '../tools/index.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * The `code` of the error a direct write throws when the store's subject guard refuses it
 * ({@link Memory.guardSubjectWrites}): its person or session is forgotten.
 *
 * @internal
 */
export const SUBJECT_FORGOTTEN = 'MEMORY_SUBJECT_FORGOTTEN';

/**
 * The check a souled agent's store runs on one direct write filed under a person's or a session's conversation key
 * ({@link Memory.guardSubjectWrites}): `write` is made unless the subject is forgotten, and `takeBack` deletes what it
 * made when the subject was forgotten while it ran. It answers `refused` when nothing of the write is kept.
 *
 * @internal
 */
export type SubjectWriteGuard = <T>(
  subject: SuppressionSubject,
  write: () => Promise<T>,
  takeBack: (result: T) => Promise<void>,
) => Promise<{ status: 'written'; result: T } | { status: 'refused' }>;

/** Why a scope's wiki compile did not run in a call, as its `memory.compile_skipped` line says it. */
export type CompileSkipReason = 'budget' | 'policy_raw' | 'screen_failed' | 'forgotten' | 'minor_no_compile' | 'invalid_page';

/** What {@link Memory.attachWiki} takes: a page store per conversation scope, a compiler, and two optional hooks. */
export interface AttachedWiki {
  /** Daily grouping requires a valid stored date before moving a scope's watermark. */
  validateStoredDay?: boolean;
  /** The page store of one conversation scope: a user's or a session's key. */
  storeFor(scopeId: string): WikiCompilerStorePort;
  compiler: {
    compile(input: {
      traces: MemoryTrace[];
      reason: 'consolidation' | 'session-end' | 'explicit';
      /** The store of the scope the traces are of: the compile reads and writes its pages there. */
      store: WikiCompilerStorePort;
      /** The model call that compiles this batch, in place of the compiler's own; unset, the compiler's own. */
      llm?: (prompt: string) => Promise<string>;
    }): Promise<CompileResult>;
  };
  /**
   * Asked once a batch of a scope's traces, before the compiler: the traces to compile, and the model call that
   * compiles them when it is not the compiler's own, or why this scope's compile does not run. A skipped scope keeps
   * its watermark.
   */
  beforeScopeCompile?(
    scopeId: string,
    traces: MemoryTrace[],
  ): Promise<
    | { traces: MemoryTrace[]; llm?: (prompt: string) => Promise<string> }
    | { skip: 'policy_raw' | 'screen_failed' | 'forgotten' | 'minor_no_compile' }
  >;
  /**
   * Runs one scope's compile: a host that orders each subject's writes, compiles and deletion one after another
   * passes it, and runs `work` in the subject's turn. Unset: the compile runs at once.
   */
  runScope?<T>(scopeId: string, work: () => Promise<T>): Promise<T>;
  /**
   * The reason to log for an error a scope's compile threw: `'budget'` for a spend budget's refusal, or the reason a
   * host's model call stopped the compile for. Undefined: the error is the call's, thrown once every scope has run.
   */
  compileSkipReasonOf?(error: unknown): CompileSkipReason | undefined;
}

/**
 * A memory trace paired with its retrieval relevance score.
 *
 * Returned by {@link Memory.recall} as a ranked list of matches.
 */
export interface ScoredTrace {
  /** The full memory trace envelope. */
  trace: MemoryTrace;
  /** Composite relevance score; higher is better. */
  score: number;
}

/** One registered scope, as {@link Memory.listScopes} returns it. */
export interface MemoryScopeRow {
  /** The scope's id: for a conversation scope, the key `conversationScopeKey` built. */
  scopeId: string;
  /** The kind of subject the key names: `'user'`, `'session'` or `'operator'`. */
  kind: string;
  /** The agent id the key names. */
  agentId: string;
  /** When the scope's first trace was written, in Unix milliseconds. */
  createdAt: number;
  /** When the scope was last compiled into wiki pages, in Unix milliseconds; null before its first compile. */
  compiledAt: number | null;
}

/** One new trace row: the values `Memory._insertTraceRow` writes. */
interface NewTraceRow {
  id: string;
  type: string;
  scope: string;
  scopeId: string;
  content: string;
  /** The encoded vector, or null for a trace stored without one. */
  embedding: Uint8Array | null;
  strength: number;
  createdAt: number;
  /** The tags as JSON text. */
  tags: string;
  /** The metadata as JSON text. */
  metadata: string;
}

/** One row of `memory_pages` as the adapter returns it. */
interface PageRowRecord {
  page_id: string;
  content: string;
  content_hash: string;
  chunk_ids: string;
  updated_at: number | string;
}

/** A page row as the facade returns it: the chunk ids read from their JSON, the time as a number. */
/** The traces a page's text lists; none when it does not parse. */
function sourcesOfPage(pageId: string, content: string): string[] {
  try {
    return parsePage(pageId, content).sources;
  } catch {
    return [];
  }
}

function pageRowOf(row: PageRowRecord): MemoryPageRow {
  let chunkIds: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.chunk_ids);
    if (Array.isArray(parsed)) chunkIds = parsed.filter((id): id is string => typeof id === 'string');
  } catch {
    // A list that does not parse names no chunk.
  }
  return {
    pageId: row.page_id,
    content: row.content,
    contentHash: row.content_hash,
    chunkIds,
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Throws when a read names the conversation scope and no scope id: that scope holds each subject's memory under a
 * key of its own, and a read of it as a whole would return every subject's traces at once.
 *
 * @param member - The facade member the read is, for the message.
 */
function assertConversationKeyGiven(member: 'recall' | 'recentTraces', scope: string | undefined, scopeId: string | undefined): void {
  if (scope === CONVERSATION_SCOPE && (typeof scopeId !== 'string' || scopeId === '')) {
    throw new TypeError(
      `Memory.${member}: the 'conversation' scope is read one key at a time; pass the scopeId conversationScopeKey() built`,
    );
  }
}

/** Throws unless `scopeId` is the conversation key of a user or of a session: the two kinds of subject that own pages. */
function assertPageOwnerKey(scopeId: string): void {
  const kind = parseConversationScopeKey(scopeId)?.subject.kind;
  if (kind !== 'user' && kind !== 'session') {
    throw new TypeError('Memory: a page belongs to a user or a session conversation key');
  }
}

/** Writes a page row the scope holds no row of that page id for; a row another writer added first is left as it is. */
const insertNewPageRow = (table: string): string => `INSERT INTO ${table}
       (brain_id, scope, scope_id, page_id, content, content_hash, chunk_ids, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (brain_id, scope, scope_id, page_id) DO NOTHING`;

/** Replaces a page row only while it holds the text and the chunk list it was read with. */
const replaceReadPageRow = (table: string): string => `UPDATE ${table}
        SET content = ?, content_hash = ?, chunk_ids = ?, updated_at = ?
      WHERE brain_id = ? AND scope = ? AND scope_id = ? AND page_id = ? AND content = ? AND chunk_ids = ?`;

/** How many times a page write reads the row again when another writer changed it between the read and the write. */
const PAGE_WRITE_ATTEMPTS = 5;

/**
 * How many times a write to a scope's `rebuild_sources` reads the list again when another writer changed it between
 * the read and the write: every turn a writer files at a past time can add to it.
 */
const REBUILD_SOURCES_ATTEMPTS = 10;

/** How many times a trace's row is read and written when another write comes between the two each time. */
const ROW_WRITE_ATTEMPTS = 10;

/** Each string in a trace's contributor list, ignoring metadata that holds no array. */
function traceContributors(brain: Brain): string {
  const table = brain.tables.memory_traces;
  if (brain.features.dialect.name === 'postgres') {
    const ids = "(t.metadata::jsonb -> 'contributorIds')";
    return `SELECT t.id AS trace_id, c.value #>> '{}' AS user_id
              FROM ${table} t CROSS JOIN jsonb_array_elements(
                CASE WHEN jsonb_typeof(${ids}) = 'array' THEN ${ids} ELSE '[]'::jsonb END
              ) c
             WHERE t.brain_id = ? AND jsonb_typeof(c.value) = 'string'`;
  }
  return `SELECT t.id AS trace_id, c.value AS user_id
            FROM ${table} t CROSS JOIN json_each(t.metadata, '$.contributorIds') c
           WHERE t.brain_id = ? AND json_type(t.metadata, '$.contributorIds') = 'array' AND c.type = 'text'`;
}

/** All speakers and contributors, including numeric speaker ids from earlier imports. */
async function usersNamedByTraces(brain: Brain): Promise<Set<string>> {
  const rows = await brain.all<{ user_id: string | null }>(
    `SELECT CAST(${brain.features.dialect.jsonExtract('metadata', '$.turnUserId')} AS TEXT) AS user_id
       FROM ${brain.tables.memory_traces} WHERE brain_id = ?
     UNION SELECT user_id FROM (${traceContributors(brain)}) contributors`,
    [brain.brainId, brain.brainId],
  );
  const users = new Set<string>();
  for (const { user_id } of rows) if (user_id) users.add(user_id);
  return users;
}

/** Reads named users without decoding scope ids. By default, reads both trace metadata and learning tables. @internal */
export async function listNamedMemoryUsers(
  brain: Brain,
  namespace?: string,
  options?: { onlyLearningTables?: boolean },
): Promise<string[]> {
  const users = options?.onlyLearningTables ? new Set<string>() : await usersNamedByTraces(brain);
  for (const id of await listSqlLearningUserIds(brain, namespace)) users.add(id);
  return [...users];
}

/** Thrown inside a page write's transaction when the row is no longer the one read, so the transaction rolls back. */
class PageRowChangedError extends Error {
  constructor() {
    super('the page row changed after it was read');
    this.name = 'PageRowChangedError';
  }
}

/**
 * Standalone recall paths produce backend-specific ranking signals
 * (FTS rank products and RRF fusion scores), not calibrated 0–1
 * confidences. Translate them into a conservative confidence band
 * before applying shared retrieval-policy thresholds.
 *
 * Key property: "balanced" defaults should pass clearly relevant
 * lexical hits, while very high thresholds (for explicit suppression)
 * can still zero them out.
 */
function standaloneRecallConfidence(score: number): number {
  if (!Number.isFinite(score) || score <= 0) {
    return 0;
  }

  return Math.min(0.9, Math.max(0, (Math.log10(score) + 10) / 10));
}

// ---------------------------------------------------------------------------
// Internal row types (matched to Brain DDL)
// ---------------------------------------------------------------------------

/**
 * What every facade of one backing store in this process shares, by the Brain's coordination token: the page writes of
 * each conversation scope still running, the compiles and deletes of each scope still running, and the compile's fence
 * (when a compile read last began, the latest time a conversation trace was stamped with, and the times of the traces
 * stamped and not yet stored, with their counts).
 */
interface SharedCoordination {
  pageWrites: Map<string, Promise<void>>;
  scopeChanges: Map<string, Promise<void>>;
  compileReadAt: number;
  lastConversationStamp: number;
  unstored: Map<number, number>;
}
const sharedCoordination = new WeakMap<object, SharedCoordination>();

/** The state the facades of the store behind `token` share in this process. */
function coordinationOf(token: object): SharedCoordination {
  let shared = sharedCoordination.get(token);
  if (!shared) {
    shared = { pageWrites: new Map(), scopeChanges: new Map(), compileReadAt: 0, lastConversationStamp: 0, unstored: new Map() };
    sharedCoordination.set(token, shared);
  }
  return shared;
}

/**
 * Runs `work` once the work queued before it under `key` in `queue` has settled, failed or not, and queues it there
 * for the work that comes next.
 */
function oneAtATime<T>(queue: Map<string, Promise<void>>, key: string, work: () => Promise<T>): Promise<T> {
  const earlier = queue.get(key) ?? Promise.resolve();
  const run = earlier.then(work, work);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  queue.set(key, settled);
  void settled.then(() => {
    if (queue.get(key) === settled) queue.delete(key);
  });
  return run;
}

/** A scope's page-write turn the running work holds, until that work settles. */
interface PageTurn {
  readonly queue: Map<string, Promise<void>>;
  readonly scopeId: string;
  /** False once the work that took the turn has settled: work it started and did not wait for queues as any other. */
  active: boolean;
}

/** The page-write turns the running work holds. Made by the first turn taken. */
let pageTurns: AsyncLocalStorage<readonly PageTurn[]> | undefined;

/** The error a page write throws when other writers changed the row under each of its attempts. */
function pageChangedUnderEveryAttempt(): Error {
  return new Error(
    `Memory: the page row changed under each of ${PAGE_WRITE_ATTEMPTS} attempts to write it; nothing of this write is kept`,
  );
}

/** The trace ids a registry row's `rebuild_sources` holds: a JSON array of strings; anything else holds none. */
function rebuildSourceIds(listed: string | null): string[] {
  if (listed === null) return [];
  try {
    const parsed: unknown = JSON.parse(listed);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id !== '') : [];
  } catch {
    return [];
  }
}

/** True for a trace's tags (a JSON array in text) that mark it a chunk of a wiki page. */
function isPageChunkTags(tags: string): boolean {
  try {
    const parsed: unknown = JSON.parse(tags);
    return Array.isArray(parsed) && parsed.includes('wiki');
  } catch {
    return false;
  }
}

/** The stored rows of the given ids, including soft-deleted ones, without loading their words or vectors. @internal */
export async function readStoredTraceRefs(
  brain: Brain,
  traceIds: readonly string[],
): Promise<Array<{ id: string; scope: string; scopeId: string; deleted: boolean; chunk: boolean }>> {
  const ids = [...new Set(traceIds)];
  const found: Array<{ id: string; scope: string; scopeId: string; deleted: boolean; chunk: boolean }> = [];
  for (let offset = 0; offset < ids.length; offset += 400) {
    const slice = ids.slice(offset, offset + 400);
    const rows = await brain.all<{ id: string; scope: string; scope_id: string | null; deleted: number | boolean | string; tags: string }>(
      `SELECT id, scope, scope_id, deleted, tags FROM ${brain.tables.memory_traces} WHERE brain_id = ? AND id IN (${slice.map(() => '?').join(', ')})`,
      [brain.brainId, ...slice],
    );
    for (const row of rows) {
      found.push({
        id: row.id,
        scope: row.scope,
        scopeId: row.scope_id ?? '',
        deleted: Number(row.deleted) !== 0,
        chunk: isPageChunkTags(row.tags),
      });
    }
  }
  return found;
}

/** Shape returned by FTS5 ranked join query. */
interface FtsJoinRow extends TraceRow {
  rank: number;
}

// ---------------------------------------------------------------------------
// Constants & defaults
// ---------------------------------------------------------------------------

/** The most vector candidates a recall by use reads on to: they are looked up by id in one statement. */
const MAX_VECTOR_CANDIDATES = 10_000;

/**
 * Generate a globally unique, collision-free trace ID.
 * Previous implementation used a monotonic counter (`mt_{timestamp}_{counter}`)
 * which could collide across multiple processes or rapid restarts.
 */
function nextTraceId(): string {
  return `mt_${uuid()}`;
}

function isFtsUnavailableError(error: unknown, table: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('no such module: fts5') || message.includes(`no such table: ${table}`);
}

/**
 * Compute SHA-256 hex digest of a string.
 */
async function sha256(content: string): Promise<string> {
  return crossSha256(content);
}

/** Whether the ledger holds a tombstone of a subject, read once a subject for the life of the returned function. */
function forgottenOnce(ledger: ForgottenLedger): (subject: SuppressionSubject) => Promise<boolean> {
  const answers = new Map<string, boolean>();
  return async (subject) => {
    const name = `${subject.kind}\u0000${subject.id}`;
    let gone = answers.get(name);
    if (gone === undefined) {
      gone = await ledger.isForgotten(subject);
      answers.set(name, gone);
    }
    return gone;
  };
}

/**
 * Runs `attempt` again when PostgreSQL ended it for a write conflict: a serialization failure (`40001`) or a deadlock
 * it broke by aborting it (`40P01`). After the third attempt in a row that ends so, the database's error is thrown as
 * it is; any other error is thrown at once.
 */
async function retryingWriteConflicts<T>(attempt: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await attempt();
    } catch (error) {
      const code = (error as { code?: unknown } | null | undefined)?.code;
      if (tries >= 3 || (code !== '40001' && code !== '40P01')) throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Memory facade
// ---------------------------------------------------------------------------

/**
 * Unified public API for the AgentOS memory system.
 *
 * One `Memory` instance manages the full lifecycle of an agent's memories:
 * storing, retrieving, ingesting documents, building a knowledge graph,
 * self-improving through consolidation, and importing/exporting data.
 *
 * ## Quick start
 * ```ts
 * const mem = await Memory.create({ store: 'sqlite', path: './brain.sqlite' });
 *
 * await mem.remember('The user prefers dark mode');
 * const results = await mem.recall('dark mode preference');
 * console.log(results[0].trace.content);
 *
 * await mem.close();
 * ```
 */
export class Memory {
  // ---- Internal subsystem handles ----
  private readonly _brain: Brain;
  private readonly _knowledgeGraph: SqlKnowledgeGraph;
  private readonly _memoryGraph: SqlMemoryGraph;
  private _loaderRegistry: LoaderRegistry | null = null;
  private _folderScanner: FolderScanner | null = null;
  private _ingestionToolsPromise:
    | Promise<{ loaderRegistry: LoaderRegistry; folderScanner: FolderScanner }>
    | null = null;
  private readonly _chunkingEngine: ChunkingEngine;
  private readonly _feedbackSignal: RetrievalFeedbackSignal | null;
  private readonly _consolidationLoop: ConsolidationLoop | null;
  private readonly _config: Required<Pick<MemoryConfig, 'store' | 'graph' | 'selfImprove' | 'decay'>> & MemoryConfig;
  private _initPromise: Promise<void>;

  /** HNSW sidecar index for O(log n) vector search alongside SQLite. */
  private _hnswSidecar: import('../../retrieval/store/HnswSidecar.js').HnswSidecar | null = null;

  /**
   * The vector index's work, one step after another ({@link _onVectorIndex}): an add, a remove, a rebuild and a
   * rewrite never interleave, so a rewrite that read the traces writes them with nothing added or removed between.
   */
  private _vectorIndexWork: Promise<unknown> = Promise.resolve();

  /** How many steps of the vector index's work are asked for and not yet settled. */
  private _vectorStepsQueued = 0;

  /** True once the facade's opening work has settled: its vector index, if any, is in place. */
  private _initialized = false;

  /**
   * What deletes for good left to do in the store's files ({@link finishErasure}): the vector index is owed a rewrite
   * from a delete until a rewrite succeeds, and from an open whose check of the index failed; the write-ahead log is
   * owed a checkpoint while deletes were made after the last checkpoint that emptied it; on SQLite the full-text index
   * is owed a rebuild while deletes were made after the last rebuild that succeeded. `snapshotErased` and
   * `fileSnapshotErased` count the deletes up to the last clearing of the snapshot the other cache mode left: the SQL
   * snapshot in file mode, this Brain's index files in SQL mode.
   */
  private readonly _erasureOwed = {
    vectorIndex: false,
    deletes: 0,
    checkpointed: 0,
    fullTextRebuilt: 0,
    snapshotErased: 0,
    fileSnapshotErased: 0,
    /** Checkpoints handed to this facade ({@link oweLogCheckpoint}), and how many of them a checkpoint that emptied the log covered. */
    handedLogs: 0,
    handedLogsCheckpointed: 0,
  };

  /**
   * Whether a repair of an index whose snapshot could not be read is still owed: set when the repair starts and cleared
   * once a rewrite succeeds. A repair can clear the snapshot and then fail to save the rebuilt index, after which the
   * index no longer reports `needsRebuild`; this keeps each remembered trace on the rewrite until one publishes.
   */
  private _vectorRepairOwed = false;

  /** Optional embedding function for vector search (set via config.embed). */
  private readonly _embed: ((text: string) => Promise<number[]>) | null;

  /**
   * The encoded vectors worked out before a guarded write took the store's write barrier, by text, each with the
   * number of writes that still hold it ({@link withPreparedEmbeddings}). A write that stores one of these texts takes
   * its vector here, and never calls the embedder while it holds the barrier's connection.
   */
  private readonly _preparedVectors = new Map<string, { blob: Uint8Array | null; holds: number }>();

  /**
   * The embedder calls under way for {@link withPreparedEmbeddings}, by text: two writes that prepare one text at once
   * share one call and its answer, so a failure of one call never replaces a vector another call made.
   */
  private readonly _preparingVectors = new Map<string, Promise<Uint8Array | null>>();

  /**
   * The order of the page writes of one page on a store that works their vectors out before its guard, by scope and
   * page id ({@link _pageWriteTicket}): each call takes the next ticket, and a write whose ticket is at or below
   * `cutoff` writes nothing, since a write called after it, or a delete of the page, has taken effect.
   */
  private readonly _pageWriteOrder = new Map<string, { issued: number; cutoff: number; pending: number }>();

  /** The forgotten-user ledger the store was opened with, if any (config.forgotten). */
  private readonly _forgotten: ForgottenLedger | undefined;

  /** Whether {@link close} leaves the Brain's adapter open: one the host passed and keeps using (`leaveAdapterOpen`). */
  private readonly _leaveAdapterOpen: boolean;

  /**
   * True once {@link close} has run on a store whose adapter the caller keeps: the facade admits nothing new after it
   * ({@link _refuseOnceClosed}).
   */
  private _closedOnKeptAdapter = false;

  /**
   * The check of a souled agent's store on the direct writes filed under a person's or a session's conversation key
   * ({@link guardSubjectWrites}); undefined on a store nobody guards, whose writes run as they are.
   */
  private _subjectGuard: SubjectWriteGuard | undefined;

  // -------------------------------------------------------------------
  // Constructor (private — use Memory.create() instead)
  // -------------------------------------------------------------------

  /**
   * Private constructor. Receives an already-opened Brain and
   * pre-computed configuration. Use {@link Memory.create} to instantiate.
   */
  private constructor(
    brain: Brain,
    config: Required<Pick<MemoryConfig, 'store' | 'graph' | 'selfImprove' | 'decay'>> & MemoryConfig,
    forgotten?: ForgottenLedger,
    leaveAdapterOpen = false,
  ) {
    this._brain = brain;
    this._config = config;
    this._forgotten = forgotten;
    this._leaveAdapterOpen = leaveAdapterOpen;
    // Code inside the library that reads or writes this store's rows beside the facade reaches the Brain through
    // brainOf(); the facade keeps it private to everyone else.
    registerHandedBrain(this, brain);

    // Store the optional embedding function for vector search.
    this._embed = config.embed ?? null;

    // Create SqlKnowledgeGraph.
    this._knowledgeGraph = new SqlKnowledgeGraph(this._brain);

    // Create SqlMemoryGraph and initialize.
    this._memoryGraph = new SqlMemoryGraph(this._brain);
    this._initPromise = this._memoryGraph.initialize();

    // Create ChunkingEngine.
    this._chunkingEngine = new ChunkingEngine();

    // Self-improvement subsystems.
    if (this._config.selfImprove) {
      this._feedbackSignal = new RetrievalFeedbackSignal(this._brain);
      this._consolidationLoop = new ConsolidationLoop(this._brain, this._memoryGraph);
    } else {
      this._feedbackSignal = null;
      this._consolidationLoop = null;
    }

    // HNSW sidecar index (O(log n) ANN alongside SQLite), one per brain: a
    // database can hold several brains, so the index file is named for this
    // brain and holds only its vectors. Loads that index from disk if present;
    // auto-builds when the brain holds 1000 traces and embeddings are
    // available. Falls back to FTS5-only recall if hnswlib-node is not
    // installed or no embeddings exist.
    this._initPromise = this._initPromise.then(async () => {
      const sqlitePath = this._config.path;
      let sidecar: import('../../retrieval/store/HnswSidecar.js').HnswSidecar;
      try {
        const { HnswSidecar, hnswIndexPath, legacyHnswIds } = await import('../../retrieval/store/HnswSidecar.js');
        const dims = this._config.embeddings?.dimensions ?? 1536;
        if (this._config.persistHnswInAdapter) {
          sidecar = new HnswSidecar({
            dimensions: dims,
            snapshotStorage: await this._sqlHnswStorage(),
          });
          await sidecar.init();
        } else {
          if (!sqlitePath || sqlitePath === ':memory:') return;
          const config = {
            sqlitePath,
            dimensions: dims,
            brainId: this._brain.brainId,
            tablePrefix: this._brain.tablePrefix,
          };
          const cache = new HnswSidecar(config);
          const indexPath = (await _getPath()).resolve(hnswIndexPath(config));
          const barrier = writeBarrierFor({ key: `hnsw:${indexPath}`, adapter: this._brain.adapter });
          await barrier.exclusive(async () => {
            await cache.init();
            if (!cache.isAvailable || cache.isActive || config.tablePrefix !== '') return;
            const ids = await legacyHnswIds(sqlitePath);
            if (ids.length === 0) return;

            // The old directory-wide cache may belong to another Brain. Its labels establish ownership only when
            // all match this Brain's compatible vectors. Rebuild from SQL and keep the old files for other readers.
            const embedded = await this._ownEmbeddedTraces().catch(() => undefined);
            if (embedded === undefined) return;
            const vectors = embedded.filter(({ embedding }) => embedding.length === dims);
            const ownIds = new Set(vectors.map(({ id }) => id));
            if (ids.every((id) => ownIds.has(id))) await cache.rebuildFromData(vectors);
          });
          sidecar = cache;
        }
      } catch {
        // hnswlib-node not installed or init failed — HNSW stays null.
        // Recall will use FTS5 only (still works, just O(n) for vectors).
        this._hnswSidecar = null;
        return;
      }
      this._hnswSidecar = sidecar;
      try {
        if (sidecar.needsRebuild) {
          this._vectorRepairOwed = true;
          await sidecar.rewrite(() => this._ownEmbeddedTraces());
          this._vectorRepairOwed = false;
        }
        if (!sidecar.isActive) return;
        // The database is authoritative: an index loaded from its files is brought up to date with it before recall
        // uses it, including a small store whose index was built explicitly.
        await this._checkLoadedVectorIndex(sidecar);
      } catch (error) {
        // The files may still name a trace that is gone: their rewrite is owed, and the next deletion, sweep or
        // re-application of the tombstones runs it. Recall keeps the index as it loaded: a vector of a trace that is
        // gone finds no row.
        this._erasureOwed.vectorIndex = true;
        memoryLog.warn('memory.erasure_unfinished', errorFields(error));
      }
    });
    void this._initPromise.then(
      () => {
        this._initialized = true;
      },
      () => undefined,
    );
  }

  // -------------------------------------------------------------------
  // Async factory
  // -------------------------------------------------------------------

  /**
   * Create a new Memory instance and wire together all subsystems.
   *
   * Initialization sequence:
   * 1. Merge `config` with defaults (store='sqlite', path=tmpdir, graph=true,
   *    selfImprove=true, decay=true).
   * 2. Await `Brain.openSqlite(config.path)`.
   * 3. Check embedding dimension compatibility (warn on mismatch).
   * 4. Create `SqlKnowledgeGraph(brain)`.
   * 5. Create `SqlMemoryGraph(brain)` and call `.initialize()`.
   * 6. Create `ChunkingEngine()`.
   * 7. Lazily create ingestion loaders on first `ingest()` call.
   * 8. If `selfImprove`: create `RetrievalFeedbackSignal(brain)` and
   *    `ConsolidationLoop(brain, memoryGraph)`.
   *
   * @param config - Optional configuration; see {@link MemoryConfig}.
   * @returns A fully initialised Memory instance.
   */
  /**
   * Open a Memory backed by SQLite. Defaults to a tmp file when no path is given.
   *
   * Accepts either a path string + opts, or a `MemoryConfig` object for
   * compatibility with the old `Memory.create(config)` shape.
   *
   * @example
   * ```ts
   * await Memory.createSqlite('./brain.sqlite');
   * await Memory.createSqlite('./brain.sqlite', { graph: true });
   * await Memory.createSqlite({ path: './brain.sqlite', graph: true });
   * ```
   */
  /**
   * Backwards-compatible alias for {@link Memory.createSqlite}. The earlier
   * surface accepted `Memory.create(config)` and several published docs and
   * blog posts still reference it; rather than break those examples we
   * forward to `createSqlite` (the modern, more explicit factory).
   *
   * For non-SQLite backends call {@link Memory.createPostgres} or
   * {@link Memory.createWithAdapter} directly.
   */
  static async create(
    pathOrConfig?: string | MemoryConfig,
    opts: Omit<MemoryConfig, 'store' | 'path'> & {
      brainId?: string;
      priority?: ('better-sqlite3' | 'sqljs' | 'indexeddb')[];
    } = {},
  ): Promise<Memory> {
    return Memory.createSqlite(pathOrConfig, opts);
  }

  static async createSqlite(
    pathOrConfig?: string | MemoryConfig,
    opts: Omit<MemoryConfig, 'store' | 'path'> & {
      brainId?: string;
      priority?: ('better-sqlite3' | 'sqljs' | 'indexeddb')[];
    } = {},
  ): Promise<Memory> {
    let path: string | undefined;
    let mergedOpts: typeof opts;

    if (typeof pathOrConfig === 'string' || pathOrConfig === undefined) {
      path = pathOrConfig;
      mergedOpts = opts;
    } else {
      // Config-object form for compat with the prior Memory.create({path, ...}) API.
      // Reject explicit non-sqlite stores so callers know to use a different factory.
      if (pathOrConfig.store && pathOrConfig.store !== 'sqlite') {
        throw new Error(
          `Memory.createSqlite supports only the SQLite-backed facade at runtime. ` +
          `Received store="${pathOrConfig.store}". ` +
          `Use Memory.createPostgres(connectionString, opts) for Postgres or ` +
          `Memory.createWithAdapter(adapter, opts) for a pre-resolved adapter.`,
        );
      }
      const { store: _store, path: cfgPath, ...rest } = pathOrConfig;
      path = cfgPath;
      mergedOpts = { ...rest, ...opts };
    }

    const resolvedPath = path ?? (await Memory._defaultSqlitePath());
    const brain = await Brain.openSqlite(resolvedPath, {
      brainId: mergedOpts.brainId,
      priority: mergedOpts.priority,
      tablePrefix: mergedOpts.tablePrefix,
    });
    return Memory._initialize(brain, { ...mergedOpts, store: 'sqlite', path: resolvedPath });
  }

  /**
   * Open a Memory backed by PostgreSQL. Requires the `pg` npm package.
   *
   * @param connectionString - Standard Postgres connection URL.
   * @param opts.brainId - REQUIRED. Multi-tenant scope per query.
   * @param opts.poolSize - pg pool max size. Defaults to 10.
   * @param opts - Plus standard Memory options (graph, selfImprove, decay,
   *   embeddings).
   */
  static async createPostgres(
    connectionString: string,
    opts: Omit<MemoryConfig, 'store' | 'path'> & {
      brainId: string;
      poolSize?: number;
    },
  ): Promise<Memory> {
    const brain = await Brain.openPostgres(connectionString, {
      brainId: opts.brainId,
      poolSize: opts.poolSize,
      tablePrefix: opts.tablePrefix,
    });
    return Memory._initialize(brain, { ...opts, store: 'sqlite' });
  }

  /**
   * Open a Memory with a pre-resolved StorageAdapter. Use when sharing an
   * adapter across subsystems or when you need full control over adapter
   * resolution.
   *
   * `leaveAdapterOpen` (internal) is for an adapter the caller keeps using: {@link close}, and a refused open, leave it
   * open. `beforeLedger` (internal) runs once the Brain is open and before the forgotten-user ledger opens; a throw
   * refuses the open before the ledger reads or writes anything.
   */
  static async createWithAdapter(
    adapter: import('@framers/sql-storage-adapter').StorageAdapter,
    opts: Omit<MemoryConfig, 'store' | 'path'> & {
      brainId?: string;
      /** @internal Leave the adapter open on close and on a refused open; the caller closes it. */
      leaveAdapterOpen?: boolean;
      /** @internal A check of the opened Brain, before the ledger opens; a throw refuses the open. */
      beforeLedger?: (brain: Brain) => Promise<void>;
    } = {},
  ): Promise<Memory> {
    const { leaveAdapterOpen = false, beforeLedger, ...config } = opts;
    const brain = await Brain.openWithAdapter(adapter, { brainId: config.brainId, tablePrefix: config.tablePrefix });
    return Memory._initialize(brain, { ...config, store: 'sqlite' }, leaveAdapterOpen, beforeLedger);
  }

  /**
   * A facade over an erasure view of a Brain ({@link Brain.erasureView}), for a deletion's erase of one subject in a
   * Brain the caller did not open: no forgotten-user ledger, no vector index of its own (a rewrite clears the Brain's
   * index snapshot in the adapter instead), no consolidation, and nothing checked or written at open. Its adapter is
   * left open by `close()`. The view's own opening work has settled when it is handed over: a holder of a PostgreSQL
   * store's write barrier that calls it on a pool of one connection would otherwise wait for work that waits for that
   * connection. A failure of that work is thrown by the first call that needs it.
   *
   * @internal
   */
  static async erasureView(brain: Brain): Promise<Memory> {
    const view = new Memory(brain, { store: 'sqlite', graph: true, selfImprove: false, decay: false }, undefined, true);
    await view._initPromise.catch(() => undefined);
    return view;
  }

  /**
   * Builds a facade over a Brain whose adapter is owned by the caller.
   * Closing the facade and a refused ledger open both leave the adapter open.
   * @internal
   */
  static async fromBrain(brain: Brain, options: Omit<MemoryConfig, 'store' | 'path'> = {}): Promise<Memory> {
    return Memory._initialize(brain, { ...options, store: 'sqlite' }, true);
  }

  /**
   * Internal common initialization path for all three factories.
   * Wires the Memory facade around an already-opened Brain, and opens the
   * forgotten-user ledger over the Brain's adapter when the config asks for one.
   *
   * @throws {ForgottenLedgerError} When the ledger does not open; the Brain is closed first, unless
   *   `leaveAdapterOpen` leaves its adapter to the caller. Whatever `beforeLedger` throws, the same way.
   */
  private static async _initialize(
    brain: Brain,
    config: MemoryConfig,
    leaveAdapterOpen = false,
    beforeLedger?: (brain: Brain) => Promise<void>,
  ): Promise<Memory> {
    const merged = {
      store: 'sqlite' as const,
      graph: true,
      selfImprove: true,
      decay: true,
      ...config,
    };

    // Embedding dimension compatibility check.
    const dimensions = merged.embeddings?.dimensions ?? 1536;
    const compatible = await brain.checkEmbeddingCompat(dimensions);
    if (!compatible) {
      console.warn(
        `[Memory] Embedding dimension mismatch: expected ${dimensions} but brain ` +
        `was previously configured with a different dimension. Vector similarity ` +
        `searches may produce incorrect results.`,
      );
    }

    // The ledger's table lives beside the traces, on the store's own adapter, which exists only now.
    let forgotten: ForgottenLedger | undefined;
    try {
      await beforeLedger?.(brain);
      if (config.forgotten instanceof ForgottenLedger) {
        forgotten = config.forgotten;
      } else if (config.forgotten) {
        forgotten = await ForgottenLedger.open({ ...config.forgotten, primary: brain.adapter });
      }
    } catch (error) {
      // A store whose ledger does not open is not served, and the refused open leaves no handle behind: closing the
      // Brain closes its adapter, so an adapter the caller keeps is left to the caller.
      if (!leaveAdapterOpen) await brain.close();
      throw error;
    }

    const memory = new Memory(brain, merged, forgotten, leaveAdapterOpen);
    // A PostgreSQL store with a ledger finishes the facade's own opening work before it is handed over. That work runs
    // its statements on the pool, and a holder of the store's write barrier runs on one connection of it and waits for
    // that work in its first call on the facade: on a pool of one connection each would wait for the other. A failure
    // of that work is thrown by the first call that needs it, as on any other store.
    if (forgotten?.barrierStore !== undefined) await memory._initPromise.catch(() => undefined);
    return memory;
  }

  /**
   * Generate a default temp SQLite path for `createSqlite()` when no
   * explicit path is supplied. Node-only; browsers must pass a path
   * (typically `:memory:` or an indexeddb-backed adapter).
   */
  private static async _defaultSqlitePath(): Promise<string> {
    const randomSuffix = Math.random().toString(36).slice(2, 10);
    if (_isNode) {
      const osModule = await _getOs();
      const pathModule = await _getPath();
      return pathModule.join(osModule.tmpdir(), `brain-${randomSuffix}.sqlite`);
    }
    return `brain-${randomSuffix}.sqlite`;
  }

  // =========================================================================
  // Core memory operations
  // =========================================================================

  /**
   * Store a new memory trace.
   *
   * Creates a trace in the `memory_traces` table with a unique ID, content
   * hash for deduplication, and optional type/scope/tags metadata. If the
   * memory graph is available the trace is also added as a graph node.
   *
   * A trace of the `'conversation'` scope is filed under a key `conversationScopeKey` built, and the scope's row
   * of `memory_scopes` is written with its first trace: in one transaction where the adapter has them, and before
   * the trace where it has none, so no conversation trace is stored under a scope the registry does not name.
   *
   * @param content - The text content to remember.
   * @param options - Optional metadata (type, scope, tags, importance, etc.).
   * @returns The created MemoryTrace-like object.
   * @throws TypeError when `options.scope` is `'conversation'` and `options.scopeId` is not a key
   *   `conversationScopeKey` built; nothing is stored.
   */
  async remember(content: string, options?: RememberOptions): Promise<MemoryTrace> {
    this._refuseOnceClosed();
    const key = options?.scopeId ?? '';
    /** Whether the write stored a new trace: a trace the store already held under the words is not this write's. */
    const made = { created: false };
    const write = (): Promise<MemoryTrace> =>
      this._asSubjectWrite(options?.scope, key, () => this._remember(content, options, made), async (trace) => {
        // Only the trace this write stored is taken back: every other trace of the key stays, and so do words the key
        // already held, so a ledger read that fails loses none of them. The key's registry row goes with the trace
        // only when the key holds no trace and no page any more, as after a deletion that ran while the write was in
        // flight.
        if (!made.created) return;
        await this.deleteTraces([trace.id]);
        await this._dropScopeRowIfEmpty(key).catch(() => undefined);
      });
    // A guarded write's vector is worked out before its guard takes the store's write barrier, unless the key holds the
    // words already: such a write stores nothing new, and calls no embedder.
    const owner = this._preparingOwnerOf(options?.scope, key);
    if (owner === undefined) return write();
    return this.withPreparedRemember(content, options, write, owner);
  }

  /**
   * {@link withPreparedEmbeddings} for one {@link remember} of `content` with `options` that `work` makes, unless the
   * store holds those words under that key already: such a remember stores nothing new, and no model is called for it.
   *
   * @internal
   */
  async withPreparedRemember<T>(
    content: string,
    options: RememberOptions | undefined,
    work: () => Promise<T>,
    subject?: SuppressionSubject,
  ): Promise<T> {
    if (!this._embed || this._preparedVectors.has(content)) return work();
    await this._initPromise;
    if (await this._holdsWordsAlready(content, options)) return work();
    return this.withPreparedEmbeddings([content], work, subject);
  }

  /**
   * Whether this store embeds what it stores (`config.embed`).
   *
   * @internal
   */
  get embeds(): boolean {
    return this._embed !== null;
  }

  /**
   * Runs `work` with the encoded vector of each of `texts` worked out first: a trace or a page chunk `work` stores with
   * one of these texts takes its vector from here, and does not call the embedder. A caller that holds a PostgreSQL
   * store's write barrier around its writes (a guarded write) runs it outside, so the embedder's call holds no
   * connection and no lock: a deletion in another process waits for no embedding model. An embedder that fails gives
   * the text no vector, as a write that embeds its own text does. The vectors are kept until `work` settles. A store
   * with no embedder runs `work` as it is.
   *
   * With `subject`, the person or session the texts are filed for, the store's ledger is read first: unless it answers
   * `clear`, or when it cannot be read, `work` runs as it is and no text goes to the embedder, so a forgotten subject's
   * text, or one under a tombstone key this store was not given, reaches no model; the write's own check refuses it.
   *
   * @internal
   */
  async withPreparedEmbeddings<T>(texts: Iterable<string>, work: () => Promise<T>, subject?: SuppressionSubject): Promise<T> {
    if (!this._embed) return work();
    if (subject !== undefined && this._forgotten !== undefined) {
      let state: Awaited<ReturnType<ForgottenLedger['suppressionOf']>>;
      try {
        state = await this._forgotten.suppressionOf(subject);
      } catch {
        return work();
      }
      if (state !== 'clear') return work();
    }
    const held: string[] = [];
    try {
      for (const text of new Set(texts)) {
        let entry = this._preparedVectors.get(text);
        if (!entry) {
          // One embedder call a text at a time: a write that prepares the same text meanwhile waits for this one.
          let pending = this._preparingVectors.get(text);
          if (!pending) {
            const call = this._embeddingBlobOf(text);
            pending = call;
            this._preparingVectors.set(text, call);
            void call.finally(() => {
              if (this._preparingVectors.get(text) === call) this._preparingVectors.delete(text);
            });
          }
          const blob = await pending;
          entry = this._preparedVectors.get(text) ?? { blob, holds: 0 };
          this._preparedVectors.set(text, entry);
        }
        entry.holds += 1;
        held.push(text);
      }
      return await work();
    } finally {
      for (const text of held) {
        const entry = this._preparedVectors.get(text);
        if (entry && --entry.holds <= 0) this._preparedVectors.delete(text);
      }
    }
  }

  /**
   * The subject of a direct write filed under `scope` and `scopeId` that works its vectors out before it is made: the
   * store has an embedder, and the write goes through the store's subject guard ({@link guardSubjectWrites}), which on a
   * PostgreSQL store holds the write barrier while the write runs. Undefined for any other write.
   */
  private _preparingOwnerOf(scope: string | undefined, scopeId: string): SuppressionSubject | undefined {
    return this._embed === null ? undefined : this._guardedOwnerOf(scope, scopeId);
  }

  /**
   * Whether {@link remember} of `content` with `options` would answer with a trace the store holds already, read
   * before its guard: such a write needs no vector. A read that fails answers false.
   */
  private async _holdsWordsAlready(content: string, options?: RememberOptions): Promise<boolean> {
    if (options?.keepDuplicates) return false;
    try {
      const declaredUser = options?.metadata?.turnUserId;
      const found = await this._findExistingTraceByHash(
        await sha256(content),
        options?.type ?? 'episodic',
        options?.scope ?? 'user',
        options?.scopeId ?? '',
        typeof declaredUser === 'string' ? declaredUser : '',
        options,
      );
      return found !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * Whether this store checks its direct writes against a forgotten-user ledger ({@link guardSubjectWrites}).
   *
   * @internal
   */
  get guardsSubjectWrites(): boolean {
    return this._subjectGuard !== undefined;
  }

  /**
   * Installs the check a souled agent's store runs on its direct writes: {@link remember}, {@link writePageRow},
   * {@link reindexPageRow} and {@link restoreTrace} filed under a person's or a session's conversation key go through
   * `guard`, which answers `refused` for a forgotten subject. A refused write throws, writes one
   * `memory.write_refused` line with the reason `forgotten`, and keeps nothing. A write under the operator's key, or
   * under no conversation key, runs as it is.
   *
   * @internal
   */
  guardSubjectWrites(guard: SubjectWriteGuard): void {
    this._subjectGuard = guard;
  }

  /**
   * Runs a direct write through the store's subject guard when it is filed under a person's or a session's
   * conversation key and a guard is installed; as it is otherwise.
   *
   * @throws Error when the guard refuses the write: its person or session is forgotten, and nothing of it is kept.
   */
  private async _asSubjectWrite<T>(
    scope: string | undefined,
    scopeId: string,
    write: () => Promise<T>,
    takeBack: (result: T) => Promise<void>,
  ): Promise<T> {
    const guard = this._subjectGuard;
    const owner = this._guardedOwnerOf(scope, scopeId);
    if (guard === undefined || owner === undefined) return write();
    const outcome = await guard(owner, write, takeBack);
    if (outcome.status === 'written') return outcome.result;
    memoryLog.warn('memory.write_refused', { reason: 'forgotten' });
    throw Object.assign(new Error('Memory: the person or session this write is filed under was forgotten; nothing was written'), {
      code: SUBJECT_FORGOTTEN,
    });
  }

  /**
   * The person or session whose conversation key `scopeId` is, when a direct write filed under it goes through the
   * store's subject guard: a guard is installed, the scope is `'conversation'` and the key is a user's or a session's.
   */
  private _guardedOwnerOf(scope: string | undefined, scopeId: string): SuppressionSubject | undefined {
    if (this._subjectGuard === undefined || scope !== CONVERSATION_SCOPE) return undefined;
    const owner = parseConversationScopeKey(scopeId)?.subject;
    if (owner === undefined || owner.kind === 'operator' || typeof owner.id !== 'string' || owner.id === '') return undefined;
    return { kind: owner.kind, id: owner.id };
  }

  /**
   * Writes the source of words that are stored already and filed again ({@link withSourceAgain}). The row is written
   * only while it holds the metadata it was read with, and read again when another write came between.
   *
   * @returns The row, or undefined when it was deleted or given other words meanwhile.
   * @throws When other writes to the row came between each time; the source is not named then.
   */
  private async _nameSourceAgain(row: TraceRow, sourceType: MemorySourceType): Promise<TraceRow | undefined> {
    const { memory_traces: table } = this._brain.tables;
    let current = row;
    for (let attempt = 0; attempt < ROW_WRITE_ATTEMPTS; attempt += 1) {
      const held = parseTraceMetadata(current.metadata);
      const next = withSourceAgain(held, current.tags, sourceType, Date.now());
      if (next === held) return current;
      const metadata = JSON.stringify(next);
      const { changes } = await this._brain.run(
        `UPDATE ${table} SET metadata = ? WHERE brain_id = ? AND id = ? AND metadata = ? AND deleted = 0`,
        [metadata, this._brain.brainId, current.id, current.metadata],
      );
      if (changes > 0) return { ...current, metadata };
      const again = await this._brain.get<TraceRow>(
        `SELECT * FROM ${table} WHERE brain_id = ? AND id = ? AND deleted = 0`,
        [this._brain.brainId, row.id],
      );
      if (again?.content !== row.content) return undefined;
      current = again;
    }
    throw new Error('Memory.remember: these words are stored, and other writes kept changing their row; their source was not recorded. File them again.');
  }

  /** {@link remember}, past the store's subject guard. `made.created` is set once a new trace is stored. */
  private async _remember(content: string, options?: RememberOptions, made?: { created: boolean }): Promise<MemoryTrace> {
    const type = options?.type ?? 'episodic';
    const scope = options?.scope ?? 'user';
    const scopeId = options?.scopeId ?? '';
    const conversation = scope === CONVERSATION_SCOPE;
    if (conversation && !parseConversationScopeKey(scopeId)) {
      throw new TypeError(
        "Memory.remember: a trace of the 'conversation' scope needs a scope id conversationScopeKey() built",
      );
    }
    await this._initPromise;

    const contentHash = await sha256(content);
    const declaredUser = options?.metadata?.turnUserId;
    const turnUserId = typeof declaredUser === 'string' ? declaredUser : '';
    const sourceType = options?.sourceType;
    let existing = options?.keepDuplicates
      ? undefined
      : await this._findExistingTraceByHash(contentHash, type, scope, scopeId, turnUserId, options);
    if (existing && sourceType !== undefined) existing = await this._nameSourceAgain(existing, sourceType);
    if (existing) {
      // The text is stored already; its scope's registry row is written when it is missing.
      if (conversation) await ensureScopeRow(this._brain, this._brain.brainId, scopeId, Date.now(), this._brain.tables);
      return traceOfRow(existing);
    }

    const id = typeof options?.id === 'string' && (options.id !== '' || options.keepDuplicates)
      ? options.id
      : nextTraceId();
    // A conversation trace this facade times is stamped after the last compile read, and counted as not yet stored
    // until its row is in: a compile reads below it meanwhile, so no watermark moves past a trace a compile has not read.
    const fence = conversation ? coordinationOf(this._brain.coordinationToken) : undefined;
    // A trace filed again keeps the time it first had; the caller names it for the next compile to read by id.
    const given = options?.createdAt;
    const named = typeof given === 'number' && Number.isFinite(given);
    const now = named
      ? Math.trunc(given)
      : fence
        ? Math.max(Date.now(), fence.compileReadAt + 1)
        : Date.now();
    // Only a time this facade stamped moves the fence: a named time, even one ahead of the clock (a host whose clock
    // runs ahead), never pushes the next trace this facade stamps past it. A compile reads no trace stamped after its
    // read began, so a trace named ahead waits for a compile that begins after its time.
    if (fence && !named && now > fence.lastConversationStamp) fence.lastConversationStamp = now;
    const tags = options?.tags ?? [];
    const entities = options?.entities ?? [];
    const importance = options?.importance ?? 1.0;
    // The caller's keys go under the facade's own, which win.
    const fields = { ...options?.metadata };
    if (sourceType !== undefined) {
      fields.provenance = { sourceType, sourceTimestamp: now, confidence: 1, verificationCount: 0 };
      fields.policy = defaultTracePolicy(sourceType);
    }
    const metadata = JSON.stringify(buildInitialTraceMetadata(fields, { contentHash, entities, scopeId }));

    // Only a time this facade stamped is held as not yet stored: a named time can lie far below the clock (an import of
    // an old conversation), and the hold is the store's, so it would stop every other scope's compile reading at it.
    // The writer of a named time names the trace for its key's next compile instead.
    const unstored = conversation && !named ? this._holdUnstored(now) : undefined;
    let newRow: NewTraceRow;
    try {
      // Generate embedding if embed function is available.
      const embeddingBlob = await this._embeddingBlobOf(content);

      // Insert into memory_traces: a conversation trace with its scope's registry row.
      newRow = {
        id,
        type,
        scope,
        scopeId,
        content,
        embedding: embeddingBlob,
        strength: importance,
        createdAt: now,
        tags: JSON.stringify(tags),
        metadata,
      };
      if (!conversation) {
        await this._insertTraceRow(this._brain, newRow);
      } else if (this._brain.adapter.capabilities?.has?.('transactions')) {
        const brainId = this._brain.brainId;
        const row = newRow;
        await this._brain.transaction(async (trx) => {
          await ensureScopeRow(trx, brainId, scopeId, now, this._brain.tables);
          await this._insertTraceRow(trx, row);
        });
      } else {
        // No transaction to hold the two: the registry row first, so a failure between them leaves a row with no
        // trace and never a trace with no row.
        await ensureScopeRow(this._brain, this._brain.brainId, scopeId, now, this._brain.tables);
        await this._insertTraceRow(this._brain, newRow);
      }
    } finally {
      // Inside a holder of a PostgreSQL store's write barrier the row is there for other connections only once the
      // holder's transaction has committed: until then the trace still counts as not yet stored, so a compile that
      // reads on another connection reads below it and moves no watermark past it.
      if (unstored && !onBarrierEnd(this._brain.adapter, unstored)) unstored();
    }
    // A delete of the scope that read its traces before this one was stored, and removed the registry row meanwhile,
    // left the trace with no row: the row is written again, which a row already there leaves as it is.
    if (conversation) await ensureScopeRow(this._brain, this._brain.brainId, scopeId, now, this._brain.tables);

    if (made) made.created = true;
    // The full-text entry, the memory-graph node and the vector index entry.
    await this._afterTraceInsert(newRow);

    // Build a MemoryTrace-shaped return value.
    return traceOfRow({
      id,
      type,
      scope,
      content,
      strength: importance,
      created_at: now,
      last_accessed: null,
      retrieval_count: 0,
      tags: JSON.stringify(tags),
      emotions: JSON.stringify({}),
      metadata,
      deleted: 0,
    });
  }

  /**
   * Search for memory traces matching a natural-language query.
   *
   * Uses FTS5 full-text search with the Porter tokenizer, ranked by
   * `strength * abs(fts_rank)`. With the HNSW index active and an embedder,
   * the vector index's candidates and the full-text ones are fused by
   * reciprocal rank. The filters bind both halves: a trace of another type,
   * scope or scope id, weaker than `minStrength` or outside `after` and
   * `before` is never returned, however near its vector.
   *
   * @param query   - Natural-language search query.
   * @param options - Optional filters (limit, type, scope, scopeId, filedBy, minStrength, after, before). With
   *   `filedBy: 'soul'`, no trace a souled agent's mind filed is returned on either half.
   * @returns Ranked array of {@link ScoredTrace} results.
   * A call with no scope and no scope id reads the whole brain, every subject's conversation traces among them: the
   * host's own read of its store. No turn, tool or prompt of a souled agent makes one; pass the scope and a key to read
   * one subject.
   *
   * @throws TypeError when `options.scope` is `'conversation'` and no `scopeId` is given: the conversation scope
   *   holds each subject's memory under a key of its own and is read one key at a time, never as a whole.
   */
  async recall(query: string, options?: RecallOptions): Promise<ScoredTrace[]> {
    assertConversationKeyGiven('recall', options?.scope, options?.scopeId);
    const filedBy: unknown = options?.filedBy;
    if (filedBy !== undefined && filedBy !== 'soul') {
      throw new TypeError("Memory.recall: filedBy reads the soul's side ('soul'), or is left unset to read every trace");
    }
    // The time the recall records its accesses at: the caller's, else the clock's.
    const at = eventTimeOf(options?.at, 'Memory.recall');
    await this._initPromise;

    const ftsQuery = buildNaturalLanguageFtsQuery(query);
    if (!ftsQuery) {
      return [];
    }

    const resolvedPolicy = options?.policy ? resolveMemoryRetrievalPolicy(options.policy) : null;
    const limit = options?.limit ?? resolvedPolicy?.topK ?? 10;
    const candidateLimit = resolvedPolicy
      ? getCandidateLimit(limit, resolvedPolicy.candidateMultiplier)
      : limit;
    const minStrength = options?.minStrength ?? 0;
    const uses = options?.usableFor ?? [];
    // The condition below leaves out the rows that cannot permit a use. A few more can fail the whole check: a source
    // whose word has lapsed, words held back.
    const readLimit = uses.length > 0 ? Math.max(candidateLimit * 3, 50) : candidateLimit;
    const permitted = (row: TraceRow): boolean => {
      if (uses.length === 0) return true;
      const trace = traceOfRow(row);
      return uses.every((use) => canUseFor(trace, use));
    };
    /** The permitted rows of `read`, which reads more until enough pass or it says that none is left. */
    const readOn = async (read: (take: number) => Promise<{ rows: FtsJoinRow[]; more: boolean }>): Promise<FtsJoinRow[]> => {
      for (let take = readLimit; ; take *= 4) {
        const { rows, more } = await read(take);
        const kept = rows.filter(permitted);
        if (kept.length >= candidateLimit || !more || uses.length === 0) return kept;
      }
    };

    // Build WHERE clause fragments: this brain's live traces, then the
    // optional filters. A database can hold several brains and its full-text
    // index spans all of them, so every recall query reads this brain only.
    const conditions: string[] = ['t.brain_id = ?', 't.deleted = 0'];
    const params: unknown[] = [this._brain.brainId];

    if (options?.type) {
      conditions.push('t.type = ?');
      params.push(options.type);
    }
    if (options?.scope) {
      conditions.push('t.scope = ?');
      params.push(options.scope);
    }
    if (options?.scopeId !== undefined) {
      // Equality on the trace's `scope_id` column, which its index serves; never a pattern or a prefix.
      conditions.push('t.scope_id = ?');
      params.push(options.scopeId);
    }
    if (minStrength > 0) {
      conditions.push('t.strength >= ?');
      params.push(minStrength);
    }
    if (options?.after != null) {
      conditions.push('t.created_at > ?');
      params.push(options.after);
    }
    if (options?.before != null) {
      conditions.push('t.created_at < ?');
      params.push(options.before);
    }
    if (filedBy === 'soul') {
      // The soul's side: every trace but the ones a souled agent's mind filed, on each path below.
      const notMind = notFiledByMindCondition(this._brain.features.dialect, 't.metadata');
      conditions.push(notMind.sql);
      params.push(...notMind.params);
    }
    for (const use of uses) {
      const usable = usableForCondition(this._brain.features.dialect, 't.metadata', use);
      conditions.push(usable.sql);
      params.push(...usable.params);
    }

    const filters = conditions.join(' AND ');

    // ── Path A: HNSW + FTS5 hybrid (if sidecar is active) ──
    // Uses HNSW for dense vector candidates, FTS5 for lexical candidates,
    // then merges via reciprocal rank fusion (RRF). This is the fast path
    // when embeddings exist and the sidecar has been built.
    if (this._hnswSidecar?.isActive && this._embed) {
      // Generate query embedding for HNSW vector search.
      let queryEmbedding: number[] = [];
      try {
        queryEmbedding = await this._embed(query);
      } catch {
        // Embedding failed — fall through to FTS5-only path.
      }

      // The vector index holds the facade's own traces of this brain, whatever their type, scope, scope id, strength or
      // age, so its candidates pass the recall's filters, this brain's id first, before they rank.
      const sidecar = this._hnswSidecar;
      let answered = false;
      const vectorRows = queryEmbedding.length === 0 ? [] : await readOn(async (take) => {
        const ids = sidecar.query(queryEmbedding, take).map((candidate) => candidate.id);
        if (ids.length === 0) return { rows: [], more: false };
        answered = true;
        const found = await this._brain.all<FtsJoinRow>(
          `SELECT t.*, 0.0 as rank FROM ${this._brain.tables.memory_traces} t
           WHERE ${filters} AND t.id IN (${ids.map(() => '?').join(',')})`,
          [...params, ...ids],
        );
        const byId = new Map(found.map((row) => [row.id, row]));
        return {
          rows: ids.flatMap((id) => byId.get(id) ?? []),
          more: ids.length >= take && take * 4 <= MAX_VECTOR_CANDIDATES,
        };
      });

      // If HNSW returned candidates, merge with FTS5 via RRF.
      if (answered) {
        // Get FTS candidates. Every placeholder is `?`: the adapter sends a
        // statement that holds a `$n` as written, so a rank left on its
        // default `$1` would leave the other `?` unbound on Postgres. There
        // the rank reads the query text through its own `?`; on SQLite it
        // reads the match and binds nothing. The index keeps its own name in
        // the join: FTS4's rank, offsets(memory_traces_fts), takes the
        // table's hidden column, which carries the table's name and no alias.
        const { fts: ftsHelper } = this._brain.features;
        const rankA = ftsHelper.rankExpression(this._brain.tables.memory_traces_fts, '?');
        const rankBindingsA = bindingsFor(rankA, ftsQuery);
        const ftsSql = `
          SELECT t.*, ${rankA} as rank
          FROM ${ftsHelper.joinClause(this._brain.tables.memory_traces, 't', this._brain.tables.memory_traces_fts, this._brain.tables.memory_traces_fts)}
          WHERE ${ftsHelper.matchClause(this._brain.tables.memory_traces_fts, '?')}
          AND ${filters}
          ORDER BY abs(${rankA}) DESC
          LIMIT ?
        `;
        let ftsRows: FtsJoinRow[] = [];
        try {
          ftsRows = await readOn(async (take) => {
            const rows = await this._brain.all<FtsJoinRow>(
              ftsSql,
              [...rankBindingsA, ftsQuery, ...params, ...rankBindingsA, take],
            );
            return { rows, more: rows.length >= take };
          });
        } catch (error) {
          if (!isFtsUnavailableError(error, this._brain.tables.memory_traces_fts)) {
            throw error;
          }
        }

        const rowById = new Map([...vectorRows, ...ftsRows].map(r => [r.id, r]));
        const candidateIds = [...rowById.keys()];

        // Each half's ranks count the candidates that passed.
        const hnswRank = new Map(vectorRows.map((r, i) => [r.id, i + 1]));
        const ftsRank = new Map(ftsRows.map((r, i) => [r.id, i + 1]));
        const rrfK = 60; // Standard RRF constant.

        // Compute RRF score for each candidate that passed.
        const scored: { id: string; rrfScore: number }[] = [];
        for (const id of candidateIds) {
          const denseRank = hnswRank.get(id) ?? 10000;
          const lexRank = ftsRank.get(id) ?? 10000;
          const rrfScore = 1 / (rrfK + denseRank) + 1 / (rrfK + lexRank);
          scored.push({ id, rrfScore });
        }

        // Sort by RRF score descending, take top limit.
        scored.sort((a, b) => b.rrfScore - a.rrfScore);
        const top = scored.slice(0, candidateLimit);

        // With no candidate left, the full-text path below answers.
        if (top.length > 0) {
          const topRows = top
            .map(s => rowById.get(s.id))
            .filter((row): row is FtsJoinRow => row !== undefined);
          const updatedRows = await this._applyRecallAccessUpdates(topRows, permitted, at);
          const rrfMap = new Map(top.map(s => [s.id, s.rrfScore]));

          const results = updatedRows.map((row) => ({
            trace: traceOfRow(row),
            score: rrfMap.get(row.id) ?? 0,
          })).sort((a, b) => b.score - a.score);

          if (!resolvedPolicy) {
            return results.slice(0, limit);
          }

          const confidence = evaluateRetrievalConfidence(
            results.map((row) => ({
              relevanceScore: standaloneRecallConfidence(row.score),
            })),
            { adaptive: resolvedPolicy.adaptive, minScore: resolvedPolicy.minScore },
          );

          return confidence.suppressResults ? [] : results.slice(0, limit);
        }
      }
    }

    // ── Path B: FTS-only (fallback when HNSW is inactive) ──
    // This is the original behavior — pure text search ranked by
    // strength * abs(fts_rank). Works without any embeddings. The rank binds
    // the query text as in path A: through its own `?` on Postgres, not at
    // all on SQLite; and the index keeps its own name in the join, as there.
    const { fts: ftsB } = this._brain.features;
    const rankB = ftsB.rankExpression(this._brain.tables.memory_traces_fts, '?');
    const rankBindingsB = bindingsFor(rankB, ftsQuery);
    const sql = `
      SELECT t.*, ${rankB} as rank
      FROM ${ftsB.joinClause(this._brain.tables.memory_traces, 't', this._brain.tables.memory_traces_fts, this._brain.tables.memory_traces_fts)}
      WHERE ${ftsB.matchClause(this._brain.tables.memory_traces_fts, '?')}
      AND ${filters}
      ORDER BY (t.strength * abs(${rankB})) DESC
      LIMIT ?
    `;

    const kept = await readOn(async (take) => {
      let rows: FtsJoinRow[];
      try {
        rows = await this._brain.all<FtsJoinRow>(
          sql,
          [...rankBindingsB, ftsQuery, ...params, ...rankBindingsB, take],
        );
      } catch (error) {
        if (!isFtsUnavailableError(error, this._brain.tables.memory_traces_fts)) {
          throw error;
        }
        rows = await this._recallWithoutFts(query, filters, params, take);
      }
      return { rows, more: rows.length >= take };
    });

    const updatedRows = await this._applyRecallAccessUpdates(kept.slice(0, candidateLimit), permitted, at);

    const results = updatedRows.map((row) => ({
      trace: traceOfRow(row),
      score: row.strength * Math.abs(row.rank),
    }));

    if (!resolvedPolicy) {
      return results.slice(0, limit);
    }

    const confidence = evaluateRetrievalConfidence(
      results.map((row) => ({
        relevanceScore: standaloneRecallConfidence(row.score),
      })),
      { adaptive: resolvedPolicy.adaptive, minScore: resolvedPolicy.minScore },
    );

    return confidence.suppressResults ? [] : results.slice(0, limit);
  }

  /**
   * Soft-delete a memory trace by setting `deleted = 1`.
   *
   * The trace remains in the database for audit/recovery purposes but is
   * excluded from all recall queries and health reports. Its knowledge-graph
   * copy goes ({@link deleteGraphCopies}), so its words do not stay in the
   * graph.
   *
   * @param traceId - The ID of the trace to forget.
   */
  async forget(traceId: string): Promise<void> {
    await this._initPromise;

    await softDeleteTraceRow(this._brain, traceId);
    await this.deleteGraphCopies([traceId]);
  }

  /**
   * Deletes the knowledge-graph copies of the given traces and leaves the traces: the episodic record a memory
   * manager on this facade's Brain writes of each trace it stores (`SqlKnowledgeGraph.recordMemory`). A soft delete
   * calls it ({@link forget}, and the memory tools' `memory_delete` and `memory_merge`), so a deleted trace's words do
   * not stay in the graph; a trace a revert brings back needs no copy, since no recall reads one. Best-effort: a graph
   * that cannot be reached leaves its copies, which a later delete by trace id or by scope finds.
   *
   * @returns How many copies it deleted.
   */
  async deleteGraphCopies(traceIds: readonly string[]): Promise<number> {
    await this._initPromise;
    const ids = [...new Set(traceIds)];
    if (ids.length === 0) return 0;
    try {
      return await this._knowledgeGraph.deleteMemories({ traceIds: ids });
    } catch {
      return 0;
    }
  }

  /** The id of the brain this facade reads and writes; a ledger row names it for the writes it records. */
  get brainId(): string {
    return this._brain.brainId;
  }

  /** The prefix of this facade's Brain tables ('' for none). @internal */
  get tablePrefix(): string {
    return this._brain.tablePrefix;
  }

  /**
   * Deletes every trace of one scope for good: the rows, their memory-graph nodes and knowledge-graph copies, and
   * the full-text index entries. With `turnUserId`, only the scope's traces whose metadata names that user, as the
   * second user a memory write on another user's session records, or among the contributors of a summary the
   * rolling-summary sink filed. Account deletion calls it. A whole `'conversation'` scope loses its row of
   * `memory_scopes` with its traces; a delete of one user's traces in it (`turnUserId`) keeps the row, and so does a
   * scope that still holds a wiki page (`memory_pages`): this call deletes no page row, and the registry goes on
   * naming the scope until its pages are deleted and the call is made again. A document chunk one of the scope's
   * traces was filed from lets go of it and keeps its text: to delete those chunks too, delete the scope's traces
   * first with {@link deleteTraces} and `documentChunks: 'delete'` ({@link tracesStoredBefore} lists them).
   *
   * It reads the rows by their `scope_id` column, after filing the brain's rows that hold `''` there while their
   * metadata names a scope id: a release older than the column writes those, to a Brain this facade holds open too.
   *
   * @throws TypeError when `scopeId` is empty, so a caller's missing id never deletes every trace filed under no scope
   *   id, or when `turnUserId` is given and is not a non-empty string.
   * @throws When the knowledge graph cannot delete the copies: of the traces, before any row is deleted; of the scope,
   *   once the traces are deleted, so a second call finds the copies alone.
   */
  async deleteScope(scope: string, scopeId: string, options: { turnUserId?: string } = {}): Promise<{ deleted: number }> {
    if (typeof scopeId !== 'string' || scopeId === '') {
      throw new TypeError('Memory.deleteScope: scopeId must be a non-empty string');
    }
    const only = options.turnUserId;
    if (only !== undefined && (typeof only !== 'string' || only === '')) {
      throw new TypeError('Memory.deleteScope: turnUserId must be a non-empty string');
    }
    await this._initPromise;
    // A conversation scope is deleted after a compile of it that is running, and a compile that comes after waits for
    // the delete: no page is written from traces the delete took.
    if (scope === CONVERSATION_SCOPE) return this._oneScopeChangeAtATime(scopeId, () => this._deleteScope(scope, scopeId, only));
    return this._deleteScope(scope, scopeId, only);
  }

  /** {@link deleteScope}, its arguments checked. */
  private async _deleteScope(scope: string, scopeId: string, only: string | undefined): Promise<{ deleted: number }> {
    await fillScopeIds(this._brain.adapter, this._brain.brainId, this._brain.tables);
    const rows = await this._brain.all<{ id: string; metadata: string | null }>(
      `SELECT id, metadata FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND scope = ? AND scope_id = ?`,
      [this._brain.brainId, scope, scopeId],
    );
    const ids = rows
      .filter((row) => only === undefined || traceNamesUser(row.metadata, only))
      .map((row) => row.id);
    const result = await this.deleteTraces(ids);
    // The per-trace deletes above took each trace's own copy. A copy filed under the scope whose trace is gone holds
    // the trace's words with no row to find them by: a graph that cannot delete it fails the call.
    if (only === undefined) {
      if ((await deleteScopeReminders(this._brain, scope, scopeId)) > 0) this._erasureOwed.deletes += 1;
      await this._knowledgeGraph.deleteMemories({ scopes: [{ scope, scopeId }] });
    }
    // The scope's registry row goes last, so a call that failed above is made again and finds it. A scope that still
    // holds a wiki page keeps its row, so whoever walks the registry still finds the page; the row goes with the call
    // made once the pages are deleted. A trace stored under the scope after the rows above were read keeps the row too.
    if (only === undefined && scope === CONVERSATION_SCOPE) await this._dropScopeRowIfEmpty(scopeId);
    return result;
  }

  /**
   * Removes a conversation scope's registry row when the scope holds no trace and no wiki page, and leaves it
   * otherwise: one statement, so a trace or a page stored meanwhile keeps the row.
   */
  private async _dropScopeRowIfEmpty(scopeId: string): Promise<void> {
    await this._brain.run(
      `DELETE FROM ${this._brain.tables.memory_scopes}
        WHERE brain_id = ? AND scope = ? AND scope_id = ?
          AND NOT EXISTS (
            SELECT 1 FROM ${this._brain.tables.memory_pages} p
             WHERE p.brain_id = ${this._brain.tables.memory_scopes}.brain_id AND p.scope = ${this._brain.tables.memory_scopes}.scope AND p.scope_id = ${this._brain.tables.memory_scopes}.scope_id)
          AND NOT EXISTS (
            SELECT 1 FROM ${this._brain.tables.memory_traces} t
             WHERE t.brain_id = ${this._brain.tables.memory_scopes}.brain_id AND t.scope = ${this._brain.tables.memory_scopes}.scope AND t.scope_id = ${this._brain.tables.memory_scopes}.scope_id)`,
      [this._brain.brainId, CONVERSATION_SCOPE, scopeId],
    );
  }

  /**
   * Deletes the given traces for good, as {@link deleteScope} does for a scope. The rows that name a trace go first,
   * as the Brain's foreign keys require: its `retrieval_feedback` rows are deleted, and a `document_chunks` row it was
   * filed from lets go of it and keeps its text. Each trace's memory-graph node goes with its edges, whichever facade
   * on the Brain wrote them, a relation a host made to the node ({@link addRelation}) included. Each trace's
   * knowledge-graph copy goes before its row. Unknown ids are skipped.
   *
   * With `documentChunks: 'delete'` the document chunks the traces were filed from are deleted with their text, the
   * pictures of those chunks, and each document left with no chunk: a person's deletion and the retention sweep pass
   * it. On an adapter with transactions those deletes share one, so a failure among them deletes none and a later call
   * finds them again.
   *
   * A delete only marks a trace's vector in the vector index, which keeps the numbers in its files until it is
   * written again: {@link rebuildVectorIndex} writes it from the traces that are left. Called by work that holds a
   * PostgreSQL store's write barrier while a step of the index is queued, the marks are made once that holder's
   * transaction has ended, and the rewrite is owed from the call on.
   *
   * @returns How many trace rows it deleted, so a call made again counts none.
   * @throws When the knowledge graph cannot delete the copies: no row is deleted, so a later call deletes them.
   */
  async deleteTraces(
    traceIds: readonly string[],
    options: { documentChunks?: 'delete' } = {},
  ): Promise<{ deleted: number }> {
    await this._initPromise;
    const ids = [...new Set(traceIds)];
    if (ids.length === 0) return { deleted: 0 };
    // A trace's knowledge-graph copy holds its full text, and once the row is gone nothing finds the copy again: the
    // copies go first, and a failure fails the call with every row kept, so a later call deletes them.
    await this._knowledgeGraph.deleteMemories({ traceIds: ids });
    // The chunks go while their rows still name the traces: once a trace is gone its chunk names nothing.
    if (options.documentChunks === 'delete') await this._deleteDocumentChunksOf(ids);
    const deleted = await deleteTraceRows(this._brain, this._brain.brainId, ids, this._brain.tables);
    if (deleted > 0) this._erasureOwed.deletes += 1;
    for (const id of ids) {
      try {
        await this._memoryGraph.removeNode(id);
      } catch {
        // A node whose delete fails stays, holding no words of the trace; its trace is gone.
      }
    }
    // After a rewrite already running, so the index it writes does not keep the vectors as live.
    const sidecar = this._hnswSidecar;
    if (sidecar) {
      const remove = () =>
        this._onVectorIndex(async () => {
          for (const id of ids) sidecar.remove(id);
          // After a rewrite already running: that rewrite may have written these vectors, so the next one is owed.
          if (deleted > 0) this._erasureOwed.vectorIndex = true;
        });
      // Inside a holder of a PostgreSQL store's write barrier, with a step of the index queued before it, the removal
      // runs once the holder's transaction has ended: the index's steps run one after another, and a rewrite queued
      // before this one reads on the store's pool, so a holder that waited for the removal while keeping its connection
      // would wait for a rewrite that waits for that connection. The rewrite is owed from now on, so a rewrite that
      // runs meanwhile does not clear the debt. With no step queued, the removal runs first and is waited for.
      const inHolder = heldBarrier(this._brain.adapter) !== undefined;
      if (inHolder && !this.vectorIndexIdle()) {
        if (deleted > 0) this._erasureOwed.vectorIndex = true;
        const deferred = onBarrierEnd(this._brain.adapter, () => {
          remove().catch((error: unknown) => {
            memoryLog.warn('memory.vector_index_unfinished', errorFields(error));
          });
        });
        if (!deferred) await remove();
      } else {
        await remove();
      }
    }
    // Postgres keeps the index in each row's own column, which went with the row. On SQLite the index keeps the words
    // of a deleted row until it is rebuilt: a rebuild that fails stays owed, for finishFullTextIndex().
    if (this._brain.features.dialect.name !== 'postgres') await this._rebuildFullText().catch(() => undefined);
    return { deleted };
  }

  /**
   * Rebuilds the full-text index from the rows that are left, and records the deletes it covers. A database that holds
   * no full-text index has nothing to rebuild.
   *
   * @throws What the rebuild throws; the deletes before it stay owed.
   */
  private async _rebuildFullText(): Promise<void> {
    // The deletes made before the rebuild starts are the ones it leaves no word of.
    const before = this._erasureOwed.deletes;
    try {
      const rebuild = this._brain.fullTextRebuild();
      await this._brain.run(rebuild.sql, rebuild.params);
    } catch (error) {
      if (!isFtsUnavailableError(error, this._brain.tables.memory_traces_fts)) throw error;
    }
    this._erasureOwed.fullTextRebuilt = Math.max(this._erasureOwed.fullTextRebuilt, before);
  }

  /**
   * Rebuilds the full-text index when a delete for good could not: until a rebuild succeeds, the index keeps the words
   * of the rows deleted. Nothing owed, nothing runs; PostgreSQL keeps the index in each row, which goes with the row.
   * A person's deletion calls it once its deletes are done, and {@link finishErasure} calls it too.
   *
   * @returns `'rebuilt'`, or `'not owed'`.
   * @throws What the rebuild throws; it stays owed.
   */
  async finishFullTextIndex(): Promise<{ fullText: 'rebuilt' | 'not owed' }> {
    await this._initPromise;
    if (this._brain.features.dialect.name === 'postgres' || this._erasureOwed.deletes <= this._erasureOwed.fullTextRebuilt) {
      return { fullText: 'not owed' };
    }
    await this._rebuildFullText();
    return { fullText: 'rebuilt' };
  }

  /**
   * The ids of one scope's traces stored before a time, live or soft-deleted, a wiki page's chunks left out: a chunk
   * follows its page, never its own age. A person's deletion lists every trace of theirs with it (a bound past any
   * time a trace was stored), and a retention sweep the traces that expired. Like {@link deleteScope}, it first files
   * the brain's rows that hold `''` as their scope id while their metadata names one.
   *
   * @param beforeMs - Exclusive upper bound on a trace's time (Unix ms): `created_at`, the time it was stored, or the
   *   time its writer named with `remember({ createdAt })`.
   * @throws TypeError when `scopeId` is empty.
   */
  async tracesStoredBefore(scope: string, scopeId: string, beforeMs: number): Promise<string[]> {
    if (typeof scopeId !== 'string' || scopeId === '') {
      throw new TypeError('Memory.tracesStoredBefore: scopeId must be a non-empty string');
    }
    await this._initPromise;
    await fillScopeIds(this._brain.adapter, this._brain.brainId, this._brain.tables);
    const rows = await this._brain.all<{ id: string; tags: string }>(
      `SELECT id, tags FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND scope = ? AND scope_id = ? AND created_at < ?`,
      [this._brain.brainId, scope, scopeId, beforeMs],
    );
    return rows.filter((row) => !isPageChunkTags(row.tags)).map((row) => row.id);
  }

  /**
   * Which of the given ids are live traces of one scope, a wiki page's chunks left out: a chunk is not a statement a
   * person made. A correction checks with it that every trace it names is the person's own before it changes anything.
   * The scope id is matched by equality, 400 ids a statement.
   *
   * @returns The ids found, each once, in no set order.
   * @throws TypeError when `scopeId` is empty.
   */
  async liveTraceIdsOf(scope: string, scopeId: string, traceIds: readonly string[]): Promise<string[]> {
    if (typeof scopeId !== 'string' || scopeId === '') {
      throw new TypeError('Memory.liveTraceIdsOf: scopeId must be a non-empty string');
    }
    await this._initPromise;
    const ids = [...new Set(traceIds)];
    const found: string[] = [];
    for (let offset = 0; offset < ids.length; offset += 400) {
      const slice = ids.slice(offset, offset + 400);
      const rows = await this._brain.all<{ id: string; tags: string }>(
        `SELECT id, tags FROM ${this._brain.tables.memory_traces}
          WHERE brain_id = ? AND scope = ? AND scope_id = ? AND deleted = 0 AND id IN (${slice.map(() => '?').join(', ')})`,
        [this._brain.brainId, scope, scopeId, ...slice],
      );
      for (const row of rows) if (!isPageChunkTags(row.tags)) found.push(row.id);
    }
    return found;
  }

  /**
   * The rows this facade's Brain holds of the given ids, live or soft-deleted, each with its scope, its scope id,
   * whether it is soft-deleted and whether it is a wiki page's chunk; an id with no row is left out. A correction made
   * again owns by it a trace it named that a delete left soft-deleted under the person's key, and the tombstones'
   * re-application finds by it the deleted traces a restore brought back. 400 ids a statement.
   *
   * @internal
   */
  async storedTracesAmong(
    traceIds: readonly string[],
  ): Promise<Array<{ id: string; scope: string; scopeId: string; deleted: boolean; chunk: boolean }>> {
    await this._initPromise;
    return readStoredTraceRefs(this._brain, traceIds);
  }

  /**
   * Deletes the document chunks the given traces were filed from, with their text, the pictures of those chunks and
   * each document left with no chunk, as {@link deleteTraces} does with `documentChunks: 'delete'`. A souled agent's
   * deletion calls it before its mind deletes the traces' rows: a chunk is found by the row it was filed into, and a
   * row deleted for good lets go of its chunk.
   *
   * @internal
   */
  async deleteDocumentChunksOf(traceIds: readonly string[]): Promise<void> {
    await this._initPromise;
    const ids = [...new Set(traceIds)];
    if (ids.length === 0) return;
    await this._deleteDocumentChunksOf(ids);
  }

  /**
   * Deletes what this facade's graphs keep of the given traces by their ids, and leaves the traces' rows: each trace's
   * knowledge-graph copy, with its text, and its memory-graph node with the node's edges, as {@link deleteTraces} does
   * around a trace's row. A souled agent's deletion calls it before its mind deletes the traces' rows: once a row is
   * gone, nothing finds the trace's copy or node by its id again.
   *
   * @throws When the knowledge graph cannot delete the copies: no row has been deleted, so the deletion made again finds
   *   the traces.
   * @internal
   */
  async deleteGraphRecordsOf(traceIds: readonly string[]): Promise<void> {
    await this._initPromise;
    const ids = [...new Set(traceIds)];
    if (ids.length === 0) return;
    await this._knowledgeGraph.deleteMemories({ traceIds: ids });
    for (const id of ids) {
      try {
        await this._memoryGraph.removeNode(id);
      } catch {
        // As in deleteTraces: a node whose delete fails stays, holding no words of the trace, and its delete is tried
        // again there.
      }
    }
  }

  /**
   * Records that rows of this facade's Brain were deleted for good by another writer in this process (a souled
   * agent's mind, whose manager deletes the rows itself), or may have been by one that failed part way, as each of
   * this facade's own deletes is recorded: the write-ahead log is owed a checkpoint, the full-text index on SQLite a
   * rebuild, and the vector index a rewrite, which a person's deletion runs and {@link finishErasure} runs again where
   * one failed.
   *
   * @internal
   */
  markErasureOwed(): void {
    this._erasureOwed.deletes += 1;
    if (this._hnswSidecar) this._erasureOwed.vectorIndex = true;
  }

  /**
   * Deletes the document chunks the given traces were filed from, with their text: first the pictures of those
   * chunks, as the foreign key of `document_images` on `document_chunks` requires, then the chunks, 400 ids a
   * statement. A document left with no chunk is deleted with the pictures filed under it; a document that still has
   * a chunk stays. On an adapter with transactions every delete shares one: a step that fails rolls back the ones
   * before it, so a later call finds the chunks by their traces again, and the document by its chunks.
   */
  private async _deleteDocumentChunksOf(traceIds: readonly string[]): Promise<void> {
    const brainId = this._brain.brainId;
    const deletes = async (trx: Pick<StorageAdapter, 'all' | 'get' | 'run'>): Promise<void> => {
      const documentIds = new Set<string>();
      const chunkIds: string[] = [];
      for (let offset = 0; offset < traceIds.length; offset += 400) {
        const slice = traceIds.slice(offset, offset + 400);
        const chunks = await trx.all<{ id: string; document_id: string }>(
          `SELECT id, document_id FROM ${this._brain.tables.document_chunks} WHERE brain_id = ? AND trace_id IN (${slice.map(() => '?').join(', ')})`,
          [brainId, ...slice],
        );
        for (const chunk of chunks) {
          chunkIds.push(chunk.id);
          documentIds.add(chunk.document_id);
        }
      }
      for (let offset = 0; offset < chunkIds.length; offset += 400) {
        const slice = chunkIds.slice(offset, offset + 400);
        const placeholders = slice.map(() => '?').join(', ');
        const params = [brainId, ...slice];
        await trx.run(`DELETE FROM ${this._brain.tables.document_images} WHERE brain_id = ? AND chunk_id IN (${placeholders})`, params);
        await trx.run(`DELETE FROM ${this._brain.tables.document_chunks} WHERE brain_id = ? AND id IN (${placeholders})`, params);
      }
      for (const documentId of documentIds) {
        const left = await trx.get<{ n: number | string }>(
          `SELECT count(*) AS n FROM ${this._brain.tables.document_chunks} WHERE brain_id = ? AND document_id = ?`,
          [brainId, documentId],
        );
        if (Number(left?.n ?? 0) > 0) continue;
        await trx.run(`DELETE FROM ${this._brain.tables.document_images} WHERE brain_id = ? AND document_id = ?`, [brainId, documentId]);
        await trx.run(`DELETE FROM ${this._brain.tables.documents} WHERE brain_id = ? AND id = ?`, [brainId, documentId]);
      }
    };
    if (this._brain.adapter.capabilities?.has?.('transactions') === true) await this._brain.transaction(deletes);
    else await deletes(this._brain);
  }

  /**
   * Deletes for good every trace whose metadata names the user as a speaker or contributor, under any scope and under none, live
   * or soft-deleted, with the document chunks those traces were filed from ({@link deleteTraces} with
   * `documentChunks: 'delete'`). A person's deletion calls it for what they said on someone else's session.
   *
   * @returns How many trace rows it deleted.
   * @throws TypeError when `userId` is not a non-empty string.
   */
  async deleteTracesNamingUser(userId: string): Promise<{ deleted: number }> {
    if (typeof userId !== 'string' || userId === '') {
      throw new TypeError('Memory.deleteTracesNamingUser: userId must be a non-empty string');
    }
    return this.deleteTraces(
      (await this.tracesNamingUser(userId)).map((trace) => trace.id),
      { documentChunks: 'delete' },
    );
  }

  /**
   * Every trace whose metadata names the user as a speaker or contributor, under any scope and under none, live or soft-deleted,
   * each with the scope and the scope id it is filed under (`''` for none). A person's deletion reads them first, to
   * find the pages of another person's conversation that were compiled from them.
   *
   * @throws TypeError when `userId` is not a non-empty string.
   */
  async tracesNamingUser(userId: string): Promise<Array<{ id: string; scope: string; scopeId: string }>> {
    if (typeof userId !== 'string' || userId === '') {
      throw new TypeError('Memory.tracesNamingUser: userId must be a non-empty string');
    }
    await this._initPromise;
    const rows = await this._brain.all<{ id: string; scope: string; scope_id: string | null }>(
      `SELECT id, scope, scope_id FROM ${this._brain.tables.memory_traces}
        WHERE brain_id = ? AND (CAST(${this._brain.features.dialect.jsonExtract('metadata', '$.turnUserId')} AS TEXT) = ?
          OR id IN (SELECT trace_id FROM (${traceContributors(this._brain)}) contributors WHERE user_id = ?))`,
      [this._brain.brainId, userId, this._brain.brainId, userId],
    );
    return rows.map((row) => ({ id: row.id, scope: row.scope, scopeId: row.scope_id ?? '' }));
  }

  /**
   * The wiki pages of users' and sessions' conversation keys whose sources name one of `traceIds`, each once, with its
   * key, its id and every source it lists. A page is found by the ids its text lists, whether or not the store still
   * holds those traces: a page a compile wrote from a trace after the trace was deleted is found by the trace's id as
   * long as the page is stored. A page whose text does not parse lists no source and is not returned. 100 ids a
   * statement; over 200 ids, every page is read once instead.
   *
   * The ids are matched as the page's front matter parses, whatever their spelling: a page is read when its text holds
   * an id as it is, and also when its text holds a backslash (a double-quoted YAML escape), a `!!` or `!<` tag, or a
   * `%TAG` directive, the spellings in which an id's text need not appear.
   *
   * @internal
   */
  async pagesCitingTraces(
    traceIds: readonly string[],
  ): Promise<Array<{ scopeId: string; pageId: string; sources: string[] }>> {
    await this._initPromise;
    const ids = [...new Set(traceIds.filter((id) => typeof id === 'string' && id !== ''))];
    const wanted = new Set(ids);
    const found = new Map<string, { scopeId: string; pageId: string; sources: string[] }>();
    /** A LIKE pattern that matches the id as it is: its wildcards and the escape character escaped. */
    const contains = (id: string): string => `%${id.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    /** Texts in which an id can be spelled without its own characters: an escape, a tag, a tag directive. */
    const respelled = ['%\\\\%', '%!!%', '%!<%', '%\\%TAG%'];
    const read = (rows: ReadonlyArray<{ scope_id: string; page_id: string; content: string }>): void => {
      for (const row of rows) {
        const owner = parseConversationScopeKey(row.scope_id)?.subject;
        if (owner === undefined || owner.kind === 'operator') continue;
        const sources = sourcesOfPage(row.page_id, row.content);
        if (!sources.some((id) => wanted.has(id))) continue;
        found.set(`${row.scope_id}\u0000${row.page_id}`, { scopeId: row.scope_id, pageId: row.page_id, sources });
      }
    };
    const { memory_pages: table } = this._brain.tables;
    if (ids.length > 200) {
      // Past two statements, matching every id against every page costs more than reading each page once.
      for (let last = { scope_id: '', page_id: '' }; ; ) {
        const rows = await this._brain.all<{ scope_id: string; page_id: string; content: string }>(
          `SELECT scope_id, page_id, content FROM ${table}
            WHERE brain_id = ? AND scope = ? AND (scope_id > ? OR (scope_id = ? AND page_id > ?))
            ORDER BY scope_id, page_id LIMIT 500`,
          [this._brain.brainId, CONVERSATION_SCOPE, last.scope_id, last.scope_id, last.page_id],
        );
        read(rows);
        if (rows.length < 500) return [...found.values()];
        last = rows[rows.length - 1]!;
      }
    }
    for (let offset = 0; offset < ids.length; offset += 100) {
      const slice = ids.slice(offset, offset + 100);
      const patterns = [...slice.map(contains), ...(offset === 0 ? respelled : [])];
      read(await this._brain.all<{ scope_id: string; page_id: string; content: string }>(
        `SELECT scope_id, page_id, content FROM ${table}
          WHERE brain_id = ? AND scope = ? AND (${patterns.map(() => "content LIKE ? ESCAPE '\\'").join(' OR ')})`,
        [this._brain.brainId, CONVERSATION_SCOPE, ...patterns],
      ));
    }
    return [...found.values()];
  }

  /**
   * Deletes one wiki page row of a user's or a session's conversation key, with its chunks, while it lists a trace the
   * store no longer holds (live or marked deleted counts as held), or its text does not parse. The row is read in the
   * scope's turn and the page's, as {@link deletePageRows} takes them: a page another compile of the scope wrote meanwhile
   * from traces the store holds is kept.
   *
   * @returns Whether the page was deleted.
   * @throws TypeError when `scopeId` is not the conversation key of a user or of a session.
   * @throws InvalidWikiPageIdError for a refused page id.
   * @internal
   */
  async deletePageListingGoneTraces(scopeId: string, pageId: string): Promise<boolean> {
    assertPageOwnerKey(scopeId);
    assertWikiPageId(pageId);
    await this._initPromise;
    return this._oneScopeChangeAtATime(scopeId, () =>
      this._onePageWriteAtATime(scopeId, async () => {
        const row = await this._readPageRecord(scopeId, pageId);
        if (!row) return false;
        let sources: readonly string[] | undefined;
        try {
          sources = parsePage(pageId, row.content).sources;
        } catch {
          sources = undefined;
        }
        if (sources !== undefined) {
          const listed = [...new Set(sources)];
          const held = new Set((await readStoredTraceRefs(this._brain, listed)).map((ref) => ref.id));
          if (listed.every((id) => held.has(id))) return false;
        }
        return (await this._deletePageRows(scopeId, pageId)).pages > 0;
      }),
    );
  }

  /**
   * Resolves once every compile, scope delete and page delete of one conversation scope that this store's facades in
   * this process started before the call has settled. A person's deletion waits with it for a compile of another
   * person's conversation that read what the person said before it was deleted, and then deletes the page that compile
   * wrote. Writers in other processes are not waited for.
   */
  async waitForScopeChanges(scopeId: string): Promise<void> {
    await this._initPromise;
    await this._oneScopeChangeAtATime(scopeId, async () => undefined);
  }

  /**
   * Writes the vector index again from the live traces that are left, or removes its files when none is left. A
   * delete only marks a vector in the index, so the numbers of a deleted trace stay in the index files until this
   * runs: call it after deleting for good.
   *
   * It runs after the vector index's other work and reads the traces inside its own step: a trace deleted while an
   * earlier rewrite runs is not written back by this one, and a trace remembered while it runs is indexed after it.
   *
   * It also clears the copy the other mode left, since it holds the vectors and ids of traces as they were then: with
   * `persistHnswInAdapter`, this Brain's index files beside a SQLite store (found through the adapter when the store
   * was opened on one); without it, a snapshot an open with `persistHnswInAdapter` left in the adapter.
   *
   * @returns How many vectors the index holds afterwards: 0 for a store with no file path, and where `hnswlib-node`
   *   is not installed (no index file is written there).
   * @throws When an index file cannot be removed, or when the rebuilt index did not save.
   */
  async rebuildVectorIndex(): Promise<{ vectors: number }> {
    await this._initPromise;
    const sidecar = this._hnswSidecar;
    if (!sidecar) {
      await this._clearSnapshotsNotRewritten(false);
      return { vectors: 0 };
    }
    return this._onVectorIndex(async () => {
      const written = await sidecar.rewrite(() => this._ownEmbeddedTraces());
      this._vectorRepairOwed = false;
      await this._clearSnapshotsNotRewritten(true);
      this._erasureOwed.vectorIndex = false;
      return written;
    });
  }

  /**
   * Clears the index copies a rewrite of this store's own index does not reach: the SQL snapshot when the index is kept
   * in files or no index is open, and this Brain's index files beside a file-backed store when it is kept in the
   * adapter. Each copy may hold the vectors and ids of traces as they were when another open wrote it, so the deletes
   * made so far count as erased from it only once it is cleared.
   *
   * @param rewritten - Whether this store's own index was just written again.
   * @throws When a copy cannot be cleared; the copies cleared before it count as erased.
   */
  private async _clearSnapshotsNotRewritten(rewritten: boolean): Promise<void> {
    const deletes = this._erasureOwed.deletes;
    // Cleared on every rebuild, not only after this open's deletes: a retry after a reopen has no delete to count.
    if (!this._config.persistHnswInAdapter || !rewritten) {
      await (await this._sqlHnswStorage()).clearIfPresent();
      this._erasureOwed.snapshotErased = deletes;
    }
    if (this._config.persistHnswInAdapter) {
      await this._removeFileHnswSnapshot();
      this._erasureOwed.fileSnapshotErased = deletes;
    }
  }

  /**
   * Removes this Brain's index file and label map beside a file-backed store when the index is kept in the adapter
   * (`persistHnswInAdapter`). No reader in that mode opens them, and an erasure must not leave the vectors and ids they
   * hold. The directory-wide files an older version wrote stay, as they stay in file mode, for the other Brains that
   * may read them.
   *
   * @returns Whether a file was removed.
   */
  private async _removeFileHnswSnapshot(): Promise<boolean> {
    if (!this._config.persistHnswInAdapter) return false;
    const sqlitePath = this._config.path ?? await this._adapterDatabaseFile();
    if (!sqlitePath || sqlitePath === ':memory:') return false;
    const { removeHnswFiles } = await import('../../retrieval/store/HnswSidecar.js');
    return removeHnswFiles({ sqlitePath, brainId: this._brain.brainId, tablePrefix: this._brain.tablePrefix });
  }

  /**
   * The file a SQLite adapter keeps the store in, read from the database itself (`PRAGMA database_list`), for a store
   * opened on an adapter rather than a path. Undefined for PostgreSQL and for a database with no file (in memory).
   *
   * @throws When the lookup fails, so the cleanup that needed the file stays owed.
   */
  private async _adapterDatabaseFile(): Promise<string | undefined> {
    const adapter = this._brain.adapter;
    if (String(adapter.kind).includes('postgres')) return undefined;
    const rows = await adapter.all<{ name: string; file: string | null }>('PRAGMA database_list');
    const file = rows.find((row) => row.name === 'main')?.file;
    return typeof file === 'string' && file !== '' ? file : undefined;
  }

  private async _sqlHnswStorage() {
    const { SqlHnswIndexStorage } = await import('../../../rag/vector-search/SqlHnswIndexStorage.js');
    const key = JSON.stringify([this._brain.tablePrefix, this._brain.brainId]);
    return new SqlHnswIndexStorage(this._brain.adapter, 'brain', key);
  }

  /**
   * Moves the store's write-ahead log into its file and empties the log. A row deleted for good is overwritten in the
   * page the delete wrote, and the log still holds the pages written before it until a checkpoint: a person's deletion
   * calls this once its deletes are done, so neither file holds the deleted text.
   *
   * @returns `'emptied'` when the log holds nothing more; `'busy'` when a reader or a writer of another connection held
   *   it, and the deleted bytes stay in it until a later checkpoint; `'none'` for a database that keeps no such log
   *   (PostgreSQL).
   */
  async checkpointLog(): Promise<{ log: 'emptied' | 'busy' | 'none' }> {
    await this._initPromise;
    // The deletes made, and the checkpoints handed over, before the checkpoint starts are the ones it can empty from
    // the log: one handed over while it runs stays owed.
    const before = this._erasureOwed.deletes;
    const handedBefore = this._erasureOwed.handedLogs;
    const checkpoint = this._brain.features.dialect.pragma('wal_checkpoint', 'TRUNCATE');
    if (!checkpoint) {
      this._erasureOwed.checkpointed = Math.max(this._erasureOwed.checkpointed, before);
      this._erasureOwed.handedLogsCheckpointed = Math.max(this._erasureOwed.handedLogsCheckpointed, handedBefore);
      return { log: 'none' };
    }
    const row = await this._brain.get<{ busy?: number | string | null }>(checkpoint);
    const log = Number(row?.busy ?? 0) === 0 ? 'emptied' : 'busy';
    if (log === 'emptied') {
      this._erasureOwed.checkpointed = Math.max(this._erasureOwed.checkpointed, before);
      this._erasureOwed.handedLogsCheckpointed = Math.max(this._erasureOwed.handedLogsCheckpointed, handedBefore);
    }
    return { log };
  }

  /**
   * Whether the write-ahead log is owed a checkpoint: deletes were made after the last checkpoint that emptied it.
   *
   * @internal
   */
  get logCheckpointOwed(): boolean {
    return this._erasureOwed.deletes > this._erasureOwed.checkpointed || this._erasureOwed.handedLogs > this._erasureOwed.handedLogsCheckpointed;
  }

  /**
   * Owes the write-ahead log a checkpoint, as a delete for good does, so {@link finishErasure} runs one until a
   * checkpoint empties the log. A deletion in another Brain on this store's file, through an erasure view that is
   * discarded once it is done, hands a checkpoint the view could not make to the agent's own facade this way.
   *
   * @internal
   */
  oweLogCheckpoint(): void {
    this._erasureOwed.handedLogs += 1;
  }

  /**
   * Finishes what deletes for good left in the store's files: on SQLite the full-text index is rebuilt
   * ({@link finishFullTextIndex}) when a delete's own rebuild failed; the vector index is written again
   * ({@link rebuildVectorIndex}) when a delete, or an open whose check of the index failed, left it naming a trace that
   * is gone; the write-ahead log is emptied ({@link checkpointLog}) when deletes were made after the last checkpoint
   * that emptied it, or the full-text index was rebuilt here. Nothing owed, nothing runs. A retention sweep, a
   * correction and a re-application of the tombstones call it, so a rebuild, a rewrite or a checkpoint that failed in
   * an earlier call runs again.
   *
   * @returns Whether the full-text index was rebuilt and the vector index written again, and what the checkpoint
   *   answered; `'not owed'` for a step that had nothing to do.
   * @throws What the first failed step throws, once every step was tried. A step that fails, and a checkpoint another
   *   connection held (`'busy'`), stay owed.
   */
  async finishErasure(): Promise<{
    fullText: 'rebuilt' | 'not owed';
    vectorIndex: 'rewritten' | 'not owed';
    log: 'emptied' | 'busy' | 'none' | 'not owed';
  }> {
    await this._initPromise;
    let failure: unknown;
    let fullText: 'rebuilt' | 'not owed' = 'not owed';
    try {
      fullText = (await this.finishFullTextIndex()).fullText;
    } catch (error) {
      failure = error;
    }
    let vectorIndex: 'rewritten' | 'not owed' = 'not owed';
    const deletes = this._erasureOwed.deletes;
    if (deletes > this._erasureOwed.snapshotErased && (!this._config.persistHnswInAdapter || !this._hnswSidecar)) {
      try {
        if (await (await this._sqlHnswStorage()).clearIfPresent()) vectorIndex = 'rewritten';
        this._erasureOwed.snapshotErased = deletes;
      } catch (error) {
        failure ??= error;
      }
    }
    if (deletes > this._erasureOwed.fileSnapshotErased && this._config.persistHnswInAdapter) {
      try {
        if (await this._removeFileHnswSnapshot()) vectorIndex = 'rewritten';
        this._erasureOwed.fileSnapshotErased = deletes;
      } catch (error) {
        failure ??= error;
      }
    }
    if (this._erasureOwed.vectorIndex) {
      try {
        await this.rebuildVectorIndex();
        vectorIndex = 'rewritten';
      } catch (error) {
        failure ??= error;
      }
    }
    let log: 'emptied' | 'busy' | 'none' | 'not owed' = 'not owed';
    // A late rebuild of the full-text index leaves the pages of the old index in the store's file until a checkpoint.
    if (this.logCheckpointOwed || fullText === 'rebuilt') {
      try {
        log = (await this.checkpointLog()).log;
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure !== undefined) throw failure;
    return { fullText, vectorIndex, log };
  }

  /**
   * Runs one step of the vector index's work once every step asked for before it has settled. A step that throws
   * rejects its own caller and does not stop the steps after it.
   */
  private _onVectorIndex<T>(work: () => Promise<T>): Promise<T> {
    this._vectorStepsQueued += 1;
    const step = this._vectorIndexWork.then(work);
    const settled = step.then(
      () => undefined,
      () => undefined,
    );
    this._vectorIndexWork = settled;
    void settled.then(() => {
      this._vectorStepsQueued -= 1;
    });
    return step;
  }

  /**
   * Whether the vector index has no step asked for and not yet settled, so a step asked for now runs before any other:
   * work that holds a PostgreSQL store's write barrier on a connection can then wait for its own step, which reads in
   * that work's transaction, and never for a step queued before it that waits for a connection of the pool. It may
   * answer false for a moment after the last step has settled, never true while one is pending.
   *
   * @internal
   */
  vectorIndexIdle(): boolean {
    return this._vectorStepsQueued === 0;
  }

  /**
   * {@link rebuildVectorIndex}, asked for only when the vector index has no step queued, and queued in the same
   * synchronous step as that check: no step asked for after it, a rebuild still waiting for the facade's opening among
   * them, runs before it. Work that holds a PostgreSQL store's write barrier on a connection waits for it, so it never
   * waits behind a step that waits for a connection of the pool.
   *
   * @returns The rebuild, or undefined when a step is queued or the facade's opening work has not settled: nothing is
   *   asked for then.
   * @internal
   */
  rebuildVectorIndexIfIdle(): Promise<{ vectors: number }> | undefined {
    if (!this._initialized || !this.vectorIndexIdle()) return undefined;
    const sidecar = this._hnswSidecar;
    if (!sidecar) {
      return this._clearSnapshotsNotRewritten(false).then(() => ({ vectors: 0 }));
    }
    return this._onVectorIndex(async () => {
      const written = await sidecar.rewrite(() => this._ownEmbeddedTraces());
      this._vectorRepairOwed = false;
      await this._clearSnapshotsNotRewritten(true);
      this._erasureOwed.vectorIndex = false;
      return written;
    });
  }

  /**
   * Records a subject as forgotten in this store's ledger: its copy first, then the store.
   *
   * @throws When the store was opened without a ledger (`forgotten` in its config), or when either write fails.
   */
  async markForgotten(subject: SuppressionSubject): Promise<{ form: 'keyed' | 'unkeyed'; written: boolean }> {
    if (!this._forgotten) throw new Error('Memory.markForgotten: this store was opened without a forgotten-user ledger');
    return this._forgotten.markForgotten(subject);
  }

  /**
   * Whether this store's ledger holds a tombstone of the subject, in any form.
   *
   * @throws When the store was opened without a ledger (`forgotten` in its config).
   */
  async isForgotten(subject: SuppressionSubject): Promise<boolean> {
    if (!this._forgotten) throw new Error('Memory.isForgotten: this store was opened without a forgotten-user ledger');
    return this._forgotten.isForgotten(subject);
  }

  /** The ledger the store was opened with; undefined for a store opened without one. */
  get forgotten(): ForgottenLedger | undefined {
    return this._forgotten;
  }

  /**
   * Every subject this store holds anything of, each once: the users and sessions whose conversation key names a
   * registry row, a trace, a reminder or a wiki page of this brain (a registry row may be gone after a deletion that did not
   * finish), the users a trace's metadata names as speakers or contributors, and, where the store's database holds the learning
   * tables, the users any learner row names (sessions, chain heads, the ledger and its turn users, traits, freezes,
   * outcomes, lessons and skills), so a restore that put back one row of a learner alone leads back to them, and the
   * user memory from before per-user scope is
   * attributed to ({@link legacyOwner}). The operator's key names no subject. The re-application of the tombstones asks
   * the ledger about each.
   */
  async listHeldSubjects(): Promise<SuppressionSubject[]> {
    await this._initPromise;
    const brainId = this._brain.brainId;
    const held = new Map<string, SuppressionSubject>();
    const hold = (subject: SuppressionSubject): void => {
      held.set(`${subject.kind}\u0000${subject.id}`, subject);
    };
    for (const table of [this._brain.tables.memory_scopes, this._brain.tables.memory_traces, this._brain.tables.memory_pages, ...await reminderTables(this._brain)]) {
      const rows = await this._brain.all<{ scope_id: string | null }>(
        `SELECT DISTINCT scope_id FROM ${table} WHERE brain_id = ? AND scope = ?`,
        [brainId, CONVERSATION_SCOPE],
      );
      for (const row of rows) {
        const subject = typeof row.scope_id === 'string' ? parseConversationScopeKey(row.scope_id)?.subject : undefined;
        if (subject && subject.kind !== 'operator') hold({ kind: subject.kind, id: subject.id });
      }
    }
    // The owner of older memory: a forgotten owner's attributed memory is deleted again after a restore.
    const owners = await this._brain.all<{ owner_key: string }>(`SELECT owner_key FROM ${this._brain.tables.memory_legacy_owner} WHERE brain_id = ?`, [brainId]);
    for (const row of owners) {
      const subject = parseConversationScopeKey(row.owner_key)?.subject;
      if (subject && subject.kind !== 'operator') hold({ kind: subject.kind, id: subject.id });
    }
    for (const id of await listNamedMemoryUsers(this._brain)) hold({ kind: 'user', id });
    for (const table of [
      this._brain.tables.agentos_relationships,
      this._brain.tables.agentos_relationship_events,
    ]) {
      try {
        if (!(await hasBrainMarker(this._brain.adapter, table))) continue;
        const rows = await this._brain.all<{ counterparty_id: string | null }>(
          `SELECT DISTINCT counterparty_id FROM ${table} WHERE brain_id = ? AND counterparty_kind = 'user'`,
          [brainId],
        );
        for (const row of rows) {
          if (typeof row.counterparty_id === 'string' && row.counterparty_id !== '') {
            hold({ kind: 'user', id: row.counterparty_id });
          }
        }
      } catch (error) {
        if (!isMissingTableError(error)) throw error;
      }
    }
    return [...held.values()];
  }

  /**
   * The conversation key each agent's memory from before per-user scope is attributed to in this Brain, by agent: the
   * rows `setLegacyOwner` wrote.
   *
   * @internal
   */
  async legacyOwnerKeys(): Promise<Array<{ agentId: string; ownerKey: string }>> {
    await this._initPromise;
    const rows = await this._brain.all<{ agent_id: string; owner_key: string }>(
      `SELECT agent_id, owner_key FROM ${this._brain.tables.memory_legacy_owner} WHERE brain_id = ?`,
      [this._brain.brainId],
    );
    return rows.map((row) => ({ agentId: row.agent_id, ownerKey: row.owner_key }));
  }

  /**
   * Every conversation key this Brain's traces, reminders and pages are filed under, each once: the keys a
   * registry row may not name, as in a Brain another writer filed rows in that no open of this library registered.
   *
   * @internal
   */
  async listConversationKeys(): Promise<string[]> {
    await this._initPromise;
    const keys = new Set<string>();
    for (const table of [this._brain.tables.memory_traces, this._brain.tables.memory_pages, ...await reminderTables(this._brain)]) {
      const rows = await this._brain.all<{ scope_id: string | null }>(
        `SELECT DISTINCT scope_id FROM ${table} WHERE brain_id = ? AND scope = ?`,
        [this._brain.brainId, CONVERSATION_SCOPE],
      );
      for (const row of rows) if (typeof row.scope_id === 'string' && row.scope_id !== '') keys.add(row.scope_id);
    }
    return [...keys];
  }

  /**
   * The `user`, `persona` and `thread` scope ids this Brain holds a trace, a reminder or a registry row
   * under, each once, and whether the Brain holds the encoded scope-id form (a learning layer re-filed it), which
   * decides how the `user` and `persona` ids read back (`parseScopeSubject`; a `thread` id reads back by its session
   * form alone, `parseThreadSubject`). A deletion and a re-application of the tombstones find a learner's and a
   * session's own scopes, and a forgotten session's threads, by them: a learner's turn files there under no
   * conversation key.
   *
   * A trace an older writer filed with an empty `scope_id` and its scope id in its metadata is filed under that id
   * first, as {@link tracesStoredBefore} does. The form is read before and after the ids: a re-file another handle
   * commits between the two moves the ids and writes the record together, so the ids are read again once the form
   * the two reads give agrees.
   *
   * @internal
   */
  async listLearnerScopeIds(): Promise<{ encoded: boolean; scopes: Array<{ scope: 'user' | 'persona' | 'thread'; scopeId: string }> }> {
    await this._initPromise;
    const brainId = this._brain.brainId;
    await fillScopeIds(this._brain.adapter, brainId, this._brain.tables);
    for (;;) {
      const before = await readScopeIdFormRecord(this._brain, brainId, this._brain.tables);
      const found = new Map<string, { scope: 'user' | 'persona' | 'thread'; scopeId: string }>();
      for (const table of [this._brain.tables.memory_scopes, this._brain.tables.memory_traces, ...await reminderTables(this._brain)]) {
        const rows = await this._brain.all<{ scope: string; scope_id: string | null }>(
          `SELECT DISTINCT scope, scope_id FROM ${table} WHERE brain_id = ? AND scope IN ('user', 'persona', 'thread')`,
          [brainId],
        );
        for (const row of rows) {
          if (typeof row.scope_id !== 'string' || row.scope_id === '') continue;
          if (row.scope !== 'user' && row.scope !== 'persona' && row.scope !== 'thread') continue;
          found.set(`${row.scope}\u0000${row.scope_id}`, { scope: row.scope, scopeId: row.scope_id });
        }
      }
      // The form only ever moves from plain to encoded, so this reads the ids at most twice.
      const encoded = await readScopeIdFormRecord(this._brain, brainId, this._brain.tables);
      if (encoded === before) return { encoded, scopes: [...found.values()] };
    }
  }

  /**
   * Runs `work` where no re-file of this Brain's scope ids runs at the same time: on SQLite in the turn every re-file of
   * this process runs in (one process a SQLite store); on PostgreSQL as it is, where the caller holds the Brain's
   * scope-id form lock ({@link lockScopeIdForm}). `work` must not re-file the Brain itself.
   *
   * @internal
   */
  async withScopeIdsSettled<T>(work: () => Promise<T>): Promise<T> {
    await this._initPromise;
    return this._brain.features.dialect.name === 'postgres' ? work() : outsideSqliteRefiles(work);
  }

  /** Whether this Brain holds the encoded scope-id form. @internal */
  async scopeIdFormEncoded(): Promise<boolean> {
    await this._initPromise;
    return readScopeIdFormRecord(this._brain, this._brain.brainId, this._brain.tables);
  }

  /**
   * On PostgreSQL, takes this Brain's scope-id form lock (the advisory lock a re-file takes first) on the transaction
   * the caller's statements run on: inside a holder of the store's write barrier, the holder's, so a re-file another
   * process starts waits until that transaction has ended. Nothing on any other store.
   *
   * @internal
   */
  async lockScopeIdForm(): Promise<void> {
    await this._initPromise;
    if (this._brain.features.dialect.name !== 'postgres') return;
    await takeScopeIdFormLock(this._brain, this._brain.brainId, this._brain.tables.brain_meta);
  }

  /**
   * The conversation key of the user the agent's memory from before per-user scope is attributed to; undefined when
   * it is attributed to nobody. An attribution stands for the store's life, whatever later opens pass.
   */
  async legacyOwner(agentId: string): Promise<string | undefined> {
    await this._initPromise;
    const row = await this._brain.get<{ owner_key: string }>(
      `SELECT owner_key FROM ${this._brain.tables.memory_legacy_owner} WHERE brain_id = ? AND agent_id = ?`,
      [this._brain.brainId, agentId],
    );
    return typeof row?.owner_key === 'string' ? row.owner_key : undefined;
  }

  /**
   * Attributes the agent's memory from before per-user scope to one user, by their conversation key. An attribution
   * already made is never moved: the call then writes nothing.
   */
  async setLegacyOwner(agentId: string, ownerKey: string): Promise<void> {
    if (typeof ownerKey !== 'string' || ownerKey === '') {
      throw new TypeError('Memory.setLegacyOwner: ownerKey must be a non-empty string');
    }
    await this._initPromise;
    await this._brain.run(
      `INSERT INTO ${this._brain.tables.memory_legacy_owner} (brain_id, agent_id, owner_key, attributed_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (brain_id, agent_id) DO NOTHING`,
      [this._brain.brainId, agentId, ownerKey, Date.now()],
    );
  }

  /** Removes the attribution of the agent's older memory: the owner's deletion does, once that memory is gone. */
  async clearLegacyOwner(agentId: string): Promise<void> {
    await this._initPromise;
    await this._brain.run(`DELETE FROM ${this._brain.tables.memory_legacy_owner} WHERE brain_id = ? AND agent_id = ?`, [this._brain.brainId, agentId]);
  }

  /**
   * Brings one trace back to the state a snapshot holds (`readTraceSnapshot`): its content, tags, scope and
   * metadata, live again. A ledger revert of a memory tool's update, delete or merge calls it with the before-state
   * its row recorded; a revert of an add calls {@link forget}. The full-text index then matches the restored words:
   * SQLite rebuilds its index, and Postgres re-indexes the restored row alone.
   *
   * A snapshot read before the Brain was re-filed in the encoded scope-id form ({@link ensureEncodedScopeIds}) is
   * written under the encoded id, as the re-file wrote the row: once the Brain holds the record, the plain form of an
   * id that holds a `/` names a namespaced user (`team/ana` is user `ana` of namespace `team`), so the trace stays the
   * plain user's. On Postgres the restore reads the record under the lock a re-file takes, so a re-file another process
   * makes meanwhile comes before or after it.
   *
   * @throws When the snapshot is of another trace.
   */
  async restoreTrace(traceId: string, before: TraceSnapshot): Promise<void> {
    await this._initPromise;
    if (before.id !== traceId) {
      throw new Error(`Memory.restoreTrace: the snapshot of trace ${before.id} cannot restore ${traceId}`);
    }
    /**
     * Whether the restore stored a row the store did not hold: only such a row is this restore's to take back. It is
     * read in the restore's own transaction, so a deletion that removes the row lands before that read or after the
     * restore's write, never between the two.
     */
    const made = { inserted: false };
    return this._asSubjectWrite(
      before.scope,
      before.scopeId,
      async () => {
        made.inserted = (await this._restoreTrace(traceId, before)).inserted;
      },
      async () => {
        if (made.inserted) await this.deleteTraces([traceId]);
      },
    );
  }

  /**
   * {@link restoreTrace}, its snapshot checked and past the store's subject guard.
   *
   * @returns Whether the store held no row of the trace when the restore wrote it, read in the write's transaction.
   */
  private async _restoreTrace(traceId: string, before: TraceSnapshot): Promise<{ inserted: boolean }> {
    const { dialect } = this._brain.features;
    const brainId = this._brain.brainId;
    const inserted = await this._brain.transaction(async (trx) => {
      const held = await trx.get<{ id: string }>(
        `SELECT id FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
        [brainId, traceId],
      );
      let snapshot = before;
      if (before.scopeIdForm === 'plain') {
        if (dialect.name === 'postgres') await takeScopeIdFormLock(trx, brainId, this._brain.tables.brain_meta);
        if (await holdsEncodedScopeIdForm(trx, brainId, this._brain.tables.brain_meta)) snapshot = snapshotInEncodedForm(before);
      }
      await writeTraceSnapshot(trx, dialect.insertOrReplace.bind(dialect), brainId, snapshot, this._brain.tables);
      await restoreReminders(trx, this._brain, snapshot.reminders);
      return held == null;
    });
    if (dialect.name === 'postgres') {
      // The index is the row's own `_tsv` column, which the upsert leaves as it was: re-index the restored row alone.
      try {
        const rebuild = this._brain.fullTextRebuild();
        await this._brain.run(`${rebuild.sql} AND id = ?`, [...rebuild.params, traceId]);
      } catch {
        // Best-effort, as every full-text sync of the facade is; an open fills a column left null.
      }
      return { inserted };
    }
    await this._rebuildFtsIndex();
    return { inserted };
  }

  /**
   * Re-files this facade's Brain in the encoded form a learning layer reads, once per Brain
   * (`refileBrainScopeIds`); every live `MemoryStore` on the Brain in this process then moves what it holds of the
   * traces the re-file moved. The layer calls it when it is first handed the facade.
   *
   * @returns How many traces it moved: none when the Brain held the record already.
   */
  async ensureEncodedScopeIds(): Promise<number> {
    await this._initPromise;
    const { moved } = await refileBrainScopeIds(this._brain);
    return moved.reduce((sum, pair) => sum + pair.traces, 0);
  }

  /** One row of this facade's Brain as a snapshot, live or deleted; `undefined` when there is none. */
  async readTrace(traceId: string): Promise<TraceSnapshot | undefined> {
    await this._initPromise;
    return readTraceSnapshot(this._brain, this._brain.brainId, traceId);
  }

  /**
   * Marks one live trace as a correction in place, its text, embedding and time left as they are: the tag
   * `correction`, and the ids it corrects added to its `corrects` metadata, each once. The read and the write share
   * one transaction, so two marks of one trace keep both. The full-text index, which reads the tags, is brought up
   * to a tag it adds. A correction whose words a live trace of the person already holds marks that trace with it:
   * {@link remember} returns the stored trace for words its key holds, and files no second one.
   *
   * @returns Whether a live trace was changed: `false` when no live trace has the id.
   */
  async markCorrection(traceId: string, corrects: readonly string[]): Promise<boolean> {
    await this._initPromise;
    const brainId = this._brain.brainId;
    const marked = await this._brain.transaction(async (trx) => {
      const row = await trx.get<{ tags: string | null; metadata: string | null }>(
        `SELECT tags, metadata FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND id = ? AND deleted = 0`,
        [brainId, traceId],
      );
      if (!row) return undefined;
      let tags: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.tags ?? '[]');
        if (Array.isArray(parsed)) tags = parsed.filter((tag): tag is string => typeof tag === 'string');
      } catch {
        // Unreadable tags are replaced by the correction's.
      }
      const tagAdded = !tags.includes('correction');
      const metadata = parseTraceMetadata(row.metadata);
      const earlier = Array.isArray(metadata.corrects)
        ? metadata.corrects.filter((id): id is string => typeof id === 'string')
        : [];
      metadata.corrects = [...new Set([...earlier, ...corrects])];
      const { changes } = await trx.run(
        `UPDATE ${this._brain.tables.memory_traces} SET tags = ?, metadata = ? WHERE brain_id = ? AND id = ? AND deleted = 0`,
        [JSON.stringify(tagAdded ? [...tags, 'correction'] : tags), JSON.stringify(metadata), brainId, traceId],
      );
      return changes > 0 ? { tagAdded } : undefined;
    });
    if (!marked) return false;
    if (!marked.tagAdded) return true;
    if (this._brain.features.dialect.name === 'postgres') {
      // The index is the row's own `_tsv` column: re-index the changed row alone.
      try {
        const rebuild = this._brain.fullTextRebuild();
        await this._brain.run(`${rebuild.sql} AND id = ?`, [...rebuild.params, traceId]);
      } catch {
        // Best-effort, as every full-text sync of the facade is; an open fills a column left null.
      }
    } else {
      await this._rebuildFtsIndex();
    }
    return true;
  }

  /**
   * How many live traces one scope holds in this facade's Brain; with `includeDeleted`, the soft-deleted ones too,
   * which still hold their words until a delete for good ({@link deleteScope}) removes them.
   */
  async countScope(scope: string, scopeId: string, options: { includeDeleted?: boolean } = {}): Promise<number> {
    await this._initPromise;
    const row = await this._brain.get<{ n: number | string }>(
      `SELECT count(*) AS n FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND scope = ? AND scope_id = ?${options.includeDeleted ? '' : ' AND deleted = 0'}`,
      [this._brain.brainId, scope, scopeId],
    );
    return Number(row?.n ?? 0);
  }

  /**
   * The registered scopes of this facade's Brain, by scope id: each conversation scope gets its row of
   * `memory_scopes` with its first trace ({@link remember}), and loses it when the scope is deleted
   * ({@link deleteScope}).
   *
   * @param filter.scope - The scope to list. Defaults to `'conversation'`, the one scope that is registered.
   * @param filter.kind - Only the scopes of one kind of subject: `'user'`, `'session'` or `'operator'`.
   * @returns Each scope's id, the kind and agent id its key holds, when it was first written (Unix ms) and when it
   *   was last compiled into wiki pages (Unix ms; null before its first compile).
   */
  async listScopes(filter?: { scope?: string; kind?: string }): Promise<MemoryScopeRow[]> {
    await this._initPromise;
    const conditions = ['brain_id = ?', 'scope = ?'];
    const params: unknown[] = [this._brain.brainId, filter?.scope ?? CONVERSATION_SCOPE];
    if (filter?.kind) {
      conditions.push('kind = ?');
      params.push(filter.kind);
    }
    const rows = await this._brain.all<{
      scope_id: string;
      kind: string;
      agent_id: string;
      created_at: number | string;
      compiled_at: number | string | null;
    }>(
      `SELECT scope_id, kind, agent_id, created_at, compiled_at
         FROM ${this._brain.tables.memory_scopes}
        WHERE ${conditions.join(' AND ')}
        ORDER BY scope_id`,
      params,
    );
    // A BIGINT column can come back as text (Postgres): every number is read through Number().
    return rows.map((row) => ({
      scopeId: row.scope_id,
      kind: row.kind,
      agentId: row.agent_id,
      createdAt: Number(row.created_at),
      compiledAt: row.compiled_at === null || row.compiled_at === undefined ? null : Number(row.compiled_at),
    }));
  }

  /**
   * One wiki page row of one conversation scope; null when the scope holds no page of that id.
   *
   * @param scopeId - The scope's key, matched by equality.
   * @throws InvalidWikiPageIdError for a refused page id; nothing is read.
   */
  async readPageRow(scopeId: string, pageId: string): Promise<MemoryPageRow | null> {
    assertWikiPageId(pageId);
    await this._initPromise;
    const row = await this._brain.get<PageRowRecord>(
      `SELECT page_id, content, content_hash, chunk_ids, updated_at
         FROM ${this._brain.tables.memory_pages}
        WHERE brain_id = ? AND scope = ? AND scope_id = ? AND page_id = ?`,
      [this._brain.brainId, CONVERSATION_SCOPE, scopeId, pageId],
    );
    return row ? pageRowOf(row) : null;
  }

  /** Every wiki page row of one conversation scope, by page id. The scope's key is matched by equality. */
  async listPageRows(scopeId: string): Promise<MemoryPageRow[]> {
    await this._initPromise;
    const rows = await this._brain.all<PageRowRecord>(
      `SELECT page_id, content, content_hash, chunk_ids, updated_at
         FROM ${this._brain.tables.memory_pages}
        WHERE brain_id = ? AND scope = ? AND scope_id = ?`,
      [this._brain.brainId, CONVERSATION_SCOPE, scopeId],
    );
    // Ordered here, by code unit, so every database lists one order whatever its collation.
    return rows.map(pageRowOf).sort((a, b) => (a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : 0));
  }

  /**
   * Writes one wiki page row of a user's or a session's conversation scope, with its chunks. With `chunks`, the
   * page's old chunks are deleted for good, the new ones are filed as traces under the scope's key with the tags
   * `wiki` and `page:<id>`, and the row lists them; without, the row's content is replaced and its chunks are kept.
   * With `chunks` and `keepChunksIfUnchanged`, the stored row is compared once the scope's earlier page writes have
   * settled: a row whose `contentHash` is the one given keeps its chunks, and any other row gets the new ones.
   * The scope's registry row, the new chunks, the page row and the delete of the old chunks are one transaction
   * where the adapter has them; where it has none they run in that order, so the row never lists a chunk that is
   * not stored. The row is replaced only while it holds the text and the chunks the write read: a writer in another
   * process that changed it meanwhile makes the write read it again and start over, so no chunk that writer filed is
   * left unlisted.
   *
   * @returns The ids of the chunks the row lists.
   * @throws TypeError when `scopeId` is not the conversation key of a user or of a session.
   * @throws InvalidWikiPageIdError for a refused page id.
   * @throws When the knowledge graph cannot delete the old chunks' copies: nothing is changed.
   * @throws Error when other writers changed the row under each of the write's attempts.
   */
  async writePageRow(
    scopeId: string,
    page: {
      pageId: string;
      content: string;
      contentHash: string;
      chunks?: ReadonlyArray<MemoryPageChunk>;
      keepChunksIfUnchanged?: boolean;
    },
  ): Promise<{ chunkIds: string[] }> {
    this._refuseOnceClosed();
    assertPageOwnerKey(scopeId);
    assertWikiPageId(page.pageId);
    await this._initPromise;
    /**
     * Whether the write stored a page the scope did not hold: only such a page is this write's to take back. It is the
     * answer of the attempt that wrote the row, so a page a deletion removed while an earlier attempt ran, and this
     * write then stored again, is taken back.
     */
    const made = { inserted: false };
    const owner = this._preparingOwnerOf(CONVERSATION_SCOPE, scopeId);
    // On a store that works vectors out first, a write can reach the page's turn after a write of the page called later:
    // the writes keep the order they were called in, and one overtaken writes nothing.
    const order = owner === undefined ? undefined : this._pageWriteTicket(scopeId, page.pageId);
    // The page's turn first and the store's subject guard second, as a page delete takes them: a write that holds a
    // PostgreSQL store's write barrier never waits for a page delete that needs the connection the write holds.
    const write = (): Promise<{ chunkIds: string[] }> =>
      this._onePageWriteAtATime(scopeId, () =>
        this._asSubjectWrite(
          CONVERSATION_SCOPE,
          scopeId,
          async () => {
            if (order?.overtaken()) {
              const current = await this._readPageRecord(scopeId, page.pageId);
              return { chunkIds: current ? pageRowOf(current).chunkIds : [] };
            }
            const written = await this._writePageRow(scopeId, page, made);
            order?.written();
            return written;
          },
          async () => {
            if (made.inserted) await this._deletePageRows(scopeId, page.pageId);
          },
        ),
      );
    try {
      // The chunks' vectors are worked out before the page's turn and the guard.
      if (owner === undefined) return await write();
      return await this.withPreparedPage(scopeId, page, write, owner);
    } finally {
      order?.done();
    }
  }

  /**
   * Runs `work`, a write of `page` under `scopeId`, with the vectors of the chunks it files worked out first
   * ({@link withPreparedEmbeddings}): unless the page has no chunks, or keeps its chunks (`keepChunksIfUnchanged`) and
   * the stored row already holds its body, so the write files none. A caller that takes the store's write barrier
   * around a page write runs it outside, so no embedding model is called while the barrier is held.
   *
   * @internal
   */
  async withPreparedPage<T>(
    scopeId: string,
    page: { pageId: string; contentHash: string; chunks?: ReadonlyArray<MemoryPageChunk>; keepChunksIfUnchanged?: boolean },
    work: () => Promise<T>,
    subject?: SuppressionSubject,
  ): Promise<T> {
    if (!this._embed || !page.chunks || page.chunks.length === 0) return work();
    await this._initPromise;
    if (page.keepChunksIfUnchanged === true) {
      const stored = await this._readPageRecord(scopeId, page.pageId).catch(() => null);
      if (stored !== null && stored.content_hash === page.contentHash) return work();
    }
    return this.withPreparedEmbeddings(page.chunks.map((chunk) => chunk.text), work, subject);
  }

  /**
   * Takes the next place in the order of the page writes of one page ({@link _pageWriteOrder}). `overtaken()`, read in
   * the page's turn, tells whether a write called later, or a delete of the page, has taken effect since; `written()`
   * records this write's effect, which overtakes every write called before it; `done()` gives the place up.
   */
  private _pageWriteTicket(scopeId: string, pageId: string): { overtaken(): boolean; written(): void; done(): void } {
    const key = `${scopeId}\u0000${pageId}`;
    const entry = this._pageWriteOrder.get(key) ?? { issued: 0, cutoff: 0, pending: 0 };
    this._pageWriteOrder.set(key, entry);
    const ticket = (entry.issued += 1);
    entry.pending += 1;
    let given = false;
    return {
      overtaken: () => ticket <= entry.cutoff,
      written: () => {
        entry.cutoff = Math.max(entry.cutoff, ticket - 1);
      },
      done: () => {
        if (given) return;
        given = true;
        if ((entry.pending -= 1) <= 0 && this._pageWriteOrder.get(key) === entry) this._pageWriteOrder.delete(key);
      },
    };
  }

  /**
   * The writes of a page, or of every page of a scope, called so far: each pending page's order with the last ticket it
   * gave. A delete of those pages called now overtakes them once it runs ({@link deletePageRows}), and no write called
   * after it.
   */
  private _pageWritesCalled(scopeId: string, pageId?: string): Array<{ entry: { cutoff: number }; issued: number }> {
    const called: Array<{ entry: { cutoff: number }; issued: number }> = [];
    for (const [key, entry] of this._pageWriteOrder) {
      const of = pageId === undefined ? key.startsWith(`${scopeId}\u0000`) : key === `${scopeId}\u0000${pageId}`;
      if (of) called.push({ entry, issued: entry.issued });
    }
    return called;
  }

  /** Records that the attached wiki supplies this agent's operator pages. @internal */
  useFolderWikiPages(agentId: string, source: 'folder' | 'adapter' = 'folder'): void {
    this._attachedOperatorWikis.set(agentId, source);
  }

  /** Writes and indexes a host-authored operator page. */
  async writeOperatorPage(agentId: string, page: WikiPage): Promise<void> {
    this._refuseOnceClosed();
    await this._initPromise;
    await this.operatorWikiStore(agentId).writePage(page);
  }

  /** Deletes a host-authored operator page and its indexed chunks. */
  async deleteOperatorPage(agentId: string, pageId: string): Promise<boolean> {
    this._refuseOnceClosed();
    await this._initPromise;
    return this.operatorWikiStore(agentId).deletePage(pageId);
  }

  /** Provides the row-backed operator source to the wiki attachment. @internal */
  operatorWikiStore(agentId: string): OperatorWikiStore {
    const attached = this._attachedOperatorWikis.get(agentId);
    if (attached) {
      const source = attached === 'folder' ? 'workspace folder' : 'attached wiki';
      throw new WikiMemoryError('WIKI_STORE_INVALID', `The ${source} owns this agent’s operator pages`);
    }
    const scope = conversationScopeKey(agentId, { kind: 'operator' });
    const chunker = new SemanticChunker();
    return new OperatorWikiStore(scope, {
      readPageRow: (key, id) => this.readPageRow(key, id),
      listPageRows: (key) => this.listPageRows(key),
      writePageRow: (key, page) => {
        this._refuseOnceClosed();
        return this._onePageWriteAtATime(key, () => this._writePageRow(key, page));
      },
      deletePageRows: (key, id) => {
        this._refuseOnceClosed();
        return this._onePageWriteAtATime(key, () => this._deletePageRows(key, id));
      },
      reindexPageRow: (key, id, chunksOf) => {
        this._refuseOnceClosed();
        return this._reindexPageRow(key, id, chunksOf);
      },
    }, (body) => chunker.chunk(body).map(({ text }) => ({ text })));
  }

  /**
   * Files a page's chunks again from the text its row holds when the write runs, and keeps that text: a page another
   * write changed after a caller listed it is chunked as it is now, and never written back as it was listed. The old
   * chunks are deleted for good, as {@link writePageRow} deletes them.
   *
   * @param chunksOf - The chunks of a row's stored text; null when the text does not parse, which writes nothing.
   * @returns The ids of the chunks the row lists and of the chunks it listed before; null when the scope holds no page
   *   of that id or `chunksOf` answered null.
   * @throws TypeError when `scopeId` is not the conversation key of a user or of a session.
   * @throws InvalidWikiPageIdError for a refused page id.
   */
  async reindexPageRow(
    scopeId: string,
    pageId: string,
    chunksOf: (content: string) => ReadonlyArray<MemoryPageChunk> | null,
  ): Promise<{ chunkIds: string[]; removed: string[] } | null> {
    assertPageOwnerKey(scopeId);
    const owner = this._preparingOwnerOf(CONVERSATION_SCOPE, scopeId);
    if (owner === undefined) return this._reindexPageRow(scopeId, pageId, chunksOf, true);
    // The chunks of the text the row holds now get their vectors before the guard: a row another write changes
    // meanwhile is chunked again under the guard, and a chunk whose text was not worked out here is embedded there.
    assertWikiPageId(pageId);
    await this._initPromise;
    const stored = await this._readPageRecord(scopeId, pageId).catch(() => null);
    const chunks = stored ? chunksOf(stored.content) : null;
    return this.withPreparedEmbeddings(
      (chunks ?? []).map((chunk) => chunk.text),
      () => this._reindexPageRow(scopeId, pageId, chunksOf, true),
      owner,
    );
  }

  /**
   * {@link reindexPageRow} for any conversation key, the operator's included. With `guarded`, the reindex runs through
   * the store's subject guard once the page's turn has come; a reindex writes no page that was not there, so a
   * refusal has nothing to take back.
   */
  private async _reindexPageRow(
    scopeId: string,
    pageId: string,
    chunksOf: (content: string) => ReadonlyArray<MemoryPageChunk> | null,
    guarded = false,
  ): Promise<{ chunkIds: string[]; removed: string[] } | null> {
    assertWikiPageId(pageId);
    await this._initPromise;
    const reindex = async (): Promise<{ chunkIds: string[]; removed: string[] } | null> => {
      for (let attempt = 1; ; attempt += 1) {
        const prior = await this._readPageRecord(scopeId, pageId);
        if (!prior) return null;
        const chunks = chunksOf(prior.content);
        if (!chunks) return null;
        const written = await this._replacePageRow(
          scopeId,
          { pageId, content: prior.content, contentHash: prior.content_hash, chunks },
          prior,
        );
        if (written) return { chunkIds: written.chunkIds, removed: pageRowOf(prior).chunkIds };
        if (attempt >= PAGE_WRITE_ATTEMPTS) throw pageChangedUnderEveryAttempt();
      }
    };
    return this._onePageWriteAtATime(scopeId, () =>
      guarded ? this._asSubjectWrite(CONVERSATION_SCOPE, scopeId, reindex, async () => undefined) : reindex(),
    );
  }

  /**
   * Runs `work` once every earlier page write or page delete of the same scope on this facade has settled, so two
   * writes of one page made at once are made one after the other: the second reads the chunks the first wrote, and
   * deletes them. Writers in other processes are not ordered by it; a write's compare with the row it read is.
   *
   * Work that holds a PostgreSQL store's write barrier exclusively runs at once: it runs alone among the store's
   * writers, and a page write that holds the page's turn waits for that barrier before it writes.
   */
  private _onePageWriteAtATime<T>(scopeId: string, work: () => Promise<T>): Promise<T> {
    if (heldBarrier(this._brain.adapter) === 'exclusive') return work();
    const queue = coordinationOf(this._brain.coordinationToken).pageWrites;
    // Work that holds the scope's turn already runs on in it: queued, it would wait for itself.
    if (pageTurns?.getStore()?.some((turn) => turn.active && turn.queue === queue && turn.scopeId === scopeId)) return work();
    return oneAtATime(queue, scopeId, async () => {
      pageTurns ??= new AsyncLocalStorage<readonly PageTurn[]>();
      const turn: PageTurn = { queue, scopeId, active: true };
      try {
        return await pageTurns.run([...(pageTurns.getStore() ?? []), turn], work);
      } finally {
        turn.active = false;
      }
    });
  }

  /**
   * Runs `work` in the page-write turn of a conversation scope, as {@link writePageRow} and a page delete take it; a
   * page write or delete of the same scope that `work` makes runs in that turn rather than waiting for it. A caller
   * that holds a PostgreSQL store's write barrier around a page write takes the turn first, as the store's own guard
   * does: a write that held the barrier while it waited for the turn would wait for a page delete that needs the
   * connection the write holds.
   *
   * @internal
   */
  inPageTurn<T>(scopeId: string, work: () => Promise<T>): Promise<T> {
    return this._onePageWriteAtATime(scopeId, work);
  }

  /**
   * Runs `work` once every earlier compile, scope delete and page delete of the same scope on the facades of this store
   * in this process has settled: a compile's page is never written from traces a delete took while it ran, and a delete
   * made while a compile runs finds the page that compile writes. Writers in other processes are not ordered by it.
   *
   * Work that holds a PostgreSQL store's write barrier exclusively runs at once: it runs alone among the store's
   * writers in every process, and a compile that holds the scope's turn waits for that barrier before it writes its
   * page, so waiting here for the compile would never end.
   */
  private _oneScopeChangeAtATime<T>(scopeId: string, work: () => Promise<T>): Promise<T> {
    if (heldBarrier(this._brain.adapter) === 'exclusive') return work();
    return oneAtATime(coordinationOf(this._brain.coordinationToken).scopeChanges, scopeId, work);
  }

  /** One page row as the database holds it, its chunk list as stored text; null when the scope holds no such page. */
  private async _readPageRecord(scopeId: string, pageId: string): Promise<PageRowRecord | null> {
    const row = await this._brain.get<PageRowRecord>(
      `SELECT page_id, content, content_hash, chunk_ids, updated_at
         FROM ${this._brain.tables.memory_pages}
        WHERE brain_id = ? AND scope = ? AND scope_id = ? AND page_id = ?`,
      [this._brain.brainId, CONVERSATION_SCOPE, scopeId, pageId],
    );
    return row ?? null;
  }

  /**
   * {@link writePageRow}, once the scope's earlier page writes have settled: read, write, and read again on a change.
   * `made.inserted` is set by the attempt that wrote the row: true when that attempt found no row of the page.
   */
  private async _writePageRow(
    scopeId: string,
    page: {
      pageId: string;
      content: string;
      contentHash: string;
      chunks?: ReadonlyArray<MemoryPageChunk>;
      keepChunksIfUnchanged?: boolean;
    },
    made?: { inserted: boolean },
  ): Promise<{ chunkIds: string[] }> {
    for (let attempt = 1; ; attempt += 1) {
      const prior = await this._readPageRecord(scopeId, page.pageId);
      const written = await this._replacePageRow(scopeId, page, prior);
      if (written) {
        if (made) made.inserted = prior === null;
        return written;
      }
      if (attempt >= PAGE_WRITE_ATTEMPTS) throw pageChangedUnderEveryAttempt();
    }
  }

  /**
   * One attempt of a page write over the row `prior` as it was read (null: no row). The row is written only while
   * it still holds that text and that chunk list; when another writer changed it, nothing of this write is kept and
   * the answer is null.
   */
  private async _replacePageRow(
    scopeId: string,
    page: {
      pageId: string;
      content: string;
      contentHash: string;
      chunks?: ReadonlyArray<MemoryPageChunk>;
      keepChunksIfUnchanged?: boolean;
    },
    prior: PageRowRecord | null,
  ): Promise<{ chunkIds: string[] } | null> {
    const brainId = this._brain.brainId;
    const now = Date.now();
    const old = prior ? pageRowOf(prior).chunkIds : [];
    const transactions = this._brain.adapter.capabilities?.has?.('transactions') === true;
    /** Writes the row over `prior`; throws {@link PageRowChangedError} when the row is no longer the one read. */
    const replace = async (db: Pick<StorageAdapter, 'run'>, chunkIds: readonly string[]): Promise<void> => {
      const listed = JSON.stringify(chunkIds);
      const result = prior
        ? await db.run(replaceReadPageRow(this._brain.tables.memory_pages), [
            page.content,
            page.contentHash,
            listed,
            now,
            brainId,
            CONVERSATION_SCOPE,
            scopeId,
            page.pageId,
            prior.content,
            prior.chunk_ids,
          ])
        : await db.run(insertNewPageRow(this._brain.tables.memory_pages), [
            brainId,
            CONVERSATION_SCOPE,
            scopeId,
            page.pageId,
            page.content,
            page.contentHash,
            listed,
            now,
          ]);
      if (result.changes !== 1) throw new PageRowChangedError();
    };

    // Read after the scope's earlier writes settled: a body the row holds now keeps the chunks the row lists.
    const unchanged = page.keepChunksIfUnchanged === true && prior !== null && prior.content_hash === page.contentHash;
    if (page.chunks === undefined || unchanged) {
      const keep = async (db: Pick<StorageAdapter, 'run'>): Promise<void> => {
        await ensureScopeRow(db, brainId, scopeId, now, this._brain.tables);
        await replace(db, old);
      };
      try {
        if (transactions) await this._brain.transaction(keep);
        else await keep(this._brain);
      } catch (error) {
        if (error instanceof PageRowChangedError) return null;
        throw error;
      }
      return { chunkIds: old };
    }

    const tags = JSON.stringify(['wiki', `page:${page.pageId}`]);
    const rows: NewTraceRow[] = [];
    for (const chunk of page.chunks) {
      rows.push({
        id: nextTraceId(),
        type: chunk.type,
        scope: CONVERSATION_SCOPE,
        scopeId,
        content: chunk.text,
        embedding: await this._embeddingBlobOf(chunk.text),
        strength: 1.0,
        createdAt: now,
        tags,
        metadata: JSON.stringify(
          buildInitialTraceMetadata(
            {},
            { contentHash: await sha256(chunk.text), entities: [...(chunk.entities ?? [])], scopeId },
          ),
        ),
      });
    }
    const chunkIds = rows.map((row) => row.id);
    // An old chunk's knowledge-graph copy holds its text and is found by the chunk's id alone: the copies go first,
    // and a graph that cannot delete them fails the call with every row as it was.
    if (old.length > 0) await this._knowledgeGraph.deleteMemories({ traceIds: old });
    /** Whether the row lists this attempt's chunks: from then on they are the page's, whatever fails after. */
    let listed = false;
    const write = async (db: Pick<StorageAdapter, 'run'>): Promise<void> => {
      await ensureScopeRow(db, brainId, scopeId, now, this._brain.tables);
      for (const row of rows) await this._insertTraceRow(db, row);
      await replace(db, chunkIds);
      listed = true;
      await deleteTraceRows(db, brainId, old, this._brain.tables);
    };
    try {
      if (transactions) await this._brain.transaction(write);
      else await write(this._brain);
    } catch (error) {
      // A transaction took this attempt's chunks back with it. Without one, the chunks the row does not list are
      // deleted here: before the write reads the row again, and before a failure is thrown, so none stays unlisted.
      if (!transactions && !listed) {
        if (error instanceof PageRowChangedError) await deleteTraceRows(this._brain, brainId, chunkIds, this._brain.tables);
        else await deleteTraceRows(this._brain, brainId, chunkIds, this._brain.tables).catch(() => undefined);
      }
      if (!(error instanceof PageRowChangedError)) throw error;
      return null;
    }

    for (const row of rows) await this._afterTraceInsert(row);
    for (const id of old) {
      try {
        await this._memoryGraph.removeNode(id);
      } catch {
        // A node whose delete fails stays, holding no words of the chunk; its trace is gone.
      }
      this._hnswSidecar?.remove(id);
    }
    // Postgres keeps the index in each row's own column, which went with the row.
    if (old.length > 0 && this._brain.features.dialect.name !== 'postgres') await this._rebuildFtsIndex();
    return { chunkIds };
  }

  /**
   * Deletes one wiki page row of a user's or a session's conversation scope, or every page row of the scope, for
   * good: the pages' chunks first ({@link deleteTraces}), then the rows. Another scope's pages are never touched.
   *
   * @param pageId - The one page to delete; every page of the scope when left out.
   * @param only - Deletes a page only while it lists one of these traces: one written again meanwhile without them is
   *   kept. With `rebuild`, the other sources it lists at that time are named for the scope's next compile first.
   * @returns How many page rows and how many chunk traces it deleted.
   * @throws TypeError when `scopeId` is not the conversation key of a user or of a session.
   * @throws InvalidWikiPageIdError for a refused page id.
   * @throws When the knowledge graph cannot delete the chunks' copies: no row is deleted.
   * @throws When other writers rewrote a page's row under each of its attempts to delete it: that row is kept.
   */
  async deletePageRows(scopeId: string, pageId?: string, only?: PagesListing): Promise<{ pages: number; chunks: number }> {
    assertPageOwnerKey(scopeId);
    if (pageId !== undefined) assertWikiPageId(pageId);
    await this._initPromise;
    // A write of these pages called before this delete, and still working its vectors out, writes nothing once the
    // delete has run: it does not bring a deleted page back.
    const called = this._pageWritesCalled(scopeId, pageId);
    // After a compile of the scope that is running: the page it writes is one of the pages deleted.
    return this._oneScopeChangeAtATime(scopeId, () =>
      this._onePageWriteAtATime(scopeId, async () => {
        for (const { entry, issued } of called) entry.cutoff = Math.max(entry.cutoff, issued);
        return this._deletePageRows(scopeId, pageId, only);
      }),
    );
  }

  /**
   * {@link deletePageRows}, once the scope's earlier page writes have settled. Each row is deleted only while it holds
   * the text and the chunk list read with it: a row another process rewrote between the read and the delete lists
   * chunks this call has not deleted, so it is read again and its chunks go first.
   */
  private async _deletePageRows(
    scopeId: string,
    pageId?: string,
    only?: PagesListing,
  ): Promise<{ pages: number; chunks: number }> {
    // The rows that are there now, by their ids: a page another writer adds meanwhile keeps its row with its chunks.
    const ids = pageId === undefined ? (await this.listPageRows(scopeId)).map((row) => row.pageId) : [pageId];
    let pages = 0;
    let chunks = 0;
    for (const id of ids) {
      for (let attempt = 1; ; attempt += 1) {
        const record = await this._readPageRecord(scopeId, id);
        if (!record) break;
        if (only) {
          const sources = sourcesOfPage(id, record.content);
          if (!sources.some((source) => only.listing.has(source))) break;
          // A source that a write added since the page was found is read again as well.
          if (only.rebuild) await this.addRebuildSources(scopeId, sources.filter((source) => !only.listing.has(source)));
        }
        chunks += (await this.deleteTraces(pageRowOf(record).chunkIds)).deleted;
        const result = await this._brain.run(
          `DELETE FROM ${this._brain.tables.memory_pages}
            WHERE brain_id = ? AND scope = ? AND scope_id = ? AND page_id = ? AND content = ? AND chunk_ids = ?`,
          [this._brain.brainId, CONVERSATION_SCOPE, scopeId, id, record.content, record.chunk_ids],
        );
        if (result.changes > 0) {
          pages += 1;
          // The page's text is in the log until a checkpoint.
          this._erasureOwed.deletes += 1;
          break;
        }
        if (attempt >= PAGE_WRITE_ATTEMPTS) {
          throw new Error(
            `Memory: the page row changed under each of ${PAGE_WRITE_ATTEMPTS} attempts to delete it; its row is kept`,
          );
        }
      }
    }
    return { pages, chunks };
  }

  /**
   * Whether a conversation scope other than `scopeId` holds a wiki page row of that id; with null, whether any
   * conversation scope does. The answer says why a page was not found for one asker, for a log line: nothing a
   * caller is served depends on it, and it names no scope.
   *
   * @param scopeId - The asker's own key, left out of the search; null to search every scope.
   * @throws InvalidWikiPageIdError for a refused page id; nothing is read.
   */
  async pageExistsOutside(scopeId: string | null, pageId: string): Promise<boolean> {
    assertWikiPageId(pageId);
    await this._initPromise;
    const conditions = ['brain_id = ?', 'scope = ?', 'page_id = ?'];
    const params: unknown[] = [this._brain.brainId, CONVERSATION_SCOPE, pageId];
    if (scopeId !== null) {
      conditions.push('scope_id <> ?');
      params.push(scopeId);
    }
    const row = await this._brain.get<{ found: number | string }>(
      `SELECT 1 AS found FROM ${this._brain.tables.memory_pages} WHERE ${conditions.join(' AND ')} LIMIT 1`,
      params,
    );
    return row !== undefined && row !== null;
  }

  /**
   * List traces created strictly after `sinceMs` (Unix-ms). Newest-first by
   * default; pass `order: 'asc'` for oldest-first (used by the wiki compiler to
   * drain the window in chronological batches).
   *
   * Unlike {@link recall}, this performs no FTS match — it is a time-window scan,
   * used by the wiki compiler to fold recent activity into pages.
   *
   * @param sinceMs - Exclusive lower bound on `created_at` (Unix ms). Use 0 for "all".
   * @param options - Optional scope filter, scope id filter (equality on the `scope_id` column), result cap
   *   (default 200), and sort order.
   * @throws TypeError when `options.scope` is `'conversation'` and no `scopeId` is given: that scope is read one
   *   key at a time.
   */
  async recentTraces(
    sinceMs: number,
    options?: { limit?: number; scope?: string; scopeId?: string; order?: 'asc' | 'desc' },
  ): Promise<MemoryTrace[]> {
    assertConversationKeyGiven('recentTraces', options?.scope, options?.scopeId);
    await this._initPromise;
    const limit = options?.limit ?? 200;
    // Whitelisted literal — never interpolate user input into SQL.
    const direction = options?.order === 'asc' ? 'ASC' : 'DESC';
    const conditions = ['brain_id = ?', 'deleted = 0', 'created_at > ?'];
    const params: unknown[] = [this._brain.brainId, sinceMs];
    if (options?.scope) {
      conditions.push('scope = ?');
      params.push(options.scope);
    }
    if (options?.scopeId !== undefined) {
      conditions.push('scope_id = ?');
      params.push(options.scopeId);
    }
    params.push(limit);

    const rows = await this._brain.all<TraceRow>(
      `SELECT id, type, scope, content, embedding, strength, created_at,
              last_accessed, retrieval_count, tags, emotions, metadata, deleted
       FROM ${this._brain.tables.memory_traces}
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at ${direction}
       LIMIT ?`,
      params,
    );
    return rows.map((row) => traceOfRow(row));
  }

  /**
   * Names traces of a conversation scope for its next compile to read by id, beside the traces after its watermark:
   * the traces a deleted page was built from that are still there, so the page is rebuilt from them. The ids are
   * added to the scope's registry row (`rebuild_sources`), each once; a scope with no registry row takes none.
   *
   * The list is written back only while it still holds what was read, and read again when another writer changed it
   * meanwhile, in this process or another, so no writer's ids are lost.
   *
   * @throws Error when the list changed under each of ten writes.
   */
  async addRebuildSources(scopeId: string, traceIds: readonly string[]): Promise<void> {
    await this._initPromise;
    const ids = traceIds.filter((id) => typeof id === 'string' && id !== '');
    if (ids.length === 0) return;
    const where = 'brain_id = ? AND scope = ? AND scope_id = ?';
    const key = [this._brain.brainId, CONVERSATION_SCOPE, scopeId];
    for (let attempt = 0; attempt < REBUILD_SOURCES_ATTEMPTS; attempt += 1) {
      const row = await this._brain.get<{ rebuild_sources: string | null }>(`SELECT rebuild_sources FROM ${this._brain.tables.memory_scopes} WHERE ${where}`, key);
      if (!row) return;
      const read = row.rebuild_sources ?? null;
      const held = rebuildSourceIds(read);
      if (read !== null && ids.every((id) => held.includes(id))) return;
      const listed = [...new Set([...held, ...ids])];
      const written = await this._brain.run(
        read === null
          ? `UPDATE ${this._brain.tables.memory_scopes} SET rebuild_sources = ? WHERE ${where} AND rebuild_sources IS NULL`
          : `UPDATE ${this._brain.tables.memory_scopes} SET rebuild_sources = ? WHERE ${where} AND rebuild_sources = ?`,
        read === null ? [JSON.stringify(listed), ...key] : [JSON.stringify(listed), ...key, read],
      );
      if (written.changes > 0) return;
    }
    throw new Error(`Memory.addRebuildSources: the scope's list changed under each of ${REBUILD_SOURCES_ATTEMPTS} writes`);
  }

  /** The live traces of one scope a registry row lists in `rebuild_sources`, a page's chunks left out. */
  private async _rebuildSourceTraces(scopeId: string, listed: string): Promise<MemoryTrace[]> {
    const ids = rebuildSourceIds(listed);
    const traces: MemoryTrace[] = [];
    for (let offset = 0; offset < ids.length; offset += 400) {
      const slice = ids.slice(offset, offset + 400);
      const rows = await this._brain.all<TraceRow>(
        `SELECT id, type, scope, content, embedding, strength, created_at,
                last_accessed, retrieval_count, tags, emotions, metadata, deleted
           FROM ${this._brain.tables.memory_traces}
          WHERE brain_id = ? AND deleted = 0 AND scope = ? AND scope_id = ? AND id IN (${slice.map(() => '?').join(', ')})`,
        [this._brain.brainId, CONVERSATION_SCOPE, scopeId, ...slice],
      );
      for (const row of rows) {
        if (!isPageChunkTags(row.tags) && !isQuarantinedFromSemanticPromotion(row)) traces.push(this._buildCompileTrace(row));
      }
    }
    return traces;
  }

  /** The wiki attached by the agent at boot: a page store per conversation scope, and the compiler. */
  private _wiki?: AttachedWiki;
  private readonly _attachedOperatorWikis = new Map<string, 'folder' | 'adapter'>();

  /**
   * Attach a wiki: a page store per conversation scope, a compiler, and its two optional hooks. Called by the
   * agent at boot. Idempotent (last call wins).
   */
  attachWiki(wiki: AttachedWiki): void {
    this._wiki = wiki;
  }

  /**
   * Compile new traces into wiki pages, one conversation scope at a time: each scope's traces go to the compiler
   * with that scope's own page store, and each scope keeps its own watermark, `compiled_at` in its row of
   * `memory_scopes`. No-op when no wiki is attached.
   *
   * Only the scopes of a user or a session are compiled; the operator's scope never is. For each scope the traces
   * stored after its watermark are read oldest first, in batches. The scope's own page chunks (tagged `wiki`) are
   * left out, so a scope whose only new traces are its chunks makes no model call. The watermark then moves to the
   * newest trace of the batch read, not to wall-clock now.
   *
   * A scope whose compile throws keeps its watermark where it was, so the next compile takes up the same traces,
   * and the other scopes go on. When the wiki's `compileSkipReasonOf` names a reason for the error, such as a spend
   * budget's refusal, the scope is skipped; any other error is thrown once every scope has run, the first of them
   * when several scopes failed. A scope the wiki's `beforeScopeCompile` skips keeps its watermark too. Each reason a
   * scope was skipped for is logged once a call, as one `memory.compile_skipped` line that names no scope.
   *
   * @param opts.reason - What triggered this compile (telemetry + compiler hint).
   * @param opts.scopes - The scope ids to compile. Unset: every user or session scope that holds a trace newer than
   *   its watermark. An id with no registry row, and the operator's, is left out. An empty list compiles nothing.
   * @returns The pages written, the traces consumed and the conflicts, summed over the scopes that compiled.
   */
  async compileWiki(opts?: {
    reason?: 'consolidation' | 'session-end' | 'explicit';
    scopes?: readonly string[];
  }): Promise<CompileResult> {
    this._refuseOnceClosed();
    await this._initPromise;
    const aggregate: CompileResult = { pagesWritten: [], tracesConsumed: 0, conflicts: [] };
    const wiki = this._wiki;
    if (!wiki) return aggregate;

    const reason = opts?.reason ?? 'explicit';
    const skipped = new Set<CompileSkipReason>();
    let failed = false;
    let failure: unknown;
    for (const target of await this._scopesToCompile(opts?.scopes, wiki.validateStoredDay)) {
      try {
        const compileScope = () =>
          this._oneScopeChangeAtATime(target.scopeId, () => this._compileScope(wiki, target, reason, aggregate));
        const skip = await (wiki.runScope ? wiki.runScope(target.scopeId, compileScope) : compileScope());
        if (skip) skipped.add(skip);
      } catch (error) {
        const why = wiki.compileSkipReasonOf?.(error);
        if (why) {
          skipped.add(why);
        } else if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
    for (const why of skipped) memoryLog.warn('memory.compile_skipped', { reason: why });
    if (failed) throw failure;
    return aggregate;
  }

  /**
   * The user and session scopes a compile runs over, each with its watermark: the scopes named, or, with none
   * named, every one that holds a live trace newer than its watermark or names traces a page is to be rebuilt from
   * (`rebuild_sources`). A scope is matched by equality on its id.
   */
  private async _scopesToCompile(
    scopes: readonly string[] | undefined,
    validateStoredDay = false,
  ): Promise<Array<{ scopeId: string; compiledAt: number }>> {
    const brainId = this._brain.brainId;
    type Row = { scope_id: string; compiled_at: number | string | null };
    // A BIGINT column can come back as text (Postgres): the watermark is read through Number().
    const target = (row: Row) => ({ scopeId: row.scope_id, compiledAt: row.compiled_at === null || row.compiled_at === undefined ? 0 : Number(row.compiled_at) });
    if (scopes === undefined) {
      const rows = await this._brain.all<Row>(
        `SELECT s.scope_id AS scope_id, s.compiled_at AS compiled_at
           FROM ${this._brain.tables.memory_scopes} s
          WHERE s.brain_id = ? AND s.scope = ? AND s.kind IN ('user', 'session')
            AND (s.rebuild_sources IS NOT NULL OR EXISTS (
              SELECT 1 FROM ${this._brain.tables.memory_traces} t
               WHERE t.brain_id = s.brain_id AND t.scope = s.scope AND t.scope_id = s.scope_id
                 AND t.deleted = 0 AND (t.created_at > COALESCE(s.compiled_at, 0)
                   ${validateStoredDay ? 'OR t.created_at IS NULL' : ''})))
          ORDER BY s.scope_id`,
        [brainId, CONVERSATION_SCOPE],
      );
      return rows.map(target);
    }
    const targets: Array<{ scopeId: string; compiledAt: number }> = [];
    for (const scopeId of new Set(scopes)) {
      if (typeof scopeId !== 'string' || scopeId === '') continue;
      const row = await this._brain.get<Row>(
        `SELECT scope_id, compiled_at FROM ${this._brain.tables.memory_scopes}
          WHERE brain_id = ? AND scope = ? AND scope_id = ? AND kind IN ('user', 'session')`,
        [brainId, CONVERSATION_SCOPE, scopeId],
      );
      if (row) targets.push(target(row));
    }
    return targets;
  }

  /** Counts a write stamped `at` as not yet stored, for every facade of this store, until the returned call. */
  private _holdUnstored(at: number): () => void {
    const unstored = coordinationOf(this._brain.coordinationToken).unstored;
    unstored.set(at, (unstored.get(at) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (unstored.get(at) ?? 1) - 1;
      if (left > 0) unstored.set(at, left);
      else unstored.delete(at);
    };
  }

  /**
   * Marks a compile read as begun and returns the time it reads below: the earliest write any facade of this store
   * in this process stamped itself and has not yet stored (a time a writer named is not counted), else the instant after the read began. Every trace stamped before that
   * time is stored, and every trace stamped from now on is later than any the read returns. A trace whose writer named
   * a time after the read began (`remember({ createdAt })` ahead of the clock) is left for a compile that begins after
   * it, so the watermark never passes the time the next trace this facade stamps gets. Writers in other processes are
   * not ordered by it.
   */
  private _beginCompileRead(): number {
    const fence = coordinationOf(this._brain.coordinationToken);
    fence.compileReadAt = Math.max(Date.now(), fence.compileReadAt, fence.lastConversationStamp);
    let bound = fence.compileReadAt + 1;
    for (const at of fence.unstored.keys()) if (at < bound) bound = at;
    return bound;
  }

  /**
   * The live traces of one conversation scope stamped after `sinceMs` and before `belowMs`, oldest first and in id
   * order within one millisecond; at most `limit`, or every one stamped at `exactlyMs` when it is given.
   */
  private async _compileTraces(
    scopeId: string,
    range: { sinceMs: number; belowMs: number; limit: number } | { exactlyMs: number },
  ): Promise<MemoryTrace[]> {
    const select = `SELECT id, type, scope, content, embedding, strength, created_at,
              last_accessed, retrieval_count, tags, emotions, metadata, deleted
         FROM ${this._brain.tables.memory_traces}
        WHERE brain_id = ? AND deleted = 0 AND scope = ? AND scope_id = ?`;
    const base = [this._brain.brainId, CONVERSATION_SCOPE, scopeId];
    const rows =
      'exactlyMs' in range
        ? await this._brain.all<TraceRow>(`${select} AND created_at = ? ORDER BY id ASC`, [...base, range.exactlyMs])
        : Number.isFinite(range.belowMs)
          ? await this._brain.all<TraceRow>(
              `${select} AND created_at > ? AND created_at < ? ORDER BY created_at ASC, id ASC LIMIT ?`,
              [...base, range.sinceMs, range.belowMs, range.limit],
            )
          : await this._brain.all<TraceRow>(`${select} AND created_at > ? ORDER BY created_at ASC, id ASC LIMIT ?`, [
              ...base,
              range.sinceMs,
              range.limit,
            ]);
    return rows.map((row) => this._buildCompileTrace(row));
  }

  /**
   * Compiles one scope from its watermark on, adding what its compiles return to `aggregate`, and moves the
   * watermark past each batch it compiled.
   *
   * A batch never ends inside a millisecond: when the limit would cut one, the traces of that millisecond wait for
   * the next batch, or, when the whole batch shares one, every trace of it is read. The read stops below any write
   * this facade stamped and is still storing, and at the time it began, so the watermark never passes a trace it
   * stamped that is stored after the read, nor the time the next trace this facade stamps gets. A trace whose writer
   * named its time is not waited for: its writer names it for the next compile.
   *
   * @returns The reason the wiki's `beforeScopeCompile` skipped the scope for; undefined when it was not skipped.
   * @throws Whatever the hook, the compiler or the store throws; the watermark then stays where the last compiled
   *   batch left it.
   */
  private async _compileScope(
    wiki: AttachedWiki,
    target: { scopeId: string; compiledAt: number },
    reason: 'consolidation' | 'session-end' | 'explicit',
    aggregate: CompileResult,
  ): Promise<CompileSkipReason | undefined> {
    const BATCH = 500;
    const { scopeId } = target;
    // The watermark is read here, in the scope's turn: a compile that waited for another compile of the scope starts
    // where that one left it, and sends none of the same traces to the model again. A scope deleted meanwhile is done.
    const current = await this._brain.get<{ compiled_at: number | string | null; rebuild_sources: string | null }>(
      `SELECT compiled_at, rebuild_sources FROM ${this._brain.tables.memory_scopes} WHERE brain_id = ? AND scope = ? AND scope_id = ?`,
      [this._brain.brainId, CONVERSATION_SCOPE, scopeId],
    );
    if (!current) return undefined;
    if (wiki.validateStoredDay && await this._brain.get(
      `SELECT 1 FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND scope = ? AND scope_id = ?
        AND deleted = 0 AND created_at IS NULL LIMIT 1`,
      [this._brain.brainId, CONVERSATION_SCOPE, scopeId],
    )) return 'invalid_page';
    const store = wiki.storeFor(scopeId);
    let sinceMs = current.compiled_at === null || current.compiled_at === undefined ? 0 : Number(current.compiled_at);
    // The traces a deleted page is to be rebuilt from: read by id, beside the traces after the watermark, in the
    // scope's first batch. They stay listed until a batch that holds them has compiled.
    const listed = current.rebuild_sources ?? null;
    let rebuild: MemoryTrace[] = listed === null ? [] : await this._rebuildSourceTraces(scopeId, listed);
    let rebuildPending = listed !== null;
    for (;;) {
      const belowMs = this._beginCompileRead();
      const read = await this._compileTraces(scopeId, { sinceMs, belowMs, limit: BATCH });
      if (read.length === 0 && !rebuildPending) break;
      const full = read.length === BATCH;
      let batch = read;
      if (full) {
        const last = Number(read[read.length - 1].createdAt);
        const before = read.filter((trace) => Number(trace.createdAt) < last);
        batch = before.length > 0 ? before : await this._compileTraces(scopeId, { exactlyMs: last });
      }

      // The scope's own page chunks are never compiled back into its pages.
      let traces = batch.filter((trace) => !trace.tags.includes('wiki'));
      if (rebuildPending) {
        // Each trace once, oldest first.
        const inBatch = new Set(traces.map((trace) => trace.id));
        traces = [...rebuild.filter((trace) => !inBatch.has(trace.id)), ...traces].sort(
          (a, b) => Number(a.createdAt) - Number(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
      }
      // Advance the watermark over the original batch, including episodes withheld from compilation.
      traces = traces.filter((trace) => !isQuarantinedFromSemanticPromotion(trace));
      if (traces.length > 0) {
        if (wiki.validateStoredDay && traces.some((trace) => wikiUtcDay(trace.createdAt) === undefined)) return 'invalid_page';
        let llm: ((prompt: string) => Promise<string>) | undefined;
        if (wiki.beforeScopeCompile) {
          const answer = await wiki.beforeScopeCompile(scopeId, traces);
          if ('skip' in answer) return answer.skip;
          traces = answer.traces;
          llm = answer.llm;
        }
        const result = await wiki.compiler.compile({ traces, reason, store, ...(llm ? { llm } : {}) });
        aggregate.pagesWritten.push(...result.pagesWritten);
        aggregate.tracesConsumed += result.tracesConsumed;
        aggregate.conflicts.push(...result.conflicts);
      }

      if (rebuildPending) {
        // The listed traces are compiled: the list is cleared while it still holds what was read, so ids another
        // writer added meanwhile wait for the next compile.
        await this._brain.run(
          `UPDATE ${this._brain.tables.memory_scopes} SET rebuild_sources = NULL
            WHERE brain_id = ? AND scope = ? AND scope_id = ? AND rebuild_sources = ?`,
          [this._brain.brainId, CONVERSATION_SCOPE, scopeId, listed],
        );
        rebuildPending = false;
        rebuild = [];
      }
      if (batch.length === 0) break;

      // A trace stored meanwhile, by an import or another writer, under a time the batch spans is read next time: the
      // watermark stops just before the oldest such trace.
      const newest = batch.reduce((latest, trace) => Math.max(latest, Number(trace.createdAt)), sinceMs);
      const compiledIds = new Set(batch.map((trace) => trace.id));
      const stored = await this._brain.all<{ id: string; created_at: number | string; tags: string }>(
        `SELECT id, created_at, tags FROM ${this._brain.tables.memory_traces}
          WHERE brain_id = ? AND deleted = 0 AND scope = ? AND scope_id = ? AND created_at > ? AND created_at <= ?`,
        [this._brain.brainId, CONVERSATION_SCOPE, scopeId, sinceMs, newest],
      );
      const unread = stored
        .filter((row) => !compiledIds.has(row.id) && !isPageChunkTags(row.tags))
        .map((row) => Number(row.created_at));
      const watermark = unread.length > 0 ? Math.min(...unread) - 1 : newest;
      // Moved only from the value this compile started from: an import that moved it back meanwhile keeps its value,
      // and the compile of this scope stops here.
      const moved = await this._brain.run(
        `UPDATE ${this._brain.tables.memory_scopes} SET compiled_at = ?
          WHERE brain_id = ? AND scope = ? AND scope_id = ? AND COALESCE(compiled_at, 0) = ?`,
        [watermark, this._brain.brainId, CONVERSATION_SCOPE, scopeId, sinceMs],
      );
      if (moved.changes === 0 || watermark < newest) break;
      sinceMs = watermark;

      if (!full) break;
    }
    return undefined;
  }

  // =========================================================================
  // Document ingestion
  // =========================================================================

  /**
   * Ingest documents from a file, directory, or URL.
   *
   * Workflow:
   * 1. Detect source type (file, directory, or URL).
   * 2. Load document(s) using the appropriate loader.
   * 3. Chunk each document using the configured strategy.
   * 4. For each chunk: insert into `document_chunks`, create a memory trace.
   * 5. Record the document in the `documents` table.
   *
   * @param source  - File path, directory path, or URL.
   * @param options - Optional ingestion settings (recursive, include/exclude globs).
   * @returns Summary of the ingestion run.
   */
  async ingest(source: string, options?: IngestOptions): Promise<IngestResult> {
    this._refuseOnceClosed();
    await this._initPromise;

    const result: IngestResult = {
      succeeded: [],
      failed: [],
      chunksCreated: 0,
      tracesCreated: 0,
    };

    const chunking = {
      strategy: (this._config.ingestion?.chunkStrategy ?? 'semantic') as 'fixed' | 'semantic' | 'hierarchical' | 'layout',
      chunkSize: this._config.ingestion?.chunkSize ?? 512,
      chunkOverlap: this._config.ingestion?.chunkOverlap ?? 64,
    };
    const { loaderRegistry, folderScanner } = await this._ensureIngestionTools();
    const urlLoader = new UrlLoader(loaderRegistry, { fetchDocument: this._config.ingestion?.fetchDocument ?? fetchPublicDocument });

    try {
      // Detect source type.
      const fsModule = await _getFs();
      const stat = await fsModule.stat(source).catch(() => null);

      if (stat?.isDirectory()) {
        // Directory scan.
        const scanResult = await folderScanner.scan(source, {
          recursive: options?.recursive ?? true,
          include: options?.include,
          exclude: options?.exclude,
          onProgress: options?.onProgress
            ? (file, index, total) => options.onProgress!(index, total, file)
            : undefined,
        });

        result.succeeded.push(...scanResult.succeeded);
        result.failed.push(...scanResult.failed);

        // Chunk and store each loaded document.
        for (const doc of scanResult.documents) {
          try {
            await this._ingestLoadedDocument(doc.metadata.source ?? source, doc, chunking, result);
          } catch (err) {
            result.failed.push({
              path: doc.metadata.source ?? source,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } else if (stat?.isFile()) {
        // Single file.
        try {
          const doc = await loaderRegistry.loadFile(source);
          result.succeeded.push(source);
          await this._ingestLoadedDocument(source, doc, chunking, result);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          result.failed.push({ path: source, error: message });
        }
      } else if (urlLoader.canLoad(source)) {
        try {
          const doc = await urlLoader.load(source);
          result.succeeded.push(source);
          await this._ingestLoadedDocument(source, doc, chunking, result);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          result.failed.push({ path: source, error: message });
        }
      } else {
        // Unknown source.
        result.failed.push({
          path: source,
          error: `Source "${source}" is not a file, directory, or supported URL.`,
        });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      result.failed.push({ path: source, error: message });
    }

    return result;
  }

  private async _ensureIngestionTools(): Promise<{
    loaderRegistry: LoaderRegistry;
    folderScanner: FolderScanner;
  }> {
    if (this._loaderRegistry && this._folderScanner) {
      return {
        loaderRegistry: this._loaderRegistry,
        folderScanner: this._folderScanner,
      };
    }

    if (!this._ingestionToolsPromise) {
      this._ingestionToolsPromise = (async () => {
        const [{ LoaderRegistry }, { FolderScanner }] = await Promise.all([
          import('../ingestion/LoaderRegistry.js'),
          import('../ingestion/FolderScanner.js'),
        ]);

        const loaderRegistry = this._loaderRegistry ?? new LoaderRegistry();
        const folderScanner = this._folderScanner ?? new FolderScanner(loaderRegistry);

        this._loaderRegistry = loaderRegistry;
        this._folderScanner = folderScanner;

        return { loaderRegistry, folderScanner };
      })();
    }

    try {
      return await this._ingestionToolsPromise;
    } finally {
      this._ingestionToolsPromise = null;
    }
  }

  // =========================================================================
  // Knowledge graph
  // =========================================================================

  /**
   * Add or update an entity in the knowledge graph.
   *
   * Delegates to `SqlKnowledgeGraph.upsertEntity()`. Accepts a partial
   * entity; `id`, `createdAt`, and `updatedAt` are auto-generated when omitted.
   *
   * @param entity - Partial entity descriptor.
   * @returns The complete, persisted entity.
   */
  async addEntity(
    entity: Partial<KnowledgeEntity>,
  ): Promise<KnowledgeEntity> {
    this._refuseOnceClosed();
    await this._initPromise;

    return this._knowledgeGraph.upsertEntity({
      type: entity.type ?? 'concept',
      label: entity.label ?? '',
      properties: entity.properties ?? {},
      confidence: entity.confidence ?? 1.0,
      source: entity.source ?? {
        type: 'system',
        timestamp: new Date().toISOString(),
      },
      embedding: entity.embedding,
      ownerId: entity.ownerId,
      tags: entity.tags,
      metadata: entity.metadata,
      ...(entity.id ? { id: entity.id } : {}),
    });
  }

  /**
   * Add or update a relation (edge) in the knowledge graph.
   *
   * Delegates to `SqlKnowledgeGraph.upsertRelation()`. Accepts a partial
   * relation; `id` and `createdAt` are auto-generated when omitted.
   *
   * @param relation - Partial relation descriptor.
   * @returns The complete, persisted relation.
   */
  async addRelation(
    relation: Partial<KnowledgeRelation>,
  ): Promise<KnowledgeRelation> {
    this._refuseOnceClosed();
    await this._initPromise;

    return this._knowledgeGraph.upsertRelation({
      sourceId: relation.sourceId ?? '',
      targetId: relation.targetId ?? '',
      type: relation.type ?? 'related_to',
      label: relation.label ?? '',
      weight: relation.weight ?? 1.0,
      bidirectional: relation.bidirectional ?? false,
      confidence: relation.confidence ?? 1.0,
      source: relation.source ?? {
        type: 'system',
        timestamp: new Date().toISOString(),
      },
      properties: relation.properties,
      validFrom: relation.validFrom,
      validTo: relation.validTo,
      ...(relation.id ? { id: relation.id } : {}),
    });
  }

  /**
   * Access the underlying IKnowledgeGraph implementation.
   *
   * Useful for advanced queries (traversal, semantic search, neighbourhood
   * lookups) that are not exposed on the facade directly.
   */
  get graph(): IKnowledgeGraph {
    return this._knowledgeGraph;
  }

  // =========================================================================
  // Self-improvement
  // =========================================================================

  /**
   * Run one consolidation cycle (prune, merge, strengthen, derive, compact,
   * re-index).
   *
   * @param options - Optional topic filter (reserved for future use).
   * @returns Statistics from the consolidation run.
   * @throws {Error} When `selfImprove` was set to `false` in the config.
   */
  async consolidate(options?: { topic?: string }): Promise<ConsolidationResult> {
    await this._initPromise;

    if (!this._consolidationLoop) {
      throw new Error(
        'Memory.consolidate(): self-improvement is disabled. ' +
        'Set selfImprove: true in the MemoryConfig to enable consolidation.',
      );
    }

    const consolidation = await this._consolidationLoop.run(this._config.consolidation);
    if (this._wiki) {
      await this.compileWiki({ reason: 'consolidation' });
    }
    return consolidation;
  }

  /**
   * Record retrieval feedback for a memory trace.
   *
   * The feedback is persisted asynchronously. This method returns a Promise
   * that resolves once the feedback has been written.
   *
   * @param traceId - The ID of the trace being evaluated.
   * @param signal  - Whether the trace was `'used'` or `'ignored'` by the LLM.
   * @param query   - Optional retrieval context, typically the original user query.
   */
  async feedback(traceId: string, signal: 'used' | 'ignored', query?: string): Promise<void> {
    if (!this._feedbackSignal) return;

    try {
      const now = Date.now();
      const brainId = this._brain.brainId;
      const row = await this._brain.get<TraceRow>(
        `SELECT id, type, scope, content, embedding, strength, created_at,
                last_accessed, retrieval_count, tags, emotions, metadata, deleted
         FROM ${this._brain.tables.memory_traces}
         WHERE brain_id = ? AND id = ?
         LIMIT 1`,
        [brainId, traceId],
      );

      await this._brain.run(
        `INSERT INTO ${this._brain.tables.retrieval_feedback} (brain_id, trace_id, signal, query, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [brainId, traceId, signal, query ?? null, now],
      );

      if (!row) return;

      if (signal === 'used') {
        const update = updateOnRetrieval(traceOfRow(row), now);
        const metadata = JSON.stringify(
          withPersistedDecayState(parseTraceMetadata(row.metadata), {
            stability: update.stability,
            accessCount: update.accessCount,
            reinforcementInterval: update.reinforcementInterval,
            nextReinforcementAt: update.nextReinforcementAt,
          }),
        );
        await this._brain.run(
          `UPDATE ${this._brain.tables.memory_traces}
           SET strength = ?, last_accessed = ?, retrieval_count = ?, metadata = ?
           WHERE brain_id = ? AND id = ?`,
          [
            update.encodingStrength,
            update.lastAccessedAt,
            update.retrievalCount,
            metadata,
            brainId,
            traceId,
          ],
        );
        return;
      }

      const penalty = penalizeUnused(traceOfRow(row), now);
      const existingDecay = readPersistedDecayState(parseTraceMetadata(row.metadata), row.retrieval_count);
      const metadata = JSON.stringify(
        withPersistedDecayState(parseTraceMetadata(row.metadata), {
          stability: penalty.stability,
          accessCount: existingDecay.accessCount,
          reinforcementInterval: existingDecay.reinforcementInterval,
          ...(existingDecay.nextReinforcementAt !== undefined
            ? { nextReinforcementAt: existingDecay.nextReinforcementAt }
            : {}),
        }),
      );
      await this._brain.run(
        `UPDATE ${this._brain.tables.memory_traces}
         SET strength = ?, last_accessed = ?, metadata = ?
         WHERE brain_id = ? AND id = ?`,
        [penalty.encodingStrength, penalty.lastAccessedAt, metadata, brainId, traceId],
      );
    } catch {
      // Explicit feedback is best-effort; the caller should not fail on analytics updates.
    }
  }

  /**
   * Detect and persist used/ignored feedback for a batch of injected traces
   * based on the assistant's final response text.
   *
   * This is the high-level bridge used by long-term-memory integrations that
   * already know which traces were injected into the prompt.
   */
  async feedbackFromResponse(
    injectedTraces: MemoryTrace[],
    response: string,
    query?: string,
  ): Promise<RetrievalFeedback[]> {
    if (!this._feedbackSignal) return [];
    return this._feedbackSignal.detect(injectedTraces, response, query);
  }

  // =========================================================================
  // Import / Export
  // =========================================================================

  /**
   * Export the memory store to a file or directory.
   *
   * Format is detected from `options.format` or the file extension:
   * - `.json` -> JSON
   * - `.sqlite` / `.db` -> a new SQLite file holding this brain's own rows
   * - directory path -> Markdown or Obsidian (based on `options.format`)
   *
   * A SQLite export writes this brain's rows of every portable table, from a
   * SQLite or a Postgres brain; another brain in the same database is left
   * out. Nothing may exist at `outputPath` yet.
   *
   * A Markdown or Obsidian export writes one file per trace, in folders named
   * after the trace's scope and type, and leaves out a trace whose scope, type
   * or id is not a safe file or folder name, whose place in the export folder
   * holds a link, symbolic or hard, or anything but a regular file, or whose
   * file would be an older trace's, where names ignore case or by the file
   * system's own reckoning; the result lists each one left out. No file is
   * written outside the export folder.
   *
   * @param outputPath - Path to write the export to.
   * @param options    - Optional format and content controls.
   * @returns The traces the export left out, with the reason for each.
   */
  async export(outputPath: string, options?: ExportOptions): Promise<ExportResult> {
    await this._initPromise;

    const format = await this._detectExportFormat(outputPath, options);

    switch (format) {
      case 'json': {
        const { JsonExporter } = await import('../JsonExporter.js');
        const exporter = new JsonExporter(this._brain);
        if (this._replaysBeforeExport()) {
          // The file is written once the transaction its rows were read in has committed.
          const text = await this._afterReplay(() => exporter.exportToString(options));
          await exporter.writeExport(outputPath, text);
          return { refused: [] };
        }
        await exporter.export(outputPath, options);
        return { refused: [] };
      }
      case 'markdown': {
        const { MarkdownExporter } = await import('../MarkdownExporter.js');
        const exporter = new MarkdownExporter(this._brain);
        return exporter.export(outputPath, options);
      }
      case 'obsidian': {
        const { ObsidianExporter } = await import('../ObsidianExporter.js');
        const exporter = new ObsidianExporter(this._brain);
        return exporter.export(outputPath, options);
      }
      case 'sqlite': {
        const { SqliteExporter } = await import('../SqliteExporter.js');
        const exporter = new SqliteExporter(this._brain);
        if (this._replaysBeforeExport()) {
          const fs = await import('node:fs/promises');
          // Refused before the replay, as an export refuses a target that is already there.
          if (await fs.lstat(outputPath).then(() => true, () => false)) {
            throw new Error(`Brain.exportToSqlite: target already exists: ${outputPath}`);
          }
          // The file is made under a name of its own and moved into place once the transaction its rows were read in
          // has committed: a replay that fails, or a commit that fails, leaves no file at the target.
          const staged = `${outputPath}.staged-${uuid()}`;
          try {
            await this._afterReplay(() => exporter.export(staged, options));
            await publishWithoutReplacing(staged, outputPath);
          } catch (error) {
            await fs.rm(staged, { force: true }).catch(() => undefined);
            throw error;
          }
          return { refused: [] };
        }
        await exporter.export(outputPath, options);
        return { refused: [] };
      }
      default: {
        throw new Error(`Memory.export(): unsupported format "${format}".`);
      }
    }
  }

  /**
   * Import memory data from a file or directory.
   *
   * Format is detected from `options.format`, the file extension, or by
   * inspecting the content.
   *
   * A SQLite source is read one brain at a time: a file whose rows carry
   * several brain ids imports nothing, and `errors` names the ids.
   *
   * @param source  - Path to the import source (file or directory).
   * @param options - Optional format hint and dedup settings.
   * @returns Summary of the import operation.
   */
  async importFrom(source: string, options?: ImportOptions): Promise<ImportResult> {
    this._refuseOnceClosed();
    await this._initPromise;

    const format = await this._detectImportFormat(source, options);
    let result: ImportResult;
    // The SQLite and Obsidian importers rebuild the full-text index
    // themselves, once, after an import that inserted a trace or added new
    // tags to one.
    let importerRebuildsFullText = false;

    switch (format) {
      case 'json': {
        const { JsonImporter } = await import('../JsonImporter.js');
        result = await new JsonImporter(this._brain).import(source, options);
        break;
      }
      case 'markdown': {
        const { MarkdownImporter } = await import('../MarkdownImporter.js');
        result = await new MarkdownImporter(this._brain).import(source, options);
        break;
      }
      case 'obsidian': {
        const { ObsidianImporter } = await import('../ObsidianImporter.js');
        result = await new ObsidianImporter(this._brain).import(source, options);
        importerRebuildsFullText = true;
        break;
      }
      case 'sqlite': {
        const { SqliteImporter } = await import('../SqliteImporter.js');
        result = await new SqliteImporter(this._brain).import(source, options);
        importerRebuildsFullText = true;
        break;
      }
      case 'chatgpt': {
        const { ChatGptImporter } = await import('../ChatGptImporter.js');
        result = await new ChatGptImporter(this._brain).import(source, options);
        break;
      }
      case 'csv': {
        const { CsvImporter } = await import('../CsvImporter.js');
        result = await new CsvImporter(this._brain).import(source, options);
        break;
      }
      default:
        result = { imported: 0, skipped: 0, errors: [`Unsupported import format: "${format}"`] };
        break;
    }

    if (result.imported > 0) {
      if (!importerRebuildsFullText) {
        await this._rebuildFtsIndex();
      }
      await this._rebuildHnswIndex();
      // An importer writes trace rows itself: a conversation scope it filed gets its registry row here.
      await registerUnregisteredConversationScopes(this._brain, this._brain.brainId, this._brain.tables);
    }

    return result;
  }

  /**
   * Import memory data from a string without filesystem access.
   *
   * Supports JSON and CSV formats. Useful in browser environments or when
   * the data is already in memory.
   *
   * @param content - The raw string content to import.
   * @param format  - The format of the content: `'json'` or `'csv'`.
   * @param options - Optional deduplication controls.
   * @returns Summary of the import operation.
   */
  async importFromString(
    content: string,
    format: 'json' | 'csv',
    options?: Pick<ImportOptions, 'dedup'>,
  ): Promise<ImportResult> {
    this._refuseOnceClosed();
    await this._initPromise;

    let result: ImportResult;
    if (format === 'json') {
      const { JsonImporter } = await import('../JsonImporter.js');
      result = await new JsonImporter(this._brain).importFromString(content, options);
    } else {
      const { CsvImporter } = await import('../CsvImporter.js');
      result = await new CsvImporter(this._brain).importFromString(content, options);
    }

    if (result.imported > 0) {
      await this._rebuildFtsIndex();
      await this._rebuildHnswIndex();
      // An importer writes trace rows itself: a conversation scope it filed gets its registry row here.
      await registerUnregisteredConversationScopes(this._brain, this._brain.brainId, this._brain.tables);
    }

    return result;
  }

  /**
   * Export the full brain state as a JSON string without filesystem access.
   *
   * Useful in browser environments or when the data needs to be sent over
   * a network connection.
   *
   * @param options - Optional export configuration (embeddings, conversations).
   * @returns Pretty-printed JSON string of the full brain payload.
   */
  async exportToString(options?: ExportOptions): Promise<string> {
    await this._initPromise;
    const { JsonExporter } = await import('../JsonExporter.js');
    const exporter = new JsonExporter(this._brain);
    return this._afterReplay(() => exporter.exportToString(options));
  }

  /** Whether an export of this store first deletes again what its ledger covers: a PostgreSQL store with a ledger. */
  private _replaysBeforeExport(): boolean {
    return this._forgotten?.barrierStore !== undefined;
  }

  /**
   * Runs an export's read of a PostgreSQL store that has a forgotten-user ledger, so that what `read` returns holds
   * nothing the ledger covers. On any other store `read` runs as it is.
   *
   * 1. The replay: the store's write barrier is held exclusively, the ledger is brought up to date from its copy, and
   *    every row the store still holds of a forgotten subject and every trace the ledger records as deleted is deleted
   *    again ({@link _replayForgotten}). A digest of what the replay read is kept ({@link ForgottenLedger.replayInputs}).
   * 2. The shared read: a new `REPEATABLE READ` transaction holds the barrier shared, beside the guarded writers of
   *    every process, which go on while the export reads. Its first query reads the ledger's digest again; when it is
   *    the one the replay left, no tombstone, marker or kept correction was written since, and `read` reads the store
   *    in that transaction. A guarded write that commits meanwhile is of a subject the ledger did not cover when it
   *    checked, and lands after the transaction's snapshot or before it, whole.
   * 3. When the digest differs (a tombstone was written between the two transactions), the barrier is held
   *    exclusively in one `REPEATABLE READ` transaction that reconciles, replays and reads, so no write of any process
   *    lands between the replay and the read.
   *
   * `read`'s result is returned once its transaction has committed.
   *
   * A writer that does not take the barrier (a facade without a ledger on the same tables) can change a row after the
   * snapshot of step 3; the replay's delete of that row then fails with a serialization failure (`40001`), or
   * PostgreSQL ends a deadlock between the two by aborting this transaction (`40P01`). Either is a write conflict:
   * the attempt is rolled back, nothing is returned, and a new attempt reconciles, replays and reads again. After
   * the third attempt in a row that ends this way, the database's error is thrown as it is.
   *
   * An export starts outside any holder of the store's write barrier. Inside one it would join that holder's
   * transaction and hand back what it read before that transaction has committed; a holder that then fails rolls the
   * replay back while the caller already holds the export. Such a call is refused before anything is read.
   *
   * @throws {ForgottenLedgerError} `KEY_REQUIRED` when the ledger holds the marker of a tombstone key the store was
   *   not opened with: nothing is read, and nothing is returned.
   * @throws Error when the caller's work holds the store's write barrier: nothing is read, and nothing is returned.
   */
  private async _afterReplay<T>(read: () => Promise<T>): Promise<T> {
    const ledger = this._forgotten;
    const store = ledger?.barrierStore;
    if (ledger === undefined || store === undefined) return read();
    if (heldBarrier(store) !== undefined) {
      throw new Error(
        "Memory: an export of a PostgreSQL store with a forgotten-user ledger starts outside a holder of the store's write barrier",
      );
    }
    const replayed = await retryingWriteConflicts(() =>
      withBarrier(
        store,
        'exclusive',
        async () => {
          await this._replayForgotten(ledger);
          return ledger.replayInputs();
        },
        { ledger: true },
      ),
    );
    // No tombstone publisher runs beside a shared holder: the ledger's tables do not change while the read runs. The
    // snapshot is read only when the ledger is as the replay left it and the snapshot holds nothing the replay would
    // delete, such as a row a writer outside the barrier made between the two transactions.
    const shared = await withBarrier(
      store,
      'shared',
      async (): Promise<{ read: true; value: T } | { read: false }> =>
        (await ledger.replayInputs()) === replayed && !(await this._holdsCovered(ledger))
          ? { read: true, value: await read() }
          : { read: false },
      { isolation: 'repeatable read' },
    );
    if (shared.read) return shared.value;
    return retryingWriteConflicts(() =>
      withBarrier(
        store,
        'exclusive',
        async () => {
          await this._replayForgotten(ledger);
          return read();
        },
        { ledger: true, isolation: 'repeatable read' },
      ),
    );
  }

  /**
   * Deletes again what the ledger covers and the store still holds, in the caller's transaction, after bringing the
   * ledger up to date from its copy:
   *
   * - for each forgotten subject the Brain holds a conversation key of, each page under another key that lists one of
   *   the traces under such a key, then the traces, pages and registry row under every such key, whichever agent's;
   * - for each forgotten user a trace names as speaker or contributor, under another subject's key or under no conversation key,
   *   whether or not the Brain still holds a key of that user's: each page compiled from such a trace, then the traces;
   * - each trace the ledger records as deleted, after each page compiled from it.
   *
   * A page goes whole, after its other sources are named for its key's next compile to build it again from, as a
   * person's deletion and a correction do: no page outlives a trace its text came from. Rows a souled agent keeps
   * outside this Brain (its learning store, what open sessions hold) are that agent's own re-application's.
   *
   * @throws {ForgottenLedgerError} `KEY_REQUIRED` for a key marker of a key the ledger was not given.
   */
  private async _replayForgotten(ledger: ForgottenLedger): Promise<void> {
    await ledger.reconcile();
    if ((await ledger.size()) > 0) {
      const forgotten = forgottenOnce(ledger);
      for (const key of await this._conversationKeysHeld()) {
        const owner = parseConversationScopeKey(key)?.subject;
        if (owner === undefined || owner.kind === 'operator' || typeof owner.id !== 'string' || owner.id === '') continue;
        if (!(await forgotten({ kind: owner.kind, id: owner.id }))) continue;
        const ids = await this.tracesStoredBefore(CONVERSATION_SCOPE, key, Number.MAX_SAFE_INTEGER);
        // Found while the traces are still stored: a page under another person's key that lists one goes too.
        await this._deletePagesBuiltFrom(ids);
        await this.deleteTraces(ids, { documentChunks: 'delete' });
        await this.deletePageRows(key);
        await this.deleteScope(CONVERSATION_SCOPE, key);
      }
      for (const { scope, scope_id } of await this._forgottenReminderScopes(ledger)) {
        if ((await deleteScopeReminders(this._brain, scope, scope_id)) > 0) this._erasureOwed.deletes += 1;
      }
      // What a forgotten user said under scopes that are not theirs is found by the traces that name them, so a user
      // whose own keys are all gone is still reached. Their own keys were emptied above.
      for (const userId of await usersNamedByTraces(this._brain)) {
        if (!(await forgotten({ kind: 'user', id: userId }))) continue;
        const named = (await this.tracesNamingUser(userId)).map((trace) => trace.id);
        if (named.length === 0) continue;
        await this._deletePagesBuiltFrom(named);
        await this.deleteTraces(named, { documentChunks: 'delete' });
      }
    }
    const marked = await ledger.deletedTraceIds();
    if (marked.length === 0) return;
    // A page is found by the ids it lists, so one a compile wrote from a trace after the trace was deleted goes too.
    await this._deletePagesBuiltFrom(marked);
    const held = await this.storedTracesAmong(marked);
    if (held.length > 0) await this.deleteTraces(held.map((row) => row.id));
  }

  /** The export's read-only check also covers owners with no traces or registry rows. */
  private async _forgottenReminderScopes(ledger: ForgottenLedger) {
    const brain = this._brain;
    const rows = await brain.all<{ scope: string; scope_id: string }>(
      `SELECT DISTINCT scope, scope_id FROM ${brain.tables.prospective_items}
        WHERE brain_id = ? AND scope_id IS NOT NULL AND scope IN ('user', 'persona', 'thread')`,
      [brain.brainId],
    );
    const encoded = await this.scopeIdFormEncoded();
    const forgotten = forgottenOnce(ledger);
    const covered = [];
    for (const row of rows) {
      const owner = row.scope === 'thread' ? parseThreadSubject(row.scope_id) : parseScopeSubject(row.scope, row.scope_id, encoded);
      if (owner && owner !== 'unreadable' && ledger.namespaces.includes(owner.namespace) &&
          await forgotten({ kind: owner.kind, id: owner.id })) covered.push(row);
    }
    return covered;
  }

  /** The conversation keys the Brain holds in its registry, traces, reminders or pages. */
  private async _conversationKeysHeld(): Promise<Set<string>> {
    const keys = new Set<string>();
    for (const table of [this._brain.tables.memory_scopes, this._brain.tables.memory_traces, this._brain.tables.memory_pages, ...await reminderTables(this._brain)]) {
      const rows = await this._brain.all<{ scope_id: string | null }>(
        `SELECT DISTINCT scope_id FROM ${table} WHERE brain_id = ? AND scope = ?`,
        [this._brain.brainId, CONVERSATION_SCOPE],
      );
      for (const row of rows) if (typeof row.scope_id === 'string' && row.scope_id !== '') keys.add(row.scope_id);
    }
    return keys;
  }

  /**
   * Whether the store holds a row {@link _replayForgotten} would delete, read without deleting anything: a row under a
   * forgotten subject's conversation key, a trace that names a forgotten user, a trace the ledger records as deleted,
   * or a page that lists one. An export's shared read asks this in its own snapshot, so a row a writer outside the
   * barrier made between the export's replay and its read sends the export back to a replay.
   *
   * @throws {ForgottenLedgerError} `KEY_REQUIRED` for a key marker of a key the ledger was not given.
   */
  private async _holdsCovered(ledger: ForgottenLedger): Promise<boolean> {
    if ((await ledger.size()) > 0) {
      const forgotten = forgottenOnce(ledger);
      for (const key of await this._conversationKeysHeld()) {
        const owner = parseConversationScopeKey(key)?.subject;
        if (owner === undefined || owner.kind === 'operator' || typeof owner.id !== 'string' || owner.id === '') continue;
        if (await forgotten({ kind: owner.kind, id: owner.id })) return true;
      }
      if ((await this._forgottenReminderScopes(ledger)).length) return true;
      for (const userId of await usersNamedByTraces(this._brain)) if (await forgotten({ kind: 'user', id: userId })) return true;
    }
    const marked = await ledger.deletedTraceIds();
    if (marked.length === 0) return false;
    if ((await this.pagesCitingTraces(marked)).length > 0) return true;
    return (await this.storedTracesAmong(marked)).length > 0;
  }

  /**
   * Deletes each wiki page of a user's or a session's conversation key whose sources name one of `traceIds`
   * ({@link pagesCitingTraces}), after naming the page's other sources for that key's next compile to build the page
   * again from. The traces need not be stored any more.
   */
  private async _deletePagesBuiltFrom(traceIds: readonly string[]): Promise<void> {
    const gone = new Set(traceIds);
    const byKey = new Map<string, Array<{ id: string; sources: string[] }>>();
    for (const { scopeId, pageId, sources } of await this.pagesCitingTraces(traceIds)) {
      const pages = byKey.get(scopeId) ?? [];
      pages.push({ id: pageId, sources });
      byKey.set(scopeId, pages);
    }
    for (const [scopeId, pages] of byKey) {
      await deletePagesBuiltFrom({
        memory: this, scopeId, gone, pages,
        store: { deletePage: (id, only) => this.deletePageRows(scopeId, id, only) },
      });
    }
  }

  // =========================================================================
  // Tool integration
  // =========================================================================

  /**
   * Create runtime `ITool` instances backed by this memory facade's SQLite brain.
   *
   * This is the supported bridge from the standalone memory engine into
   * AgentOS tool registration. The returned tools share this `Memory`
   * instance's underlying SQLite database and consolidation loop.
   *
   * Typical usage:
   * ```ts
   * for (const tool of memory.createTools()) {
   *   await agentos.getToolOrchestrator().registerTool(tool);
   * }
   * ```
   *
   * Where a learning layer puts a turn's scope ids on a call, the tools file
   * and read under them and record each write in the layer's ledger, and
   * `memory_reflect` refuses (`withdrawn`); a host that registers the tools
   * itself leaves `memory_reflect` out (`includeReflect: false`).
   *
   * When self-improvement is disabled, `memory_reflect` is omitted because
   * there is no backing {@link ConsolidationLoop} instance.
   */
  createTools(options?: { includeReflect?: boolean }): ITool[] {
    // The four tools that write delete a trace's knowledge-graph copy with it, and take back a write a learning layer
    // does not keep, through this facade, so a trace's memory-graph node, index entry and knowledge-graph copy go with
    // its row.
    const tools: ITool[] = [
      new MemoryAddTool(this._brain, this),
      new MemoryUpdateTool(this._brain, this),
      new MemoryDeleteTool(this._brain, this),
      new MemoryMergeTool(this._brain, this),
      new MemorySearchTool(this._brain),
    ];

    const includeReflect = options?.includeReflect ?? true;
    if (includeReflect && this._consolidationLoop) {
      tools.push(new MemoryReflectTool(this._brain, this._consolidationLoop));
    }

    return tools;
  }

  // =========================================================================
  // Health
  // =========================================================================

  /**
   * Return a health snapshot of this brain.
   *
   * Queries aggregate statistics from this brain's rows of every table (a
   * database can hold several brains) and returns a {@link MemoryHealth}
   * report. Counts are read through `Number()`: Postgres returns `COUNT(*)`
   * and `BIGINT` columns as strings.
   */
  async health(): Promise<MemoryHealth> {
    await this._initPromise;
    const brainId = this._brain.brainId;

    // Total traces (active + deleted).
    const totalRow = await this._brain.get<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM ${this._brain.tables.memory_traces} WHERE brain_id = ?`,
      [brainId],
    );
    const totalTraces = Number(totalRow?.cnt ?? 0);

    // Active traces (not deleted).
    const activeRow = await this._brain.get<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND deleted = 0`,
      [brainId],
    );
    const activeTraces = Number(activeRow?.cnt ?? 0);

    // Average strength of active traces.
    const avgRow = await this._brain.get<{ avg_s: number | null }>(
      `SELECT AVG(strength) AS avg_s FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND deleted = 0`,
      [brainId],
    );
    const avgStrength = Number(avgRow?.avg_s ?? 0);

    // Weakest active trace.
    const weakRow = await this._brain.get<{ min_s: number | null }>(
      `SELECT MIN(strength) AS min_s FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND deleted = 0`,
      [brainId],
    );
    const weakestTraceStrength = Number(weakRow?.min_s ?? 0);

    // Knowledge graph counts.
    const nodesRow = await this._brain.get<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM ${this._brain.tables.knowledge_nodes} WHERE brain_id = ?`,
      [brainId],
    );
    const graphNodes = Number(nodesRow?.cnt ?? 0);

    const edgesRow = await this._brain.get<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM ${this._brain.tables.knowledge_edges} WHERE brain_id = ?`,
      [brainId],
    );
    const graphEdges = Number(edgesRow?.cnt ?? 0);

    // Last consolidation timestamp.
    const lastConsolRow = await this._brain.get<{ ran_at: number | string }>(
      `SELECT ran_at FROM ${this._brain.tables.consolidation_log} WHERE brain_id = ? ORDER BY ran_at DESC LIMIT 1`,
      [brainId],
    );
    const lastConsolidation = lastConsolRow
      ? new Date(Number(lastConsolRow.ran_at)).toISOString()
      : null;

    // Traces per type.
    const typeRows = await this._brain.all<{ type: string; cnt: number | string }>(
      `SELECT type, COUNT(*) AS cnt FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND deleted = 0 GROUP BY type`,
      [brainId],
    );
    const tracesPerType: Record<string, number> = {};
    for (const row of typeRows) {
      tracesPerType[row.type] = Number(row.cnt);
    }

    // Traces per scope.
    const scopeRows = await this._brain.all<{ scope: string; cnt: number | string }>(
      `SELECT scope, COUNT(*) AS cnt FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND deleted = 0 GROUP BY scope`,
      [brainId],
    );
    const tracesPerScope: Record<string, number> = {};
    for (const row of scopeRows) {
      tracesPerScope[row.scope] = Number(row.cnt);
    }

    // Documents ingested.
    const docsRow = await this._brain.get<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM ${this._brain.tables.documents} WHERE brain_id = ?`,
      [brainId],
    );
    const documentsIngested = Number(docsRow?.cnt ?? 0);

    return {
      totalTraces,
      activeTraces,
      avgStrength,
      weakestTraceStrength,
      graphNodes,
      graphEdges,
      lastConsolidation,
      tracesPerType,
      tracesPerScope,
      documentsIngested,
    };
  }

  // =========================================================================
  // Lifecycle
  // =========================================================================

  /**
   * Close the Memory instance and release all resources.
   *
   * Flushes the SQLite WAL and releases the file lock. Must be called when
   * the agent shuts down. A store opened on an adapter the caller keeps
   * (`leaveAdapterOpen`) finishes its work and leaves that adapter open; the
   * facade itself then admits nothing new (`remember`, `ingest`, the imports,
   * the wiki compile, a page row, a graph entity and a relation reject), so a
   * write that reaches it once it is closed is not stored, as on a store whose
   * connection this class closes. A write already running finishes, and the
   * reads, the deletes and `restoreTrace` are still served, so such a write
   * can be taken back when its subject was forgotten meanwhile.
   */
  async close(): Promise<void> {
    await this._initPromise;
    // A rewrite of the vector index reads the traces through the Brain: it finishes before the Brain closes.
    await this._vectorIndexWork;
    if (this._leaveAdapterOpen) {
      // The adapter stays open for the caller that passed it, so a closed connection cannot be what stops a late
      // write here: the facade itself admits nothing new from now on.
      this._closedOnKeptAdapter = true;
      return;
    }
    await this._brain.close();
  }

  /**
   * Refuses a call that would add to the store once {@link close} has run on an adapter the caller keeps. The calls
   * that read, delete and restore are not refused: a write admitted before the close finishes, and is taken back
   * through them when its subject was forgotten while it ran.
   */
  private _refuseOnceClosed(): void {
    if (this._closedOnKeptAdapter) {
      throw new Error('Memory: this store is closed; its adapter stays open for the caller that passed it');
    }
  }

  // =========================================================================
  // Private helpers
  // =========================================================================

  /** Builds the compiler's trace with the stored speaker when the row names one. */
  private _buildCompileTrace(row: TraceRow): MemoryTrace & { speaker?: 'user' | 'assistant' } {
    const metadata = parseTraceMetadata(row.metadata);
    const trace = traceOfRow(row, metadata);
    const speaker = metadata.speaker;
    return speaker === 'user' || speaker === 'assistant' ? { ...trace, speaker } : trace;
  }

  /**
   * The encoded vector of `content`, or null with no embedder or when the embedder fails: the trace is then stored
   * without one. A vector worked out before a guarded write ({@link withPreparedEmbeddings}) is taken as it is.
   */
  private async _embeddingBlobOf(content: string): Promise<Uint8Array | null> {
    if (!this._embed) return null;
    const prepared = this._preparedVectors.get(content);
    if (prepared) return prepared.blob;
    try {
      return this._brain.features.blobCodec.encode(await this._embed(content));
    } catch {
      // Embedding generation failed: continue without a vector.
      return null;
    }
  }

  /**
   * What follows a trace row's insert, outside any transaction: the row's full-text entry, its memory-graph node
   * where the graph is on, and its vector in the HNSW sidecar when the row holds one.
   */
  private async _afterTraceInsert(row: NewTraceRow): Promise<void> {
    // Sync FTS index. The external-content FTS table needs explicit insert.
    try {
      const write = this._brain.fullTextSyncForTrace(row.id, row.content, row.tags);
      await this._brain.run(write.sql, write.params);
    } catch (error) {
      if (!isFtsUnavailableError(error, this._brain.tables.memory_traces_fts)) {
        throw error;
      }
    }

    // Add to memory graph if available.
    if (this._config.graph) {
      await this._memoryGraph.addNode(row.id, {
        type: row.type as 'episodic' | 'semantic' | 'procedural',
        scope: row.scope as 'session' | 'user' | 'global',
        scopeId: row.scopeId,
        strength: row.strength,
        createdAt: row.createdAt,
      });
    }

    // Add to HNSW sidecar if embeddings exist for this trace.
    // The embedding is stored in the ${this._brain.tables.memory_traces} table; if it's non-null,
    // also index it in the HNSW sidecar for fast ANN recall. The sidecar is
    // this brain's: its threshold counts this brain's traces and its rebuild
    // reads this brain's embeddings. The row is written first and the index
    // step runs after any rewrite already asked for, so a rewrite that read the
    // traces before this row existed does not drop it from the index.
    const sidecar = this._hnswSidecar;
    if (sidecar) {
      const step = (): Promise<void> => this._onVectorIndex(async () => {
        // A trace whose metadata names a souled agent's mind as its filer keeps its vector out of this index.
        const own = this._ownVectorCondition();
        const stored = await this._brain.get<{ embedding: Buffer | null }>(
          `SELECT embedding FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND id = ? AND ${own.sql}`,
          [this._brain.brainId, row.id, ...own.params],
        );
        if (stored?.embedding && stored.embedding.length > 0) {
          const { blobCodec } = this._brain.features;
          const vec = this._decodeStoredEmbeddingBlob(stored.embedding, blobCodec);
          const countRow = await this._brain.get<{ c: number }>(
            `SELECT COUNT(*) as c FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND deleted = 0`,
            [this._brain.brainId],
          );
          const count = countRow?.c ?? 0;

          if (sidecar.needsRebuild || this._vectorRepairOwed) {
            // The snapshot or its generation could not be read when the store opened, and no save is accepted
            // until a rewrite reads the generation before the vectors, this row among them. While the adapter
            // still fails, including a repair that cleared the snapshot and then could not save the rebuilt index,
            // the rewrite stays owed and the next trace tries it again.
            this._vectorRepairOwed = true;
            try {
              await sidecar.rewrite(() => this._ownEmbeddedTraces());
              this._vectorRepairOwed = false;
            } catch (error) {
              this._erasureOwed.vectorIndex = true;
              memoryLog.warn('memory.erasure_unfinished', errorFields(error));
            }
          } else if (!sidecar.isActive && count >= 1000) {
            // Threshold crossed — rebuild the index from this brain's embeddings.
            await sidecar.rebuildFromData(await this._ownEmbeddedTraces());
          } else {
            await sidecar.add(row.id, vec, count);
          }
        }
      });
      // Inside a holder of a PostgreSQL store's write barrier the step runs once the holder's transaction has ended.
      // The index's steps run one after another, and a rebuild queued before this step reads on the store's pool: a
      // holder that waited for its step while keeping its connection would wait for a rebuild that waits for that
      // connection. After a rollback the step finds no row and adds nothing.
      const deferred = onBarrierEnd(this._brain.adapter, () => {
        step().catch((error: unknown) => {
          memoryLog.warn('memory.vector_index_unfinished', errorFields(error));
        });
      });
      if (!deferred) await step();
    }
  }

  /**
   * Inserts one trace row, live and never recalled, through `db`: the Brain, or the transaction that holds the
   * row's other writes.
   */
  private async _insertTraceRow(db: Pick<StorageAdapter, 'run'>, row: NewTraceRow): Promise<void> {
    await db.run(
      `INSERT INTO ${this._brain.tables.memory_traces}
         (brain_id, id, type, scope, content, embedding, strength, created_at,
          last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, 0, ?)`,
      [
        this._brain.brainId,
        row.id,
        row.type,
        row.scope,
        row.content,
        row.embedding, // Binary blob or null
        row.strength,
        row.createdAt,
        row.tags,
        JSON.stringify({}),
        row.metadata,
        row.scopeId,
      ],
    );
  }

  /**
   * Find an active trace of this brain previously stored with the same
   * content hash.
   *
   * Checks both the facade-native `content_hash` metadata key and the
   * importer-used `import_hash` key so dedup works across facade and import
   * workflows. Another brain's trace of the same text is not a duplicate, and
   * neither is a trace another user filed (`metadata.turnUserId`): a second
   * user's words stay a trace of their own beside the same words of the
   * session's owner, so a deletion of either user's traces leaves the other's.
   *
   * A page chunk stays separate from a message so rewriting a page cannot delete the message.
   * A quarantined episode stays separate from eligible evidence even when both have the same words.
   *
   * @param turnUserId - The second user the new trace is filed for, or `''`.
   * @param options - The new trace's tags and metadata, shared by preparation and storage.
   */
  private async _findExistingTraceByHash(
    contentHash: string,
    type: string,
    scope: string,
    scopeId: string,
    turnUserId: string,
    options?: RememberOptions,
  ): Promise<TraceRow | undefined> {
    const { dialect } = this._brain.features;
    const asChunk = options?.tags?.includes('wiki') ?? false;
    const quarantined = isQuarantinedFromSemanticPromotion(options ?? {});
    // Read 50 candidates at a time until one of the kind asked for is found: any number of the other kind can come
    // first.
    for (let offset = 0; ; offset += 50) {
      const rows = await this._brain.all<TraceRow>(
        `SELECT id, type, scope, content, embedding, strength, created_at,
                last_accessed, retrieval_count, tags, emotions, metadata, deleted
         FROM ${this._brain.tables.memory_traces}
         WHERE brain_id = ?
           AND deleted = 0
           AND type = ?
           AND scope = ?
           AND ${dialect.ifnull(dialect.jsonExtract('metadata', '$.scopeId'), "''")} = ?
           AND ${dialect.ifnull(dialect.jsonExtract('metadata', '$.turnUserId'), "''")} = ?
           AND (
             ${dialect.jsonExtract('metadata', '$.content_hash')} = ?
             OR ${dialect.jsonExtract('metadata', '$.import_hash')} = ?
           )
         LIMIT 50 OFFSET ?`,
        [this._brain.brainId, type, scope, scopeId, turnUserId, contentHash, contentHash, offset],
      );
      // The tags are a JSON array in a text column, tested here: the dialect has no array test for both engines.
      const found = rows.find((row) => {
        let tags: unknown = [];
        try {
          tags = JSON.parse(row.tags);
        } catch {
          /* tags that do not parse name no page */
        }
        return (Array.isArray(tags) && tags.includes('wiki')) === asChunk &&
          isQuarantinedFromSemanticPromotion({ tags, metadata: row.metadata }) === quarantined;
      });
      if (found || rows.length < 50) return found;
    }
  }

  /**
   * Apply spaced-repetition access updates to recalled rows and persist the
   * updated retrieval metadata back to the store: dated `at`, the time the
   * recall named, else now. A row whose last access is later keeps it.
   *
   * Each update is written only while the row still holds the access state
   * this recall read, its retrieval count and its last access (every recorded
   * access raises the count), and the same metadata and tags. A row another write
   * changed after this recall read it, in this process or another, is read
   * again inside the transaction and this access is recorded on what that
   * write stored; one that `permitted` no longer passes is left out. So two
   * recalls of one trace made at once each count once, the later access time is
   * kept, and the decay state carries both. A row whose state changes under
   * each of ten writes keeps what the other recalls stored, is returned with
   * this access applied to the last read, and is counted in
   * `memory.recall_access_unrecorded`.
   */
  private async _applyRecallAccessUpdates(
    rows: FtsJoinRow[],
    permitted: (row: TraceRow) => boolean,
    at?: number,
  ): Promise<FtsJoinRow[]> {
    if (rows.length === 0) return rows;

    const now = at ?? Date.now();

    const brainId = this._brain.brainId;
    let unrecorded = 0;
    const updated = await this._brain.transaction(async (trx) => {
      /** Records the access on `row` as it was read; `written` is false when the stored row no longer holds that state. */
      const record = async (row: FtsJoinRow): Promise<{ written: boolean; row: FtsJoinRow }> => {
        const update = updateOnRetrieval(traceOfRow(row), now);
        const metadata = JSON.stringify(
          withPersistedDecayState(parseTraceMetadata(row.metadata), {
            stability: update.stability,
            accessCount: update.accessCount,
            reinforcementInterval: update.reinforcementInterval,
            nextReinforcementAt: update.nextReinforcementAt,
          }),
        );
        const lastAccessedAsRead =
          row.last_accessed === null || row.last_accessed === undefined ? null : Number(row.last_accessed);
        const result = await trx.run(
          `UPDATE ${this._brain.tables.memory_traces}
           SET strength = ?, last_accessed = ?, retrieval_count = ?, metadata = ?
           WHERE brain_id = ? AND id = ? AND retrieval_count = ? AND metadata = ? AND tags = ?
             AND ${lastAccessedAsRead === null ? 'last_accessed IS NULL' : 'last_accessed = ?'}`,
          [
            update.encodingStrength,
            update.lastAccessedAt,
            update.retrievalCount,
            metadata,
            brainId,
            row.id,
            Number(row.retrieval_count),
            row.metadata,
            row.tags,
            ...(lastAccessedAsRead === null ? [] : [lastAccessedAsRead]),
          ],
        );
        return {
          written: result.changes > 0,
          row: {
            ...row,
            strength: update.encodingStrength,
            last_accessed: update.lastAccessedAt,
            retrieval_count: update.retrievalCount,
            metadata,
          },
        };
      };

      const results: FtsJoinRow[] = [];
      for (const row of rows) {
        let recorded = await record(row);
        let gone = false;
        let refused = false;
        for (let attempt = 1; !recorded.written && attempt < ROW_WRITE_ATTEMPTS; attempt += 1) {
          // The stored row no longer holds what this recall read: another write changed it meanwhile, or it is gone.
          // The access is recorded again, on the row as the store holds it now.
          const stored = await trx.get<TraceRow>(
            `SELECT * FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND id = ?`,
            [brainId, row.id],
          );
          if (!stored) {
            gone = true;
            break;
          }
          refused = !permitted(stored);
          if (refused) break;
          recorded = await record({
            ...stored,
            strength: Number(stored.strength),
            last_accessed: stored.last_accessed === null ? null : Number(stored.last_accessed),
            retrieval_count: Number(stored.retrieval_count),
            rank: row.rank,
          });
        }
        if (refused) continue;
        if (!recorded.written && !gone) unrecorded += 1;
        results.push(recorded.row);
      }
      return results;
    });
    if (unrecorded > 0) memoryLog.warn('memory.recall_access_unrecorded', { traces: unrecorded });
    return updated;
  }

  /**
   * Persist one loaded document into the ${this._brain.tables.documents}/chunks/traces tables.
   *
   * Document-level dedup is keyed by `documents.content_hash`, so re-ingesting
   * the same source content is idempotent.
   */
  private async _ingestLoadedDocument(
    source: string,
    doc: LoadedDocument,
    chunking: {
      strategy: 'fixed' | 'semantic' | 'hierarchical' | 'layout';
      chunkSize: number;
      chunkOverlap: number;
    },
    result: IngestResult,
  ): Promise<void> {
    const brainId = this._brain.brainId;
    const contentHash = await sha256(doc.content);
    const existingDoc = await this._brain.get<{ id: string }>(
      `SELECT id FROM ${this._brain.tables.documents} WHERE brain_id = ? AND content_hash = ? LIMIT 1`,
      [brainId, contentHash],
    );

    if (existingDoc) {
      return;
    }

    const chunks = await this._chunkingEngine.chunk(doc.content, chunking);
    const docId = `doc_${uuid()}`;

    await this._brain.run(
      `INSERT INTO ${this._brain.tables.documents}
         (brain_id, id, path, format, title, content_hash, chunk_count, metadata, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        brainId,
        docId,
        doc.metadata.source ?? source,
        doc.format,
        doc.metadata.title ?? null,
        contentHash,
        chunks.length,
        JSON.stringify(doc.metadata),
        Date.now(),
      ],
    );

    for (const chunk of chunks) {
      const chunkId = `chunk_${uuid()}`;
      const traceId = nextTraceId();
      const createdAt = Date.now();

      await this._brain.run(
        `INSERT INTO ${this._brain.tables.memory_traces}
           (brain_id, id, type, scope, content, embedding, strength, created_at,
            last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id)
         VALUES (?, ?, 'semantic', 'user', ?, NULL, 1.0, ?, NULL, 0, '[]', '{}', ?, 0, '')`,
        [
          brainId,
          traceId,
          chunk.content,
          createdAt,
          JSON.stringify(
            buildInitialTraceMetadata(
              {
                document_id: docId,
                chunk_index: chunk.index,
              },
              { contentHash: await sha256(chunk.content) },
            ),
          ),
        ],
      );

      const indexWrite = this._brain.fullTextSyncForTrace(traceId, chunk.content, '[]');
      await this._brain.run(indexWrite.sql, indexWrite.params).catch((error) => {
        if (!isFtsUnavailableError(error, this._brain.tables.memory_traces_fts)) {
          throw error;
        }
      });

      if (this._config.graph && !this._memoryGraph.hasNode(traceId)) {
        await this._memoryGraph.addNode(traceId, {
          type: 'semantic',
          scope: 'user',
          scopeId: docId,
          strength: 1.0,
          createdAt,
        });
      }

      await this._brain.run(
        `INSERT INTO ${this._brain.tables.document_chunks} (brain_id, id, document_id, trace_id, content, chunk_index, page_number, embedding)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        [
          brainId,
          chunkId,
          docId,
          traceId,
          chunk.content,
          chunk.index,
          chunk.pageNumber ?? null,
        ],
      );

      result.chunksCreated++;
      result.tracesCreated++;
    }
  }

  /**
   * Rebuild the external-content FTS index after bulk import operations.
   */
  private async _rebuildFtsIndex(): Promise<void> {
    try {
      const rebuild = this._brain.fullTextRebuild();
      await this._brain.run(rebuild.sql, rebuild.params);
    } catch {
      // Best-effort; imports still succeed even if the FTS rebuild is unavailable.
    }
  }

  /**
   * Recall by `LIKE` matching when the database has no full-text index (a
   * SQLite build without FTS5).
   *
   * @param filters      - The recall's conditions joined with `AND`, this
   *   brain's id first.
   * @param filterParams - Their parameters, in order.
   */
  private async _recallWithoutFts(
    rawQuery: string,
    filters: string,
    filterParams: unknown[],
    limit: number,
  ): Promise<FtsJoinRow[]> {
    const terms = rawQuery
      .toLowerCase()
      .split(/\s+/)
      .map((term) => term.replace(/[^\p{L}\p{N}_-]+/gu, ''))
      .filter((term) => term.length > 0);

    if (terms.length === 0) {
      return [];
    }

    const scoreExpression = terms
      .map(() => `CASE WHEN lower(t.content) LIKE ? THEN 1 ELSE 0 END`)
      .join(' + ');
    const matchExpression = terms
      .map(() => 'lower(t.content) LIKE ?')
      .join(' OR ');
    const likeTerms = terms.map((term) => `%${term}%`);

    const sql = `
      SELECT t.*, (${scoreExpression}) as rank
      FROM ${this._brain.tables.memory_traces} t
      WHERE ${filters}
      AND (${matchExpression})
      ORDER BY (t.strength * (${scoreExpression})) DESC, t.created_at DESC
      LIMIT ?
    `;

    // Parameters bind in the order their placeholders appear: the score in
    // the select list, the filters, the match, the score in ORDER BY, the limit.
    return this._brain.all<FtsJoinRow>(
      sql,
      [...likeTerms, ...filterParams, ...likeTerms, ...likeTerms, limit],
    );
  }

  /**
   * Rebuild the HNSW sidecar after bulk import operations.
   *
   * Imports bypass `remember()`, so any embedded traces need to be replayed
   * into the ANN sidecar explicitly to keep hybrid recall accurate.
   */
  private async _rebuildHnswIndex(): Promise<void> {
    const sidecar = this._hnswSidecar;
    if (!sidecar) return;

    try {
      await this._onVectorIndex(async () => {
        const items = await this._ownEmbeddedTraces();
        if (items.length > 0) await sidecar.rebuildFromData(items);
      });
    } catch {
      // Best-effort; import should still succeed even if HNSW rebuild fails.
    }
  }

  /**
   * Brings a vector index loaded from its files up to date with the store at open, and builds nothing when nothing
   * differs. The files are written by a whole build and by this check's adds, never after a delete, so they hold the
   * vectors of the ids their map names and no other. An id that is no live trace with an embedding any more leaves a
   * deleted trace's vector in the files: the index is written again from the store. A live trace the map lacks, stored
   * after the last write, is read and added, and the files are saved.
   */
  private async _checkLoadedVectorIndex(sidecar: import('../../retrieval/store/HnswSidecar.js').HnswSidecar): Promise<void> {
    const own = this._ownVectorCondition();
    const rows = await this._brain.all<{ id: string }>(
      `SELECT id FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND deleted = 0 AND embedding IS NOT NULL AND ${own.sql}`,
      [this._brain.brainId, ...own.params],
    );
    const live = new Set(rows.map((row) => row.id));
    const indexed = sidecar.ids();
    if (indexed.some((id) => !live.has(id))) {
      await sidecar.rewrite(() => this._ownEmbeddedTraces());
      return;
    }
    const held = new Set(indexed);
    const missing = [...live].filter((id) => !held.has(id));
    if (missing.length === 0) return;
    const items: { id: string; embedding: number[] }[] = [];
    for (let offset = 0; offset < missing.length; offset += 400) {
      const slice = missing.slice(offset, offset + 400);
      items.push(
        ...this._decodedEmbeddings(
          await this._brain.all<{ id: string; embedding: Uint8Array | string | null }>(
            `SELECT id, embedding FROM ${this._brain.tables.memory_traces}
              WHERE brain_id = ? AND deleted = 0 AND embedding IS NOT NULL AND ${own.sql}
                AND id IN (${slice.map(() => '?').join(', ')})`,
            [this._brain.brainId, ...own.params, ...slice],
          ),
        ),
      );
    }
    await sidecar.addMissing(items);
  }

  /**
   * This brain's live traces that carry an embedding, decoded for the HNSW
   * sidecar. A database can hold several brains; the sidecar is this brain's,
   * so it is built from this brain's vectors only, and from the facade's own:
   * no trace a souled agent's mind filed.
   */
  private async _ownEmbeddedTraces(): Promise<{ id: string; embedding: number[] }[]> {
    const own = this._ownVectorCondition();
    const rows = await this._brain.all<{ id: string; embedding: Uint8Array | string | null }>(
      `SELECT id, embedding FROM ${this._brain.tables.memory_traces} WHERE brain_id = ? AND deleted = 0 AND embedding IS NOT NULL AND ${own.sql}`,
      [this._brain.brainId, ...own.params],
    );
    return this._decodedEmbeddings(rows);
  }

  /**
   * The condition a trace row meets to have its vector in the facade's vector index: its metadata does not name a
   * souled agent's mind as its filer. The mind's manager on this Brain keeps its rows' vectors in an index of its own,
   * of the size its embedding model makes, so a rewrite of this index writes none of them into a file this facade
   * owns, and an open adds none of them to the index it loads.
   */
  private _ownVectorCondition(): { sql: string; params: unknown[] } {
    return notFiledByMindCondition(this._brain.features.dialect, 'metadata');
  }

  private _decodeStoredEmbeddingBlob(
    raw: Uint8Array | string,
    blobCodec: { decode(blob: Buffer | Uint8Array): number[] },
  ): number[] {
    if (typeof raw === 'string') {
      return JSON.parse(raw) as number[];
    }
    if (raw[0] === 0x5b) {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
        const parsed: unknown = JSON.parse(text);
        if (Array.isArray(parsed) && parsed.every((n) => typeof n === 'number')) {
          return parsed;
        }
      } catch {
        // Binary Float32 blob whose first little-endian byte happened to be 0x5b ('[').
      }
    }
    const aligned = raw.byteOffset % 4 === 0 ? raw : new Uint8Array(raw);
    try {
      return blobCodec.decode(aligned);
    } catch {
      if (aligned.byteLength === 0 || aligned.byteLength % 4 !== 0) return [];
      return Array.from(
        new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4),
      );
    }
  }

  /** Embedding rows decoded into vectors; an empty embedding is left out. */
  private _decodedEmbeddings(
    rows: { id: string; embedding: Uint8Array | string | null }[],
  ): { id: string; embedding: number[] }[] {
    const { blobCodec } = this._brain.features;
    return rows
      .filter((row) => row.embedding && row.embedding.length > 0)
      .map((row) => ({
        id: row.id,
        embedding: this._decodeStoredEmbeddingBlob(row.embedding!, blobCodec),
      }));
  }

  /**
   * Detect the export format from options or file extension.
   */
  private async _detectExportFormat(
    outputPath: string,
    options?: ExportOptions,
  ): Promise<'json' | 'markdown' | 'obsidian' | 'sqlite'> {
    if (options?.format) return options.format;

    const pathModule = await _getPath();
    const ext = pathModule.extname(outputPath).toLowerCase();
    switch (ext) {
      case '.json': return 'json';
      case '.sqlite':
      case '.db': return 'sqlite';
      default: return 'markdown';
    }
  }

  /**
   * Detect the import format from options, file extension, or content inspection.
   */
  private async _detectImportFormat(
    source: string,
    options?: ImportOptions,
  ): Promise<'json' | 'markdown' | 'obsidian' | 'sqlite' | 'chatgpt' | 'csv'> {
    if (options?.format && options.format !== 'auto') return options.format;

    const pathModule = await _getPath();
    const ext = pathModule.extname(source).toLowerCase();
    switch (ext) {
      case '.json': {
        // Check if it looks like a ChatGPT export.
        try {
          const fsModule = await _getFs();
          const head = await fsModule.readFile(source, { encoding: 'utf8', flag: 'r' });
          if (head.includes('"mapping"') && head.includes('"conversation_id"')) {
            return 'chatgpt';
          }
        } catch { /* fall through */ }
        return 'json';
      }
      case '.sqlite':
      case '.db': return 'sqlite';
      case '.csv': return 'csv';
      default: {
        // Check if source is a directory.
        try {
          const fsModule = await _getFs();
          const stat = await fsModule.stat(source);
          if (stat.isDirectory()) return 'markdown';
        } catch { /* fall through */ }
        return 'json';
      }
    }
  }
}
