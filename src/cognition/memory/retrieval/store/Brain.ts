/**
 * @fileoverview Unified SQLite connection manager for a single agent's long-term brain.
 *
 * One `brain.sqlite` file stores everything the memory ingestion engine needs:
 * memory traces, knowledge graph nodes/edges, document ingestion records,
 * conversation history, consolidation logs, and retrieval feedback signals.
 *
 * ## Cognitive science grounding
 * The schema mirrors Tulving's LTM taxonomy:
 * - `memory_traces`       → episodic + semantic + procedural + prospective memories
 * - `knowledge_nodes/edges` → semantic network (Collins & Quillian spreading-activation model)
 * - `documents/chunks`    → external world model (grounded episodic encoding)
 * - `conversations/messages` → episodic conversational buffer
 * - `consolidation_log`   → slow-wave sleep analogue (offline consolidation events)
 * - `retrieval_feedback`  → Hebbian reinforcement ("neurons that fire together wire together")
 *
 * ## Storage design choices
 * - **Cross-platform**: Uses `@framers/sql-storage-adapter` StorageAdapter interface,
 *   enabling browser (IndexedDB/sql.js), mobile (Capacitor), and Postgres backends
 *   in addition to the default Node.js better-sqlite3 path.
 * - **WAL mode**: allows concurrent reads during writes (when adapter supports it).
 * - **FTS5 with Porter tokenizer**: enables fast full-text search over memory content with
 *   morphological stemming (retrieval cue → "retriev*").
 * - **Embeddings as BLOBs**: raw Float32Array buffers stored directly — no external vector DB
 *   dependency for the SQLite-backed path; vector similarity runs in-process via HNSW.
 * - **JSON columns**: tags, emotions, metadata stored as JSON TEXT for schema flexibility
 *   without sacrificing query-ability via SQLite's json_extract().
 *
 * @module memory/store/Brain
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type {
  StorageAdapter,
  StorageRunResult,
  StorageParameters,
  StorageFeatures,
} from '@framers/sql-storage-adapter';
import { resolveStorageAdapter, createStorageFeatures, createPostgresAdapter } from '@framers/sql-storage-adapter';
import { initializeStorageTables } from '../../../../core/storage/tableInitialization.js';
import { widenArchiveTimestamps } from '../../archive/SqlStorageMemoryArchive.js';
import { reminderOwners, writeReminderRow } from '../prospective/reminderRows.js';
import { brainSchemaSql } from './brain-schema.js';
import { brainTableNames, resolveBrainTablePrefix, type BrainTableNames } from './brain-tables.js';
import { MigrationRunner, MIGRATIONS, LATEST_SCHEMA_VERSION } from './migrations/index.js';
import { ensureReminderColumns, ensureScopeIdColumn, fillScopeIds, postgresIndexExists } from './migrations/v2-to-v3.js';
import { retryLostCreate } from './migrations/lost-create.js';
import { registerUnregisteredConversationScopes, reopenCompiledScopes } from './conversationScopes.js';
import {
  CONVERSATION_SCOPE_TABLES,
  LEGACY_OWNER_TABLE,
  NUMBERED_TABLES,
  PORTABLE_TABLES,
  PORTABLE_TABLE_PRIMARY_KEYS,
  RELATIONSHIP_TABLES,
} from './portable-tables.js';
import { redactPostgresPassword } from './postgresPasswordRedaction.js';
import {
  hasTrackedTransactions,
  inTransactionTurn,
  recordAdapterTransaction,
  runWithActiveTransaction,
  trackAdapterTransactions,
  withAdapterTransactionLock,
} from './adapterTransactionLock.js';
import { physicalAdapterOf } from './adapterAlias.js';
import { heldBarrier, heldIsolation, isRoutedAdapter, routedAdapter } from './barrierSpan.js';
import { keyTraceCopies } from './SqlKnowledgeGraph.js';
import {
  brainHoldsScopeIdFormRecord,
  encodedCopyProperties,
  encodePlainScopeId,
  holdsScopeIdsTheFormChanges,
  importScopeIdFormDecision,
  inScopeIdFormTurn,
  readScopeIdFormRecord,
  SCOPE_ID_FORM_KEY,
  writeScopeIdFormRecord,
} from './scopeIdForm.js';
import { parseTraceMetadata, scopeIdOfMetadata } from './tracePersistence.js';
import { createContentSafeConsole } from '../../../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('cognitive_memory');

/**
 * @internal The lock the Brain's transactions run through on a PostgreSQL adapter a souled agent keeps its store on;
 * the ledger's and the migrations' run through it too.
 */
export { withAdapterTransactionLock };

/**
 * How many times `exportToSqlite` and `importFromSqlite` copy a brain whose scope-id form record changes while they
 * read it.
 */
const SCOPE_ID_FORM_PASSES = 3;

const BRAIN_COPY_TABLES = [
  ...PORTABLE_TABLES,
  ...CONVERSATION_SCOPE_TABLES,
  LEGACY_OWNER_TABLE,
  ...RELATIONSHIP_TABLES,
] as const;

/**
 * Thrown inside a copy (`exportToSqlite`'s read of this brain, `importFromSqlite`'s transaction) when the scope-id
 * form record of the brain it reads changed while it read the rows: the copy is made again, and after the last pass
 * the call throws it.
 */
class ScopeIdFormChangedWhileCopied extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScopeIdFormChangedWhileCopied';
  }
}

/** One registry row's scope and scope id as one key, for telling which scopes a brain already registers. */
function scopeKeyOf(row: Record<string, unknown>): string {
  return JSON.stringify([String(row.scope), String(row.scope_id)]);
}

/** One page row's scope, scope id and page id as one key, for telling which pages a brain already holds. */
function pageKeyOf(row: Record<string, unknown>): string {
  return JSON.stringify([String(row.scope), String(row.scope_id), String(row.page_id)]);
}

/** Compare history across brains and adapters, including those that return large integers as text. */
function historyKeyOf(row: Record<string, unknown>): string {
  const columns = Object.keys(row).filter((key) => key !== 'id' && key !== 'brain_id').sort();
  return JSON.stringify(columns.map((key) => row[key] == null ? null : String(row[key])));
}

/** The ids of the chunk traces a page row lists; none when its list cannot be read. */
function chunkIdsOfPageRow(row: Record<string, unknown>): string[] {
  try {
    const ids: unknown = JSON.parse(String(row.chunk_ids));
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** Encodes plain scope ids on traces, their graph copies and reminders as a file is imported. */
function encodedSourceRows(table: string, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  if (table === 'knowledge_nodes') {
    return rows.map((row) =>
      row.type === 'memory' && typeof row.properties === 'string'
        ? { ...row, properties: encodedCopyProperties(row.properties) }
        : row,
    );
  }
  if (table === 'prospective_items') {
    return rows.map((row) => row.scope_id == null ? row : { ...row, scope_id: encodePlainScopeId(String(row.scope), String(row.scope_id)) });
  }
  if (table !== 'memory_traces') return rows;
  return rows.map((row) => {
    const named = typeof row.scope_id === 'string' && row.scope_id !== '' ? row.scope_id : scopeIdOfMetadata(row.metadata);
    const scopeId = encodePlainScopeId(String(row.scope), named);
    if (scopeId === named) return row;
    const metadata =
      typeof row.metadata === 'object' && row.metadata !== null && !Array.isArray(row.metadata)
        ? { ...(row.metadata as Record<string, unknown>) }
        : parseTraceMetadata(typeof row.metadata === 'string' ? row.metadata : null);
    metadata.scopeId = scopeId;
    return { ...row, scope_id: scopeId, metadata: JSON.stringify(metadata) };
  });
}

/**
 * Derive a stable brain identifier from the database file path.
 *
 * `:memory:` becomes `'default'`. For real paths, the file basename is used
 * with extensions stripped (e.g. `companion-alice.sqlite` becomes
 * `companion-alice`; `foo.brain.sqlite` becomes `foo.brain`).
 *
 * Used by {@link Brain.open} when the caller does not supply an
 * explicit `brainId`.
 */
/** Each `CREATE INDEX IF NOT EXISTS <name> ON <table> ...;` statement of a schema script, with the index's name and its table's. */
const CREATE_INDEX_IF_NOT_EXISTS =
  /CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)\s+ON\s+([A-Za-z_][A-Za-z0-9_]*)\b[^;]*;?/gi;

/**
 * Runs a schema script on Postgres: its other statements first (the script's `CREATE TABLE IF NOT EXISTS`), then each
 * of its `CREATE INDEX IF NOT EXISTS` statements whose index Postgres does not have. Postgres takes the table's SHARE
 * lock before it checks IF NOT EXISTS, so an open would otherwise wait for any long write transaction on the table,
 * and while it waited, every writer queued behind its lock request would wait too. Each index is looked for once its
 * table exists, on the table the statement's name resolves to then, which is the table the statement indexes: one the
 * script has just made in the first schema on the search path, though a later schema holds a table of that name, or
 * a session's temporary table of that name where the search path reaches it first (a path that does not name
 * `pg_temp` searches the session's temporary schema before any other). Each call may run on another connection of a
 * pool, so a pool's connections are taken to share their session state, as the adapter's `withConnection` asks.
 */
async function execSchemaScriptOnPostgres(adapter: StorageAdapter, script: string): Promise<void> {
  const indexes = [...script.matchAll(CREATE_INDEX_IF_NOT_EXISTS)].map((match) => ({
    statement: match[0],
    name: match[1]!,
    table: match[2]!,
  }));
  const rest = script.replace(CREATE_INDEX_IF_NOT_EXISTS, '');
  if (rest.trim().length > 0) await retryLostCreate(() => adapter.exec(rest));
  for (const { statement, name, table } of indexes) {
    if (await postgresIndexExists(adapter, name, table)) continue;
    await retryLostCreate(() => adapter.exec(statement));
  }
}

/**
 * Whether anything is at `entry`: a file, a folder, or a link, dangling or
 * not. `lstat` reads the entry itself, where `access` follows a link and
 * reports a dangling one as free.
 */
async function entryExists(entry: string): Promise<boolean> {
  return fs.lstat(entry).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
}

/**
 * Moves the finished file at `from` to `to` in one step, so `to` holds the
 * whole file or nothing, and never replaces a file already at `to`.
 *
 * A hard link fails with EEXIST when `to` exists; once it succeeds the export
 * is published, and the temporary name is removed on a best-effort basis (a
 * file left at `from` never turns a published export into a failure). A file
 * system without hard links (FAT and exFAT, some network shares) gets a check
 * that `to` is free and then a rename, which is atomic but replaces: the
 * instant between the two is the only moment a file appearing at `to` could
 * be replaced there.
 *
 * @throws {Error} Naming `to` when a file is already there.
 * @internal
 */
export async function publishWithoutReplacing(from: string, to: string): Promise<void> {
  const taken = (): Error => new Error(`Brain.exportToSqlite: target already exists: ${to}`);
  try {
    await fs.link(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw taken();
    }
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV' && code !== 'ENOSYS') {
      throw error;
    }
    if (await entryExists(to)) {
      throw taken();
    }
    await fs.rename(from, to);
    return;
  }
  await fs.rm(from, { force: true }).catch(() => undefined);
}

function parseBetterSqliteUri(dbPath: string): {
  body: string;
  params: URLSearchParams;
  rawQuery: string;
} {
  const withoutFragment = dbPath.split('#', 1)[0];
  const queryIndex = withoutFragment.indexOf('?');
  const resource = queryIndex >= 0
    ? withoutFragment.slice(0, queryIndex)
    : withoutFragment;
  const query = queryIndex >= 0 ? withoutFragment.slice(queryIndex + 1) : '';
  const encodedBody = resource.slice('file:'.length);
  let body: string;
  try {
    body = decodeURIComponent(encodedBody);
  } catch {
    body = encodedBody;
  }
  return { body, params: new URLSearchParams(query), rawQuery: query };
}

function sqliteUriBodyToPath(body: string): string {
  if (body.toLowerCase().startsWith('//localhost/')) {
    return body.slice('//localhost'.length);
  }
  if (body.startsWith('///')) {
    return body.slice(2);
  }
  return body;
}

function sharedMemoryUriParameterIdentity(rawQuery: string): string {
  const parameters = rawQuery.split('&');
  // This is intentionally limited to the exact stock SQLite pair. SQLite
  // passes every parameter to the VFS, so preserve raw spelling and ordering
  // whenever duplicates, encodings, VFS selectors, or extra keys are present.
  if (
    parameters.length === 2 &&
    parameters.includes('mode=memory') &&
    parameters.includes('cache=shared')
  ) {
    return 'cache=shared&mode=memory';
  }
  return rawQuery;
}

interface SqliteOpenedResource {
  /** Absolute filename reported by SQLite, empty for in-memory, null when unavailable. */
  filename: string | null;
  /** True only when the opened connection proves that a file URI selected memory mode. */
  isUriMemory: boolean;
  /** Ordered URI query string, retained conservatively for VFS-sensitive identity. */
  uriParameters: string;
  /** Whether this SQLite build can honor `cache=shared` for named memory URIs. */
  supportsSharedCache: boolean;
  /** Whether filename or caller-literal identity is safe to intern process-wide. */
  identityKnown: boolean;
}

function deriveBrainIdFromPath(
  dbPath: string,
  openedResource: SqliteOpenedResource,
): string {
  let resourcePath = openedResource.filename || dbPath;
  if (openedResource.isUriMemory) {
    const { body } = parseBetterSqliteUri(dbPath);
    resourcePath = sqliteUriBodyToPath(body);
  }
  if (resourcePath === ':memory:' || resourcePath === '') return 'default';
  const basename = path.basename(resourcePath);
  const lastDot = basename.lastIndexOf('.');
  return lastDot > 0 ? basename.slice(0, lastDot) : basename;
}

interface CoordinationTokenRegistration {
  identity: string;
  reference: ReferenceLike<object>;
}

interface ReferenceLike<T extends object> {
  deref(): T | undefined;
}

interface FinalizerLike<T> {
  register(target: object, heldValue: T, unregisterToken?: object): void;
  unregister(unregisterToken: object): boolean;
}

const WeakRefImplementation =
  typeof WeakRef === 'function' ? WeakRef : undefined;
const FinalizationRegistryImplementation =
  typeof FinalizationRegistry === 'function' ? FinalizationRegistry : undefined;

function createReference<T extends object>(target: T): ReferenceLike<T> {
  if (WeakRefImplementation) return new WeakRefImplementation(target);
  // Compatibility fallback for runtimes that do not expose WeakRef. Interned
  // Brain identities then live for the process lifetime and remain bounded by
  // the number of backing resources opened by that runtime.
  return { deref: () => target };
}

const coordinationTokens = new Map<string, ReferenceLike<object>>();
/**
 * The token of each brain opened on an adapter object the caller built, by that object. A PostgreSQL adapter and its
 * routing view (`brain.adapter`) are one store: both are looked up by the adapter object behind the view, so a Brain
 * opened again on `brain.adapter` shares the first one's scope turns and compile fence.
 */
const adapterCoordinationTokens = new WeakMap<StorageAdapter, Map<string, object>>();
const coordinationTokenFinalizer: FinalizerLike<CoordinationTokenRegistration> | null =
  FinalizationRegistryImplementation
    ? new FinalizationRegistryImplementation<CoordinationTokenRegistration>(
        ({ identity, reference }) => {
          if (coordinationTokens.get(identity) === reference) {
            coordinationTokens.delete(identity);
          }
        },
      )
    : null;

function internCoordinationToken(identity: string): object {
  const existing = coordinationTokens.get(identity)?.deref();
  if (existing) return existing;
  const token = {};
  const reference = createReference(token);
  coordinationTokens.set(identity, reference);
  coordinationTokenFinalizer?.register(token, { identity, reference }, reference);
  return token;
}

function rememberAdapterCoordinationToken(
  adapter: StorageAdapter,
  brainId: string,
  token: object,
): void {
  const physical = physicalAdapterOf(adapter);
  let tokens = adapterCoordinationTokens.get(physical);
  if (!tokens) {
    tokens = new Map();
    adapterCoordinationTokens.set(physical, tokens);
  }
  tokens.set(brainId, token);
}

function coordinationTokenForAdapter(adapter: StorageAdapter, brainId: string): object {
  const physical = physicalAdapterOf(adapter);
  let tokens = adapterCoordinationTokens.get(physical);
  if (!tokens) {
    tokens = new Map();
    adapterCoordinationTokens.set(physical, tokens);
  }
  let token = tokens.get(brainId);
  if (!token) {
    token = {};
    tokens.set(brainId, token);
  }
  return token;
}

function rememberedAdapterCoordinationToken(
  adapter: StorageAdapter,
  brainId: string,
): object | undefined {
  return adapterCoordinationTokens.get(physicalAdapterOf(adapter))?.get(brainId);
}

interface RelationshipLineageState {
  replaceGen: number;
  readonly pairGen: Map<string, number>;
}
const relationshipLineages = new WeakMap<object, RelationshipLineageState>();
function relationshipLineageOf(coordinationToken: object): RelationshipLineageState {
  let state = relationshipLineages.get(coordinationToken);
  if (!state) {
    state = { replaceGen: 0, pairGen: new Map() };
    relationshipLineages.set(coordinationToken, state);
  }
  return state;
}

function withFreshRelationshipLineage(row: Record<string, unknown>): Record<string, unknown> {
  let bandsObj: Record<string, unknown> = {};
  if (typeof row.bands_json === 'string' && row.bands_json.length > 0) {
    try {
      const parsed: unknown = JSON.parse(row.bands_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        bandsObj = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // Fall back to empty bands object carrying only the fresh lineage tag.
    }
  }
  bandsObj._lineage = uuidv4();
  return { ...row, bands_json: JSON.stringify(bandsObj) };
}

async function sqliteCoordinationIdentity(
  dbPath: string,
  brainId: string,
  adapterKind: string,
  openedResource: SqliteOpenedResource,
): Promise<string | null> {
  if (openedResource.isUriMemory) {
    const { body, params } = parseBetterSqliteUri(dbPath);
    if (params.get('cache') !== 'shared' || !openedResource.supportsSharedCache) {
      return null;
    }
    return JSON.stringify([
      'sqlite-memory-uri',
      adapterKind,
      sqliteUriBodyToPath(body),
      sharedMemoryUriParameterIdentity(openedResource.uriParameters),
      brainId,
    ]);
  }

  if (!openedResource.identityKnown || openedResource.filename === '') {
    return null;
  }

  // `PRAGMA database_list` exposes SQLite's opened filename, which is the
  // VFS-resolved absolute path. This distinguishes an actually parsed file URI
  // from a literal `file:` filename without trusting mutable process state.
  const resourcePath = openedResource.filename ?? dbPath;
  const target = await fs.realpath(resourcePath).catch(() => path.resolve(resourcePath));
  return JSON.stringify([
    'sqlite',
    adapterKind,
    target,
    openedResource.uriParameters,
    brainId,
  ]);
}

/** The on-disk SQLite resource, independent of the Brain that uses it. @internal */
export async function sqliteResourceIdentity(
  adapter: StorageAdapter,
  dbPath: string,
): Promise<{ file: string; uriParameters: string } | null> {
  if (adapter.kind !== 'better-sqlite3' && adapter.kind !== 'sqljs') return null;
  if (adapter.kind === 'sqljs' && (dbPath === ':memory:' || dbPath.startsWith('file::memory:'))) return null;
  const opened = await inspectSqliteOpenedResource(adapter, dbPath);
  if (opened.isUriMemory || !opened.identityKnown || opened.filename === '') return null;
  const resourcePath = opened.filename ?? dbPath;
  const file = await fs.realpath(resourcePath).catch(() => path.resolve(resourcePath));
  return { file, uriParameters: opened.uriParameters };
}

async function inspectSqliteOpenedResource(
  adapter: StorageAdapter,
  dbPath: string,
): Promise<SqliteOpenedResource> {
  if (adapter.kind !== 'better-sqlite3') {
    return {
      filename: null,
      isUriMemory: false,
      uriParameters: '',
      supportsSharedCache: false,
      identityKnown: dbPath.length > 0,
    };
  }

  const parsedUri = dbPath.startsWith('file:')
    ? parseBetterSqliteUri(dbPath)
    : null;

  let filename: string | null;
  try {
    const rows = await adapter.all<{ seq: number; name: string; file: string }>(
      'PRAGMA database_list',
    );
    const main = rows.find((row) => row.name === 'main') ?? rows[0];
    filename = typeof main?.file === 'string' ? main.file : null;
  } catch {
    // A file URI can name private or ephemeral databases. Without SQLite's
    // opened filename, interning its raw text could merge distinct resources.
    return {
      filename: null,
      isUriMemory: false,
      uriParameters: '',
      supportsSharedCache: false,
      identityKnown:
        dbPath.length > 0 &&
        !dbPath.startsWith('file:') &&
        !dbPath.startsWith(':'),
    };
  }

  let supportsSharedCache = false;
  try {
    const sharedCacheRow = await adapter.get<{ omitted: number }>(
      "SELECT sqlite_compileoption_used('OMIT_SHARED_CACHE') AS omitted",
    );
    supportsSharedCache = Number(sharedCacheRow?.omitted ?? 0) === 0;
  } catch {
    // The opened filename remains authoritative for disk identity. Treat
    // shared-memory support as unavailable when the compile probe is missing.
  }

  const isUriMemory = Boolean(
    parsedUri &&
    filename === '' &&
    (parsedUri.body === ':memory:' || parsedUri.params.get('mode') === 'memory'),
  );
  return {
    filename,
    isUriMemory,
    uriParameters: parsedUri?.rawQuery ?? '',
    supportsSharedCache,
    identityKnown: filename !== null,
  };
}

function postgresCoordinationIdentity(connectionString: string, brainId: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(connectionString)) {
    try {
      const url = new URL(connectionString);
      // Keep the role in the internal identity. PostgreSQL defaults the
      // database to the role when no path is supplied, and role-specific RLS
      // or `$user` schemas must never share a coordination namespace.
      url.password = '';
      for (const key of [...url.searchParams.keys()]) {
        if (
          ['password', 'passfile', 'sslcert', 'sslkey', 'sslpassword']
            .includes(key.toLowerCase())
        ) {
          url.searchParams.delete(key);
        }
      }
      url.searchParams.sort();
      return JSON.stringify(['postgres', url.toString(), brainId]);
    } catch {
      // Fall through to credential stripping for malformed or keyword input.
    }
  }

  const credentialKey = '(?:password|passfile|sslcert|sslkey|sslpassword)';
  const withoutCredentials = connectionString
    .replace(/^([a-z][a-z0-9+.-]*:\/\/[^:@/]+):[^@/]*@/i, '$1@')
    .replace(new RegExp(`\\b${credentialKey}\\s*=\\s*'(?:''|\\\\'|[^'])*'`, 'gi'), '')
    .replace(new RegExp(`\\b${credentialKey}\\s*=\\s*"(?:""|\\\\"|[^"])*"`, 'gi'), '')
    .replace(new RegExp(`\\b${credentialKey}\\s*=\\s*[^\\s'"]+`, 'gi'), '')
    .trim();
  return JSON.stringify(['postgres', withoutCredentials, brainId]);
}

// redactPostgresPassword extracted to ./postgresPasswordRedaction.ts
// (handles both URL form and keyword form; see postgresPasswordRedaction.test.ts).

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
// SCHEMA_VERSION moved to migrations/index.ts as LATEST_SCHEMA_VERSION
// (derived from the highest registered migration, so adding v2-to-v3.ts
// auto-bumps the seed value).

// ---------------------------------------------------------------------------
// DDL — full schema
// ---------------------------------------------------------------------------

/**
 * Brain metadata key-value store.
 * Used for versioning, agent identity, and embedding configuration.
 */
/**
 * Core memory trace table (Tulving's unified trace model).
 *
 * Column notes:
 * - `embedding` is a raw BLOB (Float32Array serialised as little-endian bytes).
 * - `strength` is the Ebbinghaus retrievability R ∈ [0, 1].
 * - `tags` / `emotions` / `metadata` are JSON TEXT columns.
 * - `deleted` is a soft-delete flag (0 = active, 1 = tombstoned).
 * - `scope_id` is the trace's scope id, also kept in `metadata.scopeId`; `''` for a trace filed under no scope id.
 *   Its index is created by `ensureScopeIdColumn` (migrations/v2-to-v3.ts), after the column is known to exist.
 */
/**
 * The registry of conversation scopes: one row a scope, written with the scope's first trace.
 *
 * Column notes:
 * - `scope` is `'conversation'`; `scope_id` is the key `conversationScopeKey` built.
 * - `kind` is `'user'`, `'session'` or `'operator'`, and `agent_id` the agent's id, both read from the key.
 * - `created_at` and `compiled_at` are Unix milliseconds; `compiled_at` is NULL until the scope's first wiki compile.
 * - `rebuild_sources` is a JSON array of trace ids, or NULL.
 */
/**
 * One subject's wiki pages: a row a page, in the store's own adapter.
 *
 * Column notes:
 * - `scope` is `'conversation'`; `scope_id` is the subject's key (`conversationScopeKey`), kept as given.
 * - `content` is the page as a page file holds it: front matter (`summary`, `updated`, `sources`), then the body.
 * - `content_hash` is the SHA-256 of the body, in hex.
 * - `chunk_ids` is a JSON array of the ids of the page's chunks in `memory_traces`.
 * - `updated_at` is Unix milliseconds.
 */
/**
 * The one user memory from before per-user scope is attributed to, a row an agent: written once by a souled agent's
 * `legacyMemory` option on a single person's own machine, and removed by that user's deletion.
 *
 * Column notes:
 * - `owner_key` is the user's conversation key (`conversationScopeKey(agentId, { kind: 'user', id })`).
 * - `attributed_at` is Unix milliseconds.
 */
// FTS index DDL is now generated dynamically by features.fts.createIndex()
// to support both SQLite FTS5 and Postgres tsvector/GIN.

/**
 * Knowledge graph nodes (semantic network).
 * Each node represents a real-world entity or concept the agent has learned about.
 *
 * `properties` is a JSON TEXT column holding arbitrary typed attributes.
 * `source` is a JSON TEXT provenance reference.
 * `confidence` ∈ [0, 1] — certainty of this node's existence / accuracy.
 */
/**
 * Knowledge graph edges (typed relationships).
 * Models semantic links between knowledge nodes (e.g. IS_A, HAS_PART, CAUSED_BY).
 *
 * `bidirectional = 1` means the edge applies in both directions (e.g. SIBLING_OF).
 * `weight` ∈ [0, 1] represents relationship strength / confidence.
 */
/**
 * Ingested document registry.
 *
 * Tracks every external document (PDF, Markdown, web page, etc.) that has
 * been chunked and embedded into this agent's brain.
 *
 * `content_hash` enables idempotent re-ingestion (skip if unchanged).
 */
/**
 * Document chunk table.
 *
 * Each chunk corresponds to a contiguous passage of text extracted from a
 * parent document. `trace_id` links to the corresponding memory trace so
 * retrieval pipelines can cross-reference vector search results.
 */
/**
 * Document image table.
 *
 * Stores visual assets extracted from documents (e.g. figures, diagrams).
 * `caption` and `embedding` support multimodal retrieval.
 */
/**
 * Consolidation log.
 *
 * Records each offline consolidation run — the analogue of slow-wave sleep
 * memory consolidation. Tracks how many traces were pruned, merged, derived
 * (by inference), or compacted (losslessly compressed).
 */
/**
 * Retrieval feedback signals.
 *
 * Captures explicit (thumbs up/down) or implicit (click, dwell time, follow-up)
 * feedback on retrieved memory traces. Used by the spaced-repetition scheduler
 * to modulate `strength` and `stability` updates (Hebbian reinforcement).
 *
 * `signal` examples: 'positive', 'negative', 'neutral', 'implicit_positive'.
 */
/**
 * Conversation sessions.
 *
 * Provides a lightweight conversational buffer independent of external message
 * stores. Primarily used for episodic memory encoding (conversation → trace).
 */
/**
 * Conversation messages.
 *
 * Each message belongs to a conversation. `role` follows the OpenAI convention:
 * 'user' | 'assistant' | 'system' | 'tool'.
 */
/**
 * Prospective memory items table.
 *
 * Stores time-based, event-based, and context-based reminders/intentions
 * that the ProspectiveMemoryManager checks each turn. Items are registered
 * automatically from commitment and intention observation notes.
 *
 * `trigger_type` determines how the item fires:
 * - 'time_based': fires at or after `trigger_at` timestamp
 * - 'event_based': fires when `trigger_event` name occurs
 * - 'context_based': fires when embedding similarity to `cue_embedding` exceeds threshold
 */
// ---------------------------------------------------------------------------
// Brain
// ---------------------------------------------------------------------------

function brainCoordinationKey(brainId: string, prefix: string): string {
  return JSON.stringify([prefix, brainId]);
}

/**
 * Unified cross-platform connection manager for a single agent's persistent brain.
 *
 * Uses the `StorageAdapter` interface from `@framers/sql-storage-adapter` to
 * support multiple backends (better-sqlite3, sql.js, IndexedDB, Postgres, etc.)
 * transparently. All methods are async.
 *
 * **Usage:**
 * ```ts
 * const brain = await Brain.open('/path/to/agent/brain.sqlite');
 *
 * // Async query API for subsystems
 * const row = await brain.get<{ value: string }>('SELECT value FROM brain_meta WHERE key = ?', ['schema_version']);
 *
 * // Meta helpers
 * await brain.setMeta('last_sync', Date.now().toString());
 * const ver = await brain.getMeta('schema_version'); // '1'
 *
 * await brain.close();
 * ```
 *
 * Subsystems (KnowledgeGraph, MemoryGraph, ConsolidationLoop, etc.)
 * receive the `Brain` instance and call its async proxy methods
 * (`run`, `get`, `all`, `exec`, `transaction`) for all database operations.
 */
export class Brain {
  /**
   * The cross-platform storage adapter backing this brain.
   * Not exposed publicly — consumers use the async proxy methods instead.
   * A PostgreSQL adapter is held through its routing view: the same adapter, whose statements run on the transaction of
   * a write-barrier holder while one runs in the caller's async context, and on the adapter as it is otherwise.
   */
  private readonly _adapter: StorageAdapter;

  /**
   * Platform-aware feature bundle (dialect, FTS, BLOB codec, exporter).
   * Created by `createStorageFeatures(adapter)` during `open()`.
   */
  private readonly _features: StorageFeatures;

  /** Physical table names for this Brain. */
  readonly tables: BrainTableNames;

  /**
   * Brain identifier used to scope every brain-owned table row.
   *
   * In SQLite per-file mode, defaults to the file basename (or `'default'`
   * for `:memory:`); subsystems pass it through to the `brain_id` column
   * on every INSERT/UPDATE and into every WHERE clause on SELECT.
   *
   * In Postgres mode (multi-tenant), this is required and must be unique
   * per brain across the database.
   */
  readonly #brainId: string;

  /**
   * Opaque process-local key for coordinating operations that target the
   * same durable storage resource. It intentionally contains no path or
   * connection-string material.
   */
  readonly #coordinationToken: object;

  /**
   * The SQLite file this Brain was opened on by its path, as the coordination identity reads it; undefined for a Brain
   * opened on an adapter the caller built, or on a file whose identity is not known. A deletion reads it to find the
   * token a Brain of another id holds on the same file ({@link Brain.siblingCoordinationToken}).
   */
  #fileIdentity: { dbPath: string; adapterKind: string; resource: SqliteOpenedResource } | undefined;

  // ---------------------------------------------------------------------------
  // Constructor (private — use Brain.open())
  // ---------------------------------------------------------------------------

  /**
   * Private constructor — use `Brain.open(dbPath)` instead.
   *
   * @param adapter  - A fully initialised StorageAdapter instance.
   * @param features - Platform-aware feature bundle.
   * @param brainId  - Brain identifier used to scope multi-tenant queries.
   * @param coordinationToken - Opaque identity of the backing store and brain.
   */
  private constructor(
    adapter: StorageAdapter,
    features: StorageFeatures,
    brainId: string,
    coordinationToken: object,
    readonly tablePrefix: string,
  ) {
    this.tables = brainTableNames(tablePrefix);
    this._adapter = trackAdapterTransactions(routedAdapter(adapter));
    this._features = features;
    this.#brainId = brainId;
    this.#coordinationToken = coordinationToken;
  }

  /**
   * Brain identifier scoping every query through this Brain instance.
   * Subsystems (KnowledgeGraph, MemoryGraph, ConsolidationLoop) read this
   * to inject `brain_id` into their own SQL.
   */
  get brainId(): string {
    return this.#brainId;
  }

  /**
   * Opaque identity used to serialize same-process operations across
   * separate Brain handles that address the same backing store.
   */
  get coordinationToken(): object {
    return this.#coordinationToken;
  }

  /**
   * @internal Lineage token for one relationship pair's event history. Changes when
   * `importFromSqlite` replaces that pair's history and stays stable for unchanged pairs.
   */
  getRelationshipHistoryToken(
    agentId: string,
    counterpartyKind: string,
    counterpartyId: string,
  ): string {
    const lineage = relationshipLineageOf(this.#coordinationToken);
    const key = JSON.stringify([agentId, counterpartyKind, counterpartyId]);
    return `${lineage.replaceGen}:${lineage.pairGen.get(key) ?? 0}`;
  }

  // ---------------------------------------------------------------------------
  // Async factories (three named entry points)
  //
  // Naming convention:
  //   - openSqlite / openPostgres: factory by-DIALECT. The caller specifies
  //     "I want a SQLite-backed brain at this file" or "I want a Postgres-
  //     backed brain at this URL." The adapter is constructed internally.
  //   - openWithAdapter: factory by-PRE-BUILT-ADAPTER. The caller has already
  //     built the StorageAdapter (e.g., to share a connection pool with
  //     another subsystem) and hands it to Brain to consume.
  //
  // The naming asymmetry is intentional: the first two are dialect-specific
  // entry points; the third is the escape hatch for advanced cases where the
  // adapter is owned outside the Brain.
  // ---------------------------------------------------------------------------

  /**
   * Open a Brain backed by SQLite. Tries adapters in order:
   * better-sqlite3 (Node native) -> sql.js (WASM) -> indexeddb (browser).
   *
   * The file is opened with `PRAGMA secure_delete = ON`, so the bytes of a
   * deleted row are overwritten in the file. There is no option to turn it
   * off. A Brain on an adapter the caller opened ({@link Brain.openWithAdapter})
   * keeps the setting the caller gave the adapter.
   *
   * @param dbPath - File path. Use `:memory:` for in-process testing.
   * @param opts.brainId - Optional explicit brainId; defaults to file basename
   *   (or `'default'` for `:memory:`).
   * @param opts.priority - Override the default adapter priority.
   * @param opts.coordinationToken - Optional process-local identity for
   *   non-filesystem adapters whose resource name is adapter-specific.
   * @returns A fully initialised `Brain` instance with the latest schema.
   */
  static async openSqlite(
    dbPath: string,
    opts: {
      brainId?: string;
      priority?: ('better-sqlite3' | 'sqljs' | 'indexeddb')[];
      coordinationToken?: object;
      tablePrefix?: string;
    } = {},
  ): Promise<Brain> {
    const adapter = await resolveStorageAdapter({
      filePath: dbPath,
      priority: opts.priority ?? ['better-sqlite3', 'sqljs', 'indexeddb'],
      quiet: true,
    });
    try {
      return await Brain.openSqliteOnAdapter(adapter, dbPath, opts);
    } catch (error) {
      await adapter.close().catch(() => undefined);
      throw error;
    }
  }

  /** Applies the SQLite file defaults to a view on an already opened path adapter. @internal */
  static async openSqliteOnAdapter(
    adapter: StorageAdapter,
    dbPath: string,
    opts: { brainId?: string; coordinationToken?: object; tablePrefix?: string } = {},
  ): Promise<Brain> {
    return initializeStorageTables(adapter, async () => {
      const openedResource = await inspectSqliteOpenedResource(adapter, dbPath);
      const brainId = opts.brainId ?? deriveBrainIdFromPath(dbPath, openedResource);
      const tablePrefix = await resolveBrainTablePrefix(adapter, opts.tablePrefix);
      const coordinationKey = brainCoordinationKey(brainId, tablePrefix);
      const usesFileIdentity =
        adapter.kind === 'better-sqlite3' ||
        (adapter.kind === 'sqljs' && adapter.capabilities.has('persistence'));
      const identity = usesFileIdentity && dbPath !== ':memory:'
        ? await sqliteCoordinationIdentity(
            dbPath,
            coordinationKey,
            adapter.kind,
            openedResource,
          )
        : null;
      const coordinationToken =
        opts.coordinationToken ??
        (identity
          ? internCoordinationToken(identity)
          : coordinationTokenForAdapter(adapter, coordinationKey));
      rememberAdapterCoordinationToken(adapter, coordinationKey, coordinationToken);
      const brain = await Brain._initialize(adapter, brainId, coordinationToken, tablePrefix, 'by-path');
      if (identity) brain.#fileIdentity = { dbPath, adapterKind: adapter.kind, resource: openedResource };
      return brain;
    });
  }

  /**
   * The coordination token a Brain of `brainId` in the table family `tablePrefix`, on the store `brain` was opened on,
   * holds in this process: one opened on the same adapter object, or by the path of the same SQLite file. Undefined
   * when no such Brain was opened here, and for a Brain opened on another adapter object of the same database. A
   * deletion that erases a person from that Brain reaches, by the token, the cognitive memory open over it in this
   * process.
   *
   * @internal
   */
  static async siblingCoordinationToken(brain: Brain, brainId: string, tablePrefix: string): Promise<object | undefined> {
    const coordinationKey = brainCoordinationKey(brainId, tablePrefix.toLowerCase());
    const remembered = rememberedAdapterCoordinationToken(brain._adapter, coordinationKey);
    if (remembered) return remembered;
    const file = brain.#fileIdentity;
    if (!file) return undefined;
    const identity = await sqliteCoordinationIdentity(file.dbPath, coordinationKey, file.adapterKind, file.resource);
    return identity ? coordinationTokens.get(identity)?.deref() : undefined;
  }

  /**
   * The SQLite file `brain` was opened on by its path, as its coordination identity read it; undefined for a Brain opened
   * on an adapter the caller built. sql.js names no file in `PRAGMA database_list`, so a deletion reads it here.
   *
   * @internal
   */
  static filePathOf(brain: Brain): string | undefined {
    return brain.#fileIdentity?.dbPath;
  }

  /**
   * A Brain over `adapter` for `brainId` in an existing table family, for a deletion's erase of one subject in a Brain
   * the caller did not open. It runs no DDL, no migration, no seeding and no repair, holds no lease, and its adapter is
   * the caller's: nothing closes it through the view. Its statements go through `adapter`, so on a PostgreSQL store
   * they run on the holder of the write barrier the caller holds.
   *
   * @param coordinationToken - The token a Brain of that id holds in this process, when one does: the view then shares
   *   its page and scope queues. A new token otherwise.
   * @internal
   */
  static erasureView(adapter: StorageAdapter, opts: { brainId: string; tablePrefix: string; coordinationToken?: object }): Brain {
    return new Brain(adapter, createStorageFeatures(adapter), opts.brainId, opts.coordinationToken ?? {}, opts.tablePrefix.toLowerCase());
  }

  /**
   * Open a Brain backed by PostgreSQL. Requires the `pg` npm package and
   * a reachable Postgres instance.
   *
   * Every integer column of the Brain's schema is `BIGINT` on Postgres, and
   * this adapter reads `BIGINT` as a number, as SQLite returns its integers:
   * a trace's retrieval count, access and creation times and deleted flag
   * load as numbers on both dialects.
   *
   * @param connectionString - Standard Postgres connection URL.
   * @param opts.brainId - REQUIRED. Used to scope every query so multiple
   *   brains can share one Postgres database without leaking rows.
   * @param opts.poolSize - pg connection pool size. Defaults to 10.
   */
  static async openPostgres(
    connectionString: string,
    opts: { brainId: string; poolSize?: number; tablePrefix?: string },
  ): Promise<Brain> {
    if (!opts.brainId) {
      throw new Error('Brain.openPostgres: opts.brainId is required (Postgres mode is multi-tenant)');
    }
    // Use createPostgresAdapter directly so we can pass pool size; the
    // resolveStorageAdapter facade only forwards `connectionString`.
    let adapter: StorageAdapter;
    try {
      adapter = await createPostgresAdapter({
        connectionString,
        max: opts.poolSize ?? 10,
        // pg reads BIGINT as a string by default; the Brain's integer columns are BIGINT here.
        typeParsers: { int8: 'number' },
      });
      await adapter.open();
    } catch (err) {
      const safe = redactPostgresPassword(connectionString);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Brain.openPostgres: connection failed for ${safe}: ${msg}`);
    }
    try {
      const tablePrefix = await resolveBrainTablePrefix(adapter, opts.tablePrefix);
      const coordinationKey = brainCoordinationKey(opts.brainId, tablePrefix);
      const coordinationToken = internCoordinationToken(
        postgresCoordinationIdentity(connectionString, coordinationKey),
      );
      rememberAdapterCoordinationToken(adapter, coordinationKey, coordinationToken);
      return await Brain._initialize(adapter, opts.brainId, coordinationToken, tablePrefix);
    } catch (error) {
      await adapter.close().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Open a Brain with a pre-resolved StorageAdapter. Use when sharing an
   * adapter across subsystems (e.g., wilds-ai foundation pool + brain) or
   * when the consumer needs full control over adapter resolution.
   *
   * **CONCURRENCY CAVEAT (Postgres adapters):** the underlying
   * `PostgresAdapter` tracks `transactionalClient` as instance-shared
   * mutable state. Two concurrent `Brain.transaction(...)` calls on the
   * same shared adapter (or any subsystem call that internally opens a
   * transaction) will overwrite each other's connection assignment, which
   * corrupts both transactions silently. If the consumer dispatches
   * concurrent writes through subsystems sharing one adapter, either:
   *   1. construct a fresh `PostgresAdapter` per logical actor, OR
   *   2. serialize transactions at the consumer layer until the adapter
   *      gets `AsyncLocalStorage`-tracked transactional clients.
   * Non-transactional concurrent reads/writes against a shared adapter
   * are safe (the pool handles those correctly).
   *
   * **INTEGER COLUMNS (Postgres adapters):** the Brain's integer columns are
   * `BIGINT` on Postgres, which pg reads as strings unless the adapter is
   * opened with `typeParsers: { int8: 'number' }`, as {@link Brain.openPostgres}
   * opens its own. Read as strings, a trace's retrieval count and times load
   * as text, and an access appends to the count instead of adding to it.
   *
   * @param adapter - Pre-built StorageAdapter instance.
   * @param opts.brainId - Required for postgres-kind adapters; optional for
   *   sqlite-kind adapters (defaults to `'default'`).
   * @param opts.coordinationToken - Optional shared opaque token for separate
   *   adapter objects that address the same backing database and brain.
   */
  static async openWithAdapter(
    adapter: StorageAdapter,
    opts: { brainId?: string; coordinationToken?: object; tablePrefix?: string } = {},
  ): Promise<Brain> {
    const isPostgres = adapter.kind.includes('postgres');
    if (isPostgres && !opts.brainId) {
      throw new Error(
        'Brain.openWithAdapter: opts.brainId is required for postgres-kind adapters',
      );
    }
    const brainId = opts.brainId ?? 'default';
    return initializeStorageTables(adapter, async () => {
      const tablePrefix = await resolveBrainTablePrefix(adapter, opts.tablePrefix);
      const coordinationKey = brainCoordinationKey(brainId, tablePrefix);
      const remembered = rememberedAdapterCoordinationToken(adapter, coordinationKey);
      if (
        opts.coordinationToken &&
        remembered &&
        remembered !== opts.coordinationToken
      ) {
        throw new Error(
          'Brain.openWithAdapter: coordinationToken conflicts with the token already ' +
            'registered for this adapter and brainId',
        );
      }
      const coordinationToken =
        opts.coordinationToken ?? remembered ?? coordinationTokenForAdapter(adapter, coordinationKey);
      rememberAdapterCoordinationToken(adapter, coordinationKey, coordinationToken);
      return Brain._initialize(adapter, brainId, coordinationToken, tablePrefix);
    });
  }

  /**
   * Internal common initialization path used by all three factories.
   *
   * Sequence:
   * 1. Build platform-aware feature bundle.
   * 2. Set WAL mode (dialect.pragma returns null on Postgres).
   * 3. Enable foreign key enforcement (dialect.pragma returns null on Postgres).
   * 4. Turn `secure_delete` on for a database this class opened from a file path (`opened` is `'by-path'`), so a
   *    deleted row's bytes are overwritten. An adapter the caller opened is left as the caller set it.
   * 5. Run the pending schema migrations (idempotent; no-op for fresh DBs and the latest schema).
   * 6. Apply full DDL via _initSchema().
   * 7. File the brain's traces that hold `scope_id` `''` while their metadata names a scope id (`fillScopeIds`).
   * 8. Register each conversation scope that holds traces and has no row in `memory_scopes`.
   * 9. Seed brain_meta defaults.
   * 10. Repair the full-text index (SQLite).
   */
  private static async _initialize(
    adapter: StorageAdapter,
    brainId: string,
    coordinationToken: object,
    tablePrefix: string,
    opened: 'by-path' | 'by-adapter' = 'by-adapter',
  ): Promise<Brain> {
    const features = createStorageFeatures(adapter);
    const brain = new Brain(adapter, features, brainId, coordinationToken, tablePrefix);

    const walPragma = features.dialect.pragma('journal_mode', 'WAL');
    if (walPragma) await adapter.exec(walPragma);

    const fkPragma = features.dialect.pragma('foreign_keys', 'ON');
    if (fkPragma) await adapter.exec(fkPragma);

    if (opened === 'by-path') {
      const secure = features.dialect.pragma('secure_delete', 'ON');
      if (secure) await adapter.exec(secure);
    }

    await MigrationRunner.runPending(adapter, features, brainId, MIGRATIONS, brain.tables);
    await brain._initSchema();
    // A release older than `scope_id` writes the column's default, '', to a brain at version 3 too, whose migration
    // never runs again.
    await fillScopeIds(adapter, brainId, brain.tables);
    // A conversation trace another writer filed with no registry row (an import, an older file copied in) gets its
    // scope's row here, so no scope holds traces the registry does not name.
    await registerUnregisteredConversationScopes(adapter, brainId, brain.tables);
    await brain._seedMeta();
    await brain._repairFullTextIndex();

    return brain;
  }

  // ---------------------------------------------------------------------------
  // Async proxy methods (for consumer subsystems)
  // ---------------------------------------------------------------------------

  /**
   * Execute a mutation statement (INSERT, UPDATE, DELETE).
   *
   * On a SQLite adapter, called from inside a {@link transaction} callback, the statement runs in that transaction in
   * turn with the work queued on its handle: it waits for a savepoint the library holds open there, so a rollback to
   * that savepoint never undoes it. `get`, `all` and `exec` do the same. On PostgreSQL these calls go to the pool as
   * before, outside the transaction.
   *
   * @param sql    - SQL statement with `?` positional placeholders.
   * @param params - Parameter array matching the placeholders.
   * @returns Metadata about affected rows.
   */
  async run(sql: string, params?: StorageParameters): Promise<StorageRunResult> {
    return inTransactionTurn(this._adapter, () => this._adapter.run(sql, params), true);
  }

  /**
   * Retrieve a single row (or null if none found).
   *
   * On a SQLite adapter inside {@link transaction}, waits its turn behind any open library savepoint (see {@link run}).
   *
   * @param sql    - SQL SELECT statement.
   * @param params - Parameter array.
   * @returns First matching row or null.
   */
  async get<T = unknown>(sql: string, params?: StorageParameters): Promise<T | null> {
    return inTransactionTurn(this._adapter, () => this._adapter.get<T>(sql, params), false);
  }

  /**
   * Retrieve all rows matching the statement.
   *
   * On a SQLite adapter inside {@link transaction}, waits its turn behind any open library savepoint (see {@link run}).
   *
   * @param sql    - SQL SELECT statement.
   * @param params - Parameter array.
   * @returns Array of matching rows (empty array if none).
   */
  async all<T = unknown>(sql: string, params?: StorageParameters): Promise<T[]> {
    return inTransactionTurn(this._adapter, () => this._adapter.all<T>(sql, params), false);
  }

  /**
   * Execute a script containing multiple SQL statements.
   *
   * On a SQLite adapter inside {@link transaction}, waits its turn behind any open library savepoint (see {@link run}).
   *
   * @param sql - SQL script (semicolon-delimited statements).
   */
  async exec(sql: string): Promise<void> {
    return inTransactionTurn(this._adapter, () => this._adapter.exec(sql), true);
  }

  /**
   * Execute a callback within a database transaction.
   *
   * The transaction is automatically committed on success or rolled back
   * on error. On a PostgreSQL adapter a souled agent keeps its store on
   * (`soulStore`), it waits for the transactions this library opened earlier
   * on the same adapter object to end, so no two of them run at once
   * ({@link withAdapterTransactionLock}); a transaction opened inside another
   * runs at once. On every other adapter it runs as the adapter runs it.
   *
   * @param fn - Async callback receiving a transactional adapter.
   * @returns Result of the callback.
   */
  async transaction<T>(fn: (trx: StorageAdapter) => Promise<T>): Promise<T> {
    return withAdapterTransactionLock(this._adapter, () => {
      // On PostgreSQL outside a write-barrier holder, `routedAdapter.transaction()` registers the
      // transaction in `runWithActiveTransaction`; on non-PostgreSQL adapters, `trackAdapterTransactions()`
      // does the same so host-opened `adapter.transaction()` calls participate too. Delegate directly
      // to avoid double-registering a second session.
      if (
        (isRoutedAdapter(this._adapter) && !heldBarrier(this._adapter)) ||
        hasTrackedTransactions(this._adapter)
      ) {
        return this._adapter.transaction(fn);
      }
      return recordAdapterTransaction(
        this._adapter,
        this._adapter.transaction((trx) =>
          runWithActiveTransaction(
            this._adapter,
            trx,
            (guardedTrx) => fn(guardedTrx),
            { guard: !heldBarrier(this._adapter) },
          ),
        ),
      );
    });
  }

  /**
   * Expose the raw storage adapter for advanced usage.
   *
   * Code that needs the adapter itself reads it here; the brain's own
   * queries go through `run`, `get`, `all` and `transaction`.
   */
  get adapter(): StorageAdapter {
    return this._adapter;
  }

  /**
   * Platform-aware feature bundle (dialect, FTS, BLOB codec, exporter).
   * Consumers use this to generate cross-platform SQL instead of hardcoding
   * SQLite-specific syntax.
   */
  get features(): StorageFeatures {
    return this._features;
  }

  // ---------------------------------------------------------------------------
  // Private init helpers
  // ---------------------------------------------------------------------------

  /**
   * Execute idempotent DDL statements to initialize the schema.
   * `CREATE TABLE IF NOT EXISTS` is safe to re-run, so a sequential setup path
   * is sufficient and avoids adapter-specific transaction quirks during DDL.
   */
  private async _initSchema(): Promise<void> {
    const adapter = this._adapter;
    const ddlStatements = brainSchemaSql(this.tables, this.tablePrefix);

    const postgres = this._features.dialect.name === 'postgres';
    for (const statement of ddlStatements) {
      const normalized = this._normalizeDdlForDialect(statement);
      if (postgres) await execSchemaScriptOnPostgres(adapter, normalized);
      else await retryLostCreate(() => adapter.exec(normalized));
    }

    await widenArchiveTimestamps(adapter, this.tablePrefix);

    // A table another path created without `scope_id` (a migration engine's copy) gains it here; a fresh table has it.
    // The step makes two indexes, and the first opens of several brains make them at the same moment, so an open can
    // lose the race for one and then for the other: retryLostCreate runs the step until a run loses none.
    await retryLostCreate(async () => {
      await ensureScopeIdColumn(adapter, this.tables);
    });
    await retryLostCreate(() => ensureReminderColumns(adapter, this.tables));

    // FTS index via feature abstraction (FTS5 on SQLite, tsvector/GIN on Postgres).
    // SQL.js builds may not include FTS5, so keep the core schema independent.
    const ftsDdl = this._features.fts.createIndex({
      table: this.tables.memory_traces_fts,
      columns: ['content', 'tags'],
      contentTable: this.tables.memory_traces,
      tokenizer: 'porter ascii',
    });
    try {
      await retryLostCreate(() => adapter.exec(ftsDdl));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('no such module: fts5')) {
        throw error;
      }
    }
  }

  private _normalizeDdlForDialect(statement: string): string {
    if (this._features.dialect.name !== 'postgres') {
      return statement;
    }

    return statement
      .replace(/\bINTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT\b/g, this._features.dialect.autoIncrementPrimaryKey())
      // SQLite stores every INTEGER as a 64-bit value, but Postgres INTEGER is int4
      // (max 2_147_483_647). Millisecond-epoch columns (`created_at`, `last_accessed`,
      // `ingested_at`, `trigger_at`, ...) hold Date.now() values (~1.78e12) that overflow
      // int4 with `value out of range for type integer` (pg_strtoint32). Map every
      // remaining INTEGER to BIGINT so Postgres matches SQLite's integer width. Runs after
      // the AUTOINCREMENT rewrite, so identity columns become `BIGINT GENERATED ALWAYS AS
      // IDENTITY` (valid, and consistent with the 64-bit surrogate keys SQLite produces).
      .replace(/\bINTEGER\b/g, 'BIGINT')
      .replace(/\bBLOB\b/g, 'BYTEA');
  }

  /**
   * Repair the full-text index when it disagrees with the content table,
   * checked on every open.
   *
   * `memory_traces_fts` is external-content with no triggers, so it only
   * covers rows a writer synced. Brains written through the cognitive
   * pipeline before `MemoryStore.store()` synced carry an EMPTY index, a
   * failed sync leaves one row out, and a revival leaves the entry under its
   * old rowid behind: the upsert rewrites the row in place, and
   * `MemoryStore.store()` then moves it to a fresh rowid. Each makes the
   * index's set of document ids differ from the content table's rowids. Both
   * sets hold unique ids, so they are equal exactly when both counts equal
   * the size of their join (|T ∩ D| = |T| = |D|); anything else triggers a
   * rebuild from the content table. That is exact (defects cannot cancel)
   * and costs one primary-key probe into the index's document table per
   * content row, with no temporary index.
   *
   * The check cannot see indexed content rewritten under an unchanged
   * rowid set. The writers that rewrite indexed text in place
   * (MemoryUpdateTool, the Memory facade, ConsolidationLoop, SqliteImporter's
   * tag merge, and `MemoryStore.store()` when a revival's move fails) rebuild
   * the index themselves, and so do the writers that hard delete traces
   * (`importFromSqlite`, `MemoryStore.deleteTraces` and `Memory.deleteTraces`).
   * SQLite only: on Postgres the index is a column of each row, and every
   * open fills the rows where it is null. Best-effort: nothing here may
   * block opening the brain.
   */
  private async _repairFullTextIndex(): Promise<void> {
    if (this._features.dialect.name === 'postgres') {
      return;
    }
    try {
      const sets = await this._adapter.get<{
        trace_rows: number;
        indexed_docs: number;
        matched: number;
      }>(
        `SELECT (SELECT count(*) FROM ${this.tables.memory_traces}) AS trace_rows,
                (SELECT count(*) FROM ${this.tables.memory_traces_fts}_docsize) AS indexed_docs,
                (SELECT count(*) FROM ${this.tables.memory_traces} t
                   JOIN ${this.tables.memory_traces_fts}_docsize d ON d.rowid = t.rowid) AS matched`,
      );
      if (
        !sets ||
        (Number(sets.trace_rows) === Number(sets.matched) &&
          Number(sets.indexed_docs) === Number(sets.matched))
      ) {
        return;
      }
      await this._adapter.exec(this._features.fts.rebuildCommand(this.tables.memory_traces_fts));
    } catch (error) {
      this._warnFullTextIndexError('repair', error);
    }
  }

  /**
   * Rebuild this brain's full-text index from its traces (best-effort), with
   * the statement `fullTextRebuild` returns: the whole index on SQLite, the
   * `_tsv` column of this brain's rows on Postgres. Used after bulk writes
   * that bypass per-row syncing.
   */
  private async _rebuildFullTextIndex(): Promise<void> {
    try {
      const rebuild = this.fullTextRebuild();
      await this._adapter.run(rebuild.sql, rebuild.params);
    } catch (error) {
      this._warnFullTextIndexError('rebuild', error);
    }
  }

  /** Log a full-text index failure, staying silent when the database holds no index. */
  private _warnFullTextIndexError(action: 'repair' | 'rebuild', error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    // A database the index was never created in has nothing to maintain. sql.js and the IndexedDB
    // adapter get an FTS4 index (sql-storage-adapter 0.7.5 and later), every other SQLite adapter FTS5.
    if (message.includes('no such module: fts5') || message.includes(`no such table: ${this.tables.memory_traces_fts}`)) {
      return;
    }
    console.warn(`[Brain] full-text index ${action} failed: ${message}`);
  }

  /**
   * Seed `brain_meta` with mandatory keys on first creation.
   * Uses INSERT OR IGNORE to be idempotent on subsequent opens.
   */
  private async _seedMeta(): Promise<void> {
    const { dialect } = this._features;
    // INSERT OR IGNORE is idempotent — no transaction needed.
    // Avoids sql.js "cannot rollback" errors when DDL from _initSchema()
    // leaves the connection in an implicit-commit state.
    await this._adapter.run(
      dialect.insertOrIgnore(this.tables.brain_meta, ['brain_id', 'key', 'value'], ['?', '?', '?']),
      [this.#brainId, 'schema_version', String(LATEST_SCHEMA_VERSION)],
    );
    await this._adapter.run(
      dialect.insertOrIgnore(this.tables.brain_meta, ['brain_id', 'key', 'value'], ['?', '?', '?']),
      [this.#brainId, 'created_at', Date.now().toString()],
    );
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Read a value from the `brain_meta` key-value store.
   *
   * @param key - The metadata key to look up.
   * @returns The stored string value, or `undefined` if the key does not exist.
   */
  async getMeta(key: string): Promise<string | undefined> {
    const row = await this._adapter.get<{ value: string }>(
      `SELECT value FROM ${this.tables.brain_meta} WHERE brain_id = ? AND key = ?`,
      [this.#brainId, key],
    );

    return row?.value;
  }

  /**
   * Upsert a value into the `brain_meta` key-value store.
   *
   * Uses `INSERT OR REPLACE` semantics — creates the row if absent, or
   * overwrites if present.
   *
   * @param key   - The metadata key.
   * @param value - The string value to store.
   */
  async setMeta(key: string, value: string): Promise<void> {
    await this._adapter.run(
      this._features.dialect.insertOrReplace(
        this.tables.brain_meta,
        ['brain_id', 'key', 'value'],
        ['?', '?', '?'],
        'brain_id, key',
      ),
      [this.#brainId, key, value],
    );
  }

  /**
   * Check whether a given embedding dimension is compatible with this brain.
   *
   * On first call (no stored `embedding_dimensions`), returns `true` and stores
   * the provided dimension for future compatibility checks.
   *
   * Subsequent calls compare `dimensions` against the stored value.
   * Mismatches indicate that a different embedding model was used to encode
   * memories — mixing dimensions would corrupt vector similarity searches.
   *
   * @param dimensions - The embedding vector length to check (e.g. 1536 for OpenAI ada-002).
   * @returns `true` if compatible (or no prior value), `false` on mismatch.
   */
  async checkEmbeddingCompat(dimensions: number): Promise<boolean> {
    const stored = await this.getMeta('embedding_dimensions');

    if (stored === undefined) {
      // First embedding model encounter — store and accept.
      await this.setMeta('embedding_dimensions', String(dimensions));
      return true;
    }

    return parseInt(stored, 10) === dimensions;
  }

  /**
   * The statement that rebuilds this brain's full-text index from its traces,
   * for `run()` on the brain or on a transaction. SQLite keeps the index in
   * one FTS5 table per file and rebuilds it whole. Postgres keeps it in the
   * `_tsv` column of the `memory_traces` table every brain shares, so there
   * the statement updates this brain's rows only.
   *
   * @returns The SQL and its parameters.
   */
  fullTextRebuild(): { sql: string; params: unknown[] } {
    const sql = this._features.fts.rebuildCommand(this.tables.memory_traces_fts);
    if (this._features.dialect.name !== 'postgres') {
      return { sql, params: [] };
    }
    return { sql: `${sql} ${/\bwhere\b/i.test(sql) ? 'AND' : 'WHERE'} brain_id = ?`, params: [this.#brainId] };
  }

  /** The full-text write for one trace of this brain. */
  fullTextSyncForTrace(id: string, content: string, tags: string): { sql: string; params: unknown[] } {
    if (this._features.dialect.name === 'postgres') {
      const rebuild = this.fullTextRebuild();
      return { sql: `${rebuild.sql} AND id = ?`, params: [...rebuild.params, id] };
    }
    return {
      sql: this._features.fts.syncInsert(
        this.tables.memory_traces_fts,
        `(SELECT rowid FROM ${this.tables.memory_traces} WHERE brain_id = ? AND id = ?)`,
        ['content', 'tags'],
      ),
      params: [this.#brainId, id, content, tags],
    };
  }

  // ---------------------------------------------------------------------------
  // Portable artifact: export to / import from a SQLite snapshot
  // ---------------------------------------------------------------------------

  /**
   * Materialize this brain to a portable SQLite file at `targetPath`.
   *
   * Source can be any backend (SQLite, Postgres, Capacitor, etc.); output
   * is always a fresh SQLite file. Used by `.wildsoul`-style export and
   * other portability flows.
   *
   * Refuses to overwrite an existing file at `targetPath` so callers do
   * not silently lose data.
   *
   * The rows come from one consistent view of the database where it gives
   * one, Postgres or a SQLite file in WAL mode as `openSqlite` opens it (see
   * `_readSnapshot`), so a write that lands while the export runs is wholly
   * in the file or wholly out of it. The brain's scope-id form record
   * (`scope_id_form` in `brain_meta`; see `scopeIdForm.ts`) is read before
   * the rows and again after them: on a brain with one connection, which
   * reads no snapshot, a re-file that commits while the export reads makes
   * the export copy again, so the file's record names the form its rows are
   * in. The file is written under a temporary name beside `targetPath` and
   * moved there once whole: a failed export leaves nothing at `targetPath`,
   * and a retry can run. A file that appears at `targetPath` while the
   * export runs is kept, and the export fails.
   *
   * Forking semantics: rows are emitted with the source brainId. Importing
   * the resulting file under a different brainId produces a fork.
   *
   * @param targetPath - Destination file path. File must not exist.
   * @returns Bytes written to the destination file.
   * @throws When anything exists at `targetPath`, before the export or once
   *   it is written; or when the scope-id form record changed while the
   *   export read the rows, on each of three passes.
   */
  async exportToSqlite(targetPath: string): Promise<{ bytesWritten: number }> {
    // Refuse to overwrite anything at the target, a dangling link included.
    if (await entryExists(targetPath)) {
      throw new Error(`Brain.exportToSqlite: target already exists: ${targetPath}`);
    }

    for (let pass = 1; ; pass += 1) {
      const partialPath = `${targetPath}.partial-${uuidv4()}`;
      try {
        // Open a fresh SQLite Brain at the partial path. We import under the
        // source brainId so the export file is identifiable as belonging to
        // this brain even if the receiving Brain has a different id.
        const target = await Brain.openSqlite(partialPath, { brainId: this.#brainId, tablePrefix: '' });
        try {
          await this._readSnapshot(async (source) => {
            // The scope-id form record, read before the rows and again after
            // them. A brain on one connection reads no snapshot, so a re-file
            // another flow commits between two reads moves rows this pass has
            // not read yet; the pass is then made again, and the file's record
            // names the form its rows are in.
            const encoded = await readScopeIdFormRecord(source, this.#brainId, this.tables);
            // The portable tables, then the registry of conversation scopes and each subject's wiki pages, so a
            // subject's pages and its compile watermark travel with its traces, and the owner of older memory.
            for (const table of BRAIN_COPY_TABLES) {
              const order = NUMBERED_TABLES.has(table) ? ' ORDER BY id' : '';
              const rows = await source.all<Record<string, unknown>>(
                `SELECT * FROM ${this.tables[table]} WHERE brain_id = ?${order}`,
                [this.#brainId],
              );
              if (rows.length === 0) continue;

              // Upsert so source rows override the brain_meta defaults
              // (schema_version, created_at) seeded during target initialisation.
              await this._bulkCopy(target, table, rows, this.#brainId, { upsert: true, keepHistoryIds: true });
            }
            if ((await readScopeIdFormRecord(source, this.#brainId, this.tables)) !== encoded) {
              throw new ScopeIdFormChangedWhileCopied(
                `Brain.exportToSqlite: this brain's scope-id form record changed while it was exported, on each of ` +
                  `${SCOPE_ID_FORM_PASSES} passes`,
              );
            }
          });
          // Fold the write-ahead log into the file, so the one file moved into
          // place holds every row.
          const rollbackJournal = target._features.dialect.pragma('journal_mode', 'DELETE');
          if (rollbackJournal) {
            await target.exec(rollbackJournal);
          }
        } finally {
          await target.close();
        }
        await publishWithoutReplacing(partialPath, targetPath);
        break;
      } catch (error) {
        await Promise.all(
          ['', '-wal', '-shm', '-journal'].map((suffix) =>
            fs.rm(`${partialPath}${suffix}`, { force: true }).catch(() => undefined),
          ),
        );
        if (!(error instanceof ScopeIdFormChangedWhileCopied) || pass >= SCOPE_ID_FORM_PASSES) throw error;
      }
    }

    const stat = await fs.stat(targetPath);
    return { bytesWritten: stat.size };
  }

  /**
   * Run `read` against one consistent view of this brain's database, so that
   * rows written while it reads are all in the view or all out of it.
   *
   * - Postgres: a `REPEATABLE READ, READ ONLY` transaction on a pooled
   *   connection of its own; other connections' writes stay outside it.
   *   Called by work that holds the store's write barrier, `read` runs in
   *   that holder's transaction when it reads at `REPEATABLE READ`, and is
   *   refused before it runs when it reads at `READ COMMITTED`, where a row
   *   another connection commits between two of its statements would be
   *   seen by the second alone.
   * - A better-sqlite3 file in WAL mode (as `openSqlite` opens it): a read
   *   transaction on a second, read-only connection to the file. WAL gives
   *   it one snapshot, and the brain's own connection keeps writing.
   * - Anything else (an in-memory database, another adapter, another
   *   journal mode) has one connection that every call shares, so `read`
   *   runs on the brain's adapter as it is.
   *
   * @param read - Reads the view; its result is returned.
   * @throws Error on Postgres, called by work that holds the store's write
   *   barrier in a `READ COMMITTED` transaction: nothing is read.
   */
  async readConsistently<T>(read: (source: StorageAdapter) => Promise<T>): Promise<T> {
    return this._readSnapshot(read);
  }

  /** {@link readConsistently}, which an export of this brain reads through. */
  private async _readSnapshot<T>(read: (source: StorageAdapter) => Promise<T>): Promise<T> {
    if (this._features.dialect.name === 'postgres') {
      // A holder of the store's write barrier reads in its own transaction, whose isolation the holder chose: a
      // transaction's isolation cannot be set once it has run a query. Only a holder that reads at repeatable read
      // gives the one view this promises; in a weaker one the read is refused rather than made in a weaker view.
      if (heldBarrier(this._adapter) !== undefined) {
        if (heldIsolation(this._adapter) !== 'repeatable read') {
          throw new Error(
            "Brain: a consistent read inside a holder of the store's write barrier needs that holder's transaction to read at REPEATABLE READ",
          );
        }
        return read(this._adapter);
      }
      return withAdapterTransactionLock(this._adapter, () =>
        this._adapter.transaction(async (trx) => {
          await trx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
          return read(trx);
        }),
      );
    }
    if (this._adapter.kind !== 'better-sqlite3') {
      return read(this._adapter);
    }
    const main = (await this._adapter.all<{ name: string; file: string }>('PRAGMA database_list')).find(
      (database) => database.name === 'main',
    );
    const journal = await this._adapter.get<{ journal_mode: string }>('PRAGMA journal_mode');
    if (!main?.file || journal?.journal_mode?.toLowerCase() !== 'wal') {
      return read(this._adapter);
    }
    const reader = await resolveStorageAdapter({
      filePath: main.file,
      priority: ['better-sqlite3'],
      openOptions: { readOnly: true },
      quiet: true,
    });
    try {
      return await reader.transaction(read);
    } finally {
      await reader.close();
    }
  }

  /**
   * Load a portable SQLite file into this Brain's adapter.
   *
   * Forking semantics: rows from the source file are written under the
   * RECEIVING brain's `brainId`, not the brainId stored in the source
   * file. This means importing an `alice` snapshot into a Brain opened
   * with `brainId: 'alice-fork'` produces a fork with no shared identity.
   *
   * **CAVEAT:** importing from a file an older release wrote MUTATES the
   * source file. Opening the source via `Brain.openSqlite` runs its pending
   * migrations in place: v1 to v2 for a file from before 0.3.0, and v2 to v3,
   * which adds `memory_traces.scope_id` and fills it, for a file from before
   * 0.13.159. A release before 0.13.159 then fails to import the file into a
   * table without the column, since its import copies every column it reads.
   * The open also files the scope id of each source trace that a release
   * older than the column wrote. To preserve the source unchanged, copy the
   * file to a temp path before calling this method.
   *
   * A trace's episodic copy the file holds under another node id than its
   * trace's key (a release older than keyed copies recorded it so) is filed
   * under the key once the rows are in, with the relations that name it, so
   * a delete by its trace id finds it (`keyTraceCopies`); a copy whose key the
   * brain's own copy of the trace holds is deleted.
   *
   * A Brain a learning layer serves holds its plain `user` and `persona` scope
   * ids in the encoded form and records it in `brain_meta` (`scope_id_form`;
   * see `scopeIdForm.ts`). A source with the record whose `user` and
   * `persona` scope ids, in its traces, reminders and graph copies, hold
   * none of `/`, `%` and `:` reads the same in both forms and is taken as a
   * plain one: its record is not copied, so a Brain without the record stays
   * without it. A plain source goes into a Brain that holds the
   * record with its ids encoded as they are written, each trace's
   * knowledge-graph copy with it, merged or replaced. A source with the record
   * goes into a Brain without it, which gets the record, unless the Brain
   * holds a plain id the record would read as another, in a trace, reminder or copy:
   * then nothing is written and the call throws, naming the record. A replace
   * empties the brain first, so only its form counts. The handshake and every
   * write share one transaction, so a re-file or another import of the brain
   * that commits first is followed (on Postgres the import waits for the
   * brain's form lock); the source's record is read before the copy and again
   * after it, and the copy is made again when a re-file of the source
   * committed in between.
   *
   * The owner of each agent's memory from before per-user scope
   * (`memory_legacy_owner`) comes in with the rows: a merge keeps the owner
   * this brain records for an agent, which is never moved, and a replace
   * keeps none the file lacks.
   *
   * @param sourcePath - Source SQLite file path (typically produced by
   *   `Brain.exportToSqlite`).
   * @param opts.strategy - `'merge'` (default) upserts on key collisions and adds only new log and feedback entries.
   *   `'replace'` wipes all rows for the receiving `brainId` first.
   * @returns Counts of rows imported per table.
   * @throws When the source holds several brain ids, or when the scope-id
   *   form handshake refuses it, naming the record (`scope_id_form`).
   */
  async importFromSqlite(
    sourcePath: string,
    opts: { strategy?: 'merge' | 'replace' } = {},
  ): Promise<{ tablesImported: Record<string, number> }> {
    const strategy = opts.strategy ?? 'merge';

    // Peek at the source's brain_meta BEFORE opening it as a Brain. Opening
    // via Brain.openSqlite without a brainId would derive one from the file
    // path and pollute brain_meta with that synthetic id (via _seedMeta),
    // breaking the single-brain check below. We use a raw adapter for the
    // peek so we don't trigger any seeding.
    const peekAdapter = await resolveStorageAdapter({
      filePath: sourcePath,
      priority: ['better-sqlite3', 'sqljs'],
      quiet: true,
    });
    let sourceBrainIds: { brain_id: string }[] = [];
    try {
      // Check brain_meta has the brain_id column before querying it. v1
      // schemas (pre-0.3.0) only have key/value columns; the SELECT would
      // throw "no such column: brain_id" otherwise. When the column is
      // missing, treat as a single-brain v1 source (the auto-migration on
      // Brain.openSqlite below will add brain_id and namespace by the
      // path-derived brainId, then importFromSqlite proceeds normally).
      const cols = await peekAdapter.all<{ name: string }>(
        `PRAGMA table_info(brain_meta)`,
      );
      const hasBrainIdColumn = cols.some((c) => c.name === 'brain_id');
      if (hasBrainIdColumn) {
        sourceBrainIds = await peekAdapter.all<{ brain_id: string }>(
          `SELECT DISTINCT brain_id FROM brain_meta WHERE brain_id IS NOT NULL`,
        );
      }
      // Each table copied whole must name the same brain as the file's metadata.
      const named = new Set(sourceBrainIds.map((row) => row.brain_id));
      for (const table of [...CONVERSATION_SCOPE_TABLES, LEGACY_OWNER_TABLE, ...RELATIONSHIP_TABLES, 'prospective_items']) {
        const columns = await peekAdapter.all<{ name: string }>(`PRAGMA table_info(${table})`);
        if (!columns.some((column) => column.name === 'brain_id')) continue;
        const rows = await peekAdapter.all<{ brain_id: string }>(
          `SELECT DISTINCT brain_id FROM ${table} WHERE brain_id IS NOT NULL`,
        );
        for (const row of rows) named.add(row.brain_id);
      }
      sourceBrainIds = [...named].sort().map((brain_id) => ({ brain_id }));
    } finally {
      await peekAdapter.close();
    }

    if (sourceBrainIds.length > 1) {
      const ids = sourceBrainIds.map((r) => r.brain_id).join(', ');
      throw new Error(
        `Brain.importFromSqlite: source contains multiple brain_ids (${ids}). ` +
          `Imports must be from a single-brain export (use Brain.exportToSqlite).`,
      );
    }

    // Open the source as a Brain with the peeked brainId (if any) to avoid
    // _seedMeta polluting brain_meta with a path-derived id.
    const sourceBrainId = sourceBrainIds[0]?.brain_id;
    const source = sourceBrainId
      ? await Brain.openSqlite(sourcePath, { brainId: sourceBrainId, tablePrefix: '' })
      : await Brain.openSqlite(sourcePath, { tablePrefix: '' });

    let importResult: { tablesImported: Record<string, number>; replacedRelPairs: 'all' | string[] } = {
      tablesImported: {},
      replacedRelPairs: [],
    };

    try {
      // One transaction holds the import: the handshake of this Brain's scope-id form (scopeIdForm.ts), read in it (on
      // Postgres under the brain's form lock) so a re-file or another import that commits first is followed, and every
      // write. The source's record is read before the copy and again after it; when a re-file of the source committed
      // in between, the transaction rolls back and the copy is made again, so the rows are in the form the record
      // names.
      // The form only moves from plain to encoded, so only an import into a Brain that does not hold the encoded form
      // yet can write the record: on SQLite that one runs in the turn a deletion reads and deletes scope ids in.
      const mayRecordForm = !(await readScopeIdFormRecord(this, this.#brainId, this.tables));
      const copied = () =>
        withAdapterTransactionLock(this._adapter, () => this._adapter.transaction((trx) => this._importSource(trx, source, strategy)));
      for (let pass = 1; ; pass += 1) {
        try {
          importResult = mayRecordForm ? await inScopeIdFormTurn(this._adapter, copied) : await copied();
          break;
        } catch (error) {
          if (!(error instanceof ScopeIdFormChangedWhileCopied) || pass >= SCOPE_ID_FORM_PASSES) throw error;
        }
      }
      const lineage = relationshipLineageOf(this.#coordinationToken);
      if (importResult.replacedRelPairs === 'all') {
        lineage.replaceGen += 1;
        lineage.pairGen.clear();
      } else {
        for (const key of importResult.replacedRelPairs) {
          lineage.pairGen.set(key, (lineage.pairGen.get(key) ?? 0) + 1);
        }
      }
    } finally {
      await source.close();
      // The bulk copy writes memory_traces without syncing the full-text
      // index. On SQLite its upsert rewrites a trace the brain holds in place,
      // under a rowid whose postings hold the old words, and a 'replace'
      // import hard-deletes rows first, so the imported traces can get reused
      // rowids that still carry old postings. On Postgres the upsert's SET
      // list leaves `_tsv` as it was: a re-imported trace keeps its old
      // words, and a new one stays null until an open fills it. Rebuild so
      // the index matches whatever the import left, a partial import that
      // failed midway included. Best-effort: it never throws, so an import
      // error still propagates unchanged.
      await this._rebuildFullTextIndex();
    }

    return { tablesImported: importResult.tablesImported };
  }

  /**
   * `importFromSqlite`'s copy, in the transaction it writes in. The handshake comes first: a replace empties this
   * brain, so only its form counts there, and a Brain that holds the encoded form keeps it (the source's plain ids are
   * encoded as they are written, each trace's knowledge-graph copy with them), whatever rows it held before. A source
   * with the record goes into a Brain without it, which gets the record, unless the Brain holds a plain id the record
   * would read as another; one whose `user` and `persona` scope ids read the same in both forms is taken as a plain
   * one. Every row of each portable table of the file is then copied under this brain's id, the record but: the
   * handshake writes it where this brain holds the encoded form once the copy is in.
   *
   * @returns The rows copied per table and which relationship pairs had their history replaced.
   * @throws When the handshake refuses the source, naming the record; or {@link ScopeIdFormChangedWhileCopied} when
   *   the source's record changed while the copy read it.
   */
  private async _importSource(
    trx: StorageAdapter,
    source: Brain,
    strategy: 'merge' | 'replace',
  ): Promise<{ tablesImported: Record<string, number>; replacedRelPairs: 'all' | string[] }> {
    const sourceRecord = await brainHoldsScopeIdFormRecord(source);
    // Read all three places that can hold a user or persona id before deciding how to copy the file.
    const traceRows = await source.all<Record<string, unknown>>('SELECT * FROM memory_traces');
    const nodeRows = await source.all<Record<string, unknown>>('SELECT * FROM knowledge_nodes');
    const sourceEncoded = sourceRecord && (
      holdsScopeIdsTheFormChanges(traceRows, nodeRows) ||
      holdsScopeIdsTheFormChanges(await reminderOwners(source, source.brainId, source.tables.prospective_items))
    );
    const decision = await importScopeIdFormDecision(
      trx,
      this,
      { encoded: sourceEncoded },
      { replacing: strategy === 'replace' },
    );
    if (decision.action === 'refuse') {
      throw new Error(`Brain.importFromSqlite: ${SCOPE_ID_FORM_KEY}: ${decision.reason}`);
    }

    if (strategy === 'replace') {
      // Wipe existing rows for the receiving brainId in every portable table, the conversation scopes' two and the
      // owners of older memory among them: a page row left behind would list chunks the wipe deleted.
      // Order matters: child tables before parent tables to satisfy FKs.
      for (const table of [...BRAIN_COPY_TABLES].reverse()) {
        await trx.run(`DELETE FROM ${this.tables[table]} WHERE brain_id = ?`, [this.#brainId]);
      }
    }

    // The source's wiki pages. A merge keeps a page this brain already holds: the source's page of the same scope and
    // id is not copied, and neither are its chunks, which no row here would list.
    const sourcePages = await source.all<Record<string, unknown>>('SELECT * FROM memory_pages');
    const heldPages =
      strategy === 'replace' || sourcePages.length === 0
        ? new Set<string>()
        : new Set(
            (
              await trx.all<Record<string, unknown>>(
                `SELECT scope, scope_id, page_id FROM ${this.tables.memory_pages} WHERE brain_id = ?`,
                [this.#brainId],
              )
            ).map(pageKeyOf),
          );
    const pagesToCopy = sourcePages.filter((row) => !heldPages.has(pageKeyOf(row)));
    const chunksLeftOut = new Set<string>();
    for (const row of sourcePages) {
      if (heldPages.has(pageKeyOf(row))) for (const id of chunkIdsOfPageRow(row)) chunksLeftOut.add(id);
    }

    // A merge: the conversation scopes this brain registers and the conversation traces it holds before the copy. A
    // trace the copy adds under one of those scopes, older than the scope's compile, is read by its next compile.
    const heldScopeIds =
      strategy === 'replace'
        ? new Set<string>()
        : new Set(
            (
              await trx.all<{ scope_id: string }>(`SELECT scope_id FROM ${this.tables.memory_scopes} WHERE brain_id = ? AND scope = ?`, [
                this.#brainId,
                'conversation',
              ])
            ).map((row) => String(row.scope_id)),
          );
    const heldTraceIds =
      heldScopeIds.size === 0
        ? new Set<string>()
        : new Set(
            (
              await trx.all<{ id: string }>(`SELECT id FROM ${this.tables.memory_traces} WHERE brain_id = ? AND scope = ?`, [
                this.#brainId,
                'conversation',
              ])
            ).map((row) => String(row.id)),
          );
    let tracesAdded: Array<Record<string, unknown>> = [];

    const tablesImported: Record<string, number> = {};
    for (const table of PORTABLE_TABLES) {
      // Read every row in the source file regardless of its stored brainId
      // so we capture the full snapshot for re-insertion under our brainId.
      const numbered = NUMBERED_TABLES.has(table);
      const rows =
        table === 'memory_traces'
          ? traceRows
          : table === 'knowledge_nodes'
            ? nodeRows
            : await source.all<Record<string, unknown>>(`SELECT * FROM ${table}${numbered ? ' ORDER BY id' : ''}`);
      tablesImported[table] = rows.length;
      if (rows.length === 0) continue;

      // Upsert the seeded brain_meta rows but leave the scope-id form record to the handshake below.
      let kept =
        table === 'brain_meta'
          ? rows.filter((row) => row.key !== SCOPE_ID_FORM_KEY)
          : table === 'memory_traces' && chunksLeftOut.size > 0
            ? rows.filter((row) => !chunksLeftOut.has(String(row.id)))
            : rows;
      if (numbered) {
        if (table === 'retrieval_feedback') {
          // A page kept on merge may still use the very same chunks as the source.
          const ids = [...new Set(kept.map((row) => String(row.trace_id)))];
          const present = new Set<string>();
          for (let start = 0; start < ids.length; start += 400) {
            const batch = ids.slice(start, start + 400);
            const traces = await trx.all<{ id: string }>(
              `SELECT id FROM ${this.tables.memory_traces} WHERE brain_id = ? AND id IN (${batch.map(() => '?').join(', ')})`,
              [this.#brainId, ...batch],
            );
            for (const trace of traces) present.add(trace.id);
          }
          kept = kept.filter((row) => present.has(String(row.trace_id)));
        }
        if (strategy === 'merge' && kept.length > 0) {
          const held = await trx.all<Record<string, unknown>>(
            `SELECT * FROM ${this.tables[table]} WHERE brain_id = ?`,
            [this.#brainId],
          );
          // Each event already here accounts for one matching occurrence in the file.
          const counts = new Map<string, number>();
          for (const row of held) {
            const key = historyKeyOf(row);
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
          kept = kept.filter((row) => {
            const key = historyKeyOf(row);
            const count = counts.get(key) ?? 0;
            if (!count) return true;
            counts.set(key, count - 1);
            return false;
          });
        }
        tablesImported[table] = kept.length;
      }
      const copied = decision.action === 'encode' ? encodedSourceRows(table, kept) : kept;
      if (table === 'prospective_items') {
        let written = 0;
        for (const row of copied) {
          if (await writeReminderRow(trx, this.tables.prospective_items, this.tables.memory_traces,
            this.features.dialect.name === 'postgres', { ...row, brain_id: this.#brainId })) written++;
        }
        tablesImported[table] = written;
        continue;
      }
      await this._bulkCopy(this, table, copied, this.#brainId, { upsert: true, db: trx });
      if (table === 'memory_traces' && heldScopeIds.size > 0) {
        tracesAdded = copied.filter((row) => !heldTraceIds.has(String(row.id)));
      }
    }
    // The registry of conversation scopes: a scope this brain already registers keeps its own row and watermark; a
    // replace emptied the table, so every source row is copied. Then the pages.
    const sourceScopes = await source.all<Record<string, unknown>>('SELECT * FROM memory_scopes');
    const heldScopes =
      strategy === 'replace' || sourceScopes.length === 0
        ? new Set<string>()
        : new Set(
            (
              await trx.all<Record<string, unknown>>(`SELECT scope, scope_id FROM ${this.tables.memory_scopes} WHERE brain_id = ?`, [
                this.#brainId,
              ])
            ).map(scopeKeyOf),
          );
    const scopesToCopy = sourceScopes.filter((row) => !heldScopes.has(scopeKeyOf(row)));
    tablesImported['memory_scopes'] = scopesToCopy.length;
    await this._bulkCopy(this, 'memory_scopes', scopesToCopy, this.#brainId, { upsert: true, db: trx });
    tablesImported['memory_pages'] = pagesToCopy.length;
    await this._bulkCopy(this, 'memory_pages', pagesToCopy, this.#brainId, { upsert: true, db: trx });
    // The owner of each agent's older memory: a merge keeps the owner this brain records, which is never moved; a
    // replace emptied the table, so every source row is copied.
    const sourceOwners = await source.all<Record<string, unknown>>(`SELECT * FROM ${LEGACY_OWNER_TABLE}`);
    const heldOwners =
      strategy === 'replace' || sourceOwners.length === 0
        ? new Set<string>()
        : new Set(
            (
              await trx.all<{ agent_id: string }>(`SELECT agent_id FROM ${this.tables[LEGACY_OWNER_TABLE]} WHERE brain_id = ?`, [
                this.#brainId,
              ])
            ).map((row) => String(row.agent_id)),
          );
    const ownersToCopy = sourceOwners.filter((row) => !heldOwners.has(String(row.agent_id)));
    tablesImported[LEGACY_OWNER_TABLE] = ownersToCopy.length;
    await this._bulkCopy(this, LEGACY_OWNER_TABLE, ownersToCopy, this.#brainId, { upsert: true, db: trx });
    // Relationship snapshots and zero-PII provenance events: each (agent_id, counterparty_kind, counterparty_id)
    // pair's snapshot and event stream merge as one coherent unit. When the source snapshot wins over an existing
    // destination snapshot, destination events for that pair are replaced by the source's events inside the
    // transaction so supersession history and consolidation drift never drift from the committed snapshot.
    // When the destination snapshot wins, the source's losing events for that pair are skipped.
    const relPairKey = (row: Record<string, unknown>): string =>
      JSON.stringify([
        String(row.agent_id),
        String(row.counterparty_kind),
        String(row.counterparty_id),
      ]);
    // Read snapshots and provenance events from one committed source state inside a single source read transaction.
    const { sourceRelationships, sourceRelEvents } = await source.transaction(async (srcTrx) => ({
      sourceRelationships: await srcTrx.all<Record<string, unknown>>(
        'SELECT * FROM agentos_relationships',
      ),
      sourceRelEvents: await srcTrx.all<Record<string, unknown>>(
        'SELECT * FROM agentos_relationship_events',
      ),
    }));
    const winningSourcePairs = new Set<string>();
    const modifiedRelPairs = new Set<string>();
    if (strategy === 'replace') {
      const retaggedRelationships = sourceRelationships.map(withFreshRelationshipLineage);
      tablesImported['agentos_relationships'] = retaggedRelationships.length;
      await this._bulkCopy(this, 'agentos_relationships', retaggedRelationships, this.#brainId, {
        upsert: true,
        db: trx,
      });
      tablesImported['agentos_relationship_events'] = sourceRelEvents.length;
      await this._bulkCopy(this, 'agentos_relationship_events', sourceRelEvents, this.#brainId, {
        upsert: true,
        db: trx,
      });
    } else {
      // Merge each pair atomically: on PostgreSQL (READ COMMITTED), row-lock existing destination
      // rows (or claim absent pairs via insertOrIgnore + re-read on race) in deterministic sorted
      // key order before comparing timestamps and replacing snapshot + events together.
      const lockSuffix = this._features.dialect.name === 'postgres' ? ' FOR UPDATE' : '';
      const sortedSourceRelationships = [...sourceRelationships].sort((a, b) =>
        relPairKey(a).localeCompare(relPairKey(b)),
      );
      const losingSourcePairs = new Set<string>();
      const relColumns =
        sortedSourceRelationships.length > 0
          ? Object.keys(withFreshRelationshipLineage(sortedSourceRelationships[0]!)).filter(
              (c) => c !== '_tsv',
            )
          : [];
      const insertRelIgnoreSql =
        relColumns.length > 0
          ? this._features.dialect.insertOrIgnore(
              this.tables.agentos_relationships,
              relColumns,
              relColumns.map(() => '?'),
            )
          : '';
      const updateRelCols = relColumns.filter(
        (c) =>
          c !== 'brain_id' &&
          c !== 'agent_id' &&
          c !== 'counterparty_kind' &&
          c !== 'counterparty_id',
      );
      const updateRelSql =
        updateRelCols.length > 0
          ? `UPDATE ${this.tables.agentos_relationships}
                SET ${updateRelCols.map((c) => `${c} = ?`).join(', ')}
              WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?`
          : '';
      let relSnapshotsCopied = 0;

      for (const row of sortedSourceRelationships) {
        const key = relPairKey(row);
        const agentId = String(row.agent_id);
        const counterpartyKind = String(row.counterparty_kind);
        const counterpartyId = String(row.counterparty_id);
        const retagged = withFreshRelationshipLineage(row);

        let resolved = false;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const existing = await trx.get<{ updated_at: number | string; version: number | string }>(
            `SELECT updated_at, version FROM ${this.tables.agentos_relationships}
              WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?${lockSuffix}`,
            [this.#brainId, agentId, counterpartyKind, counterpartyId],
          );
          if (!existing) {
            const values = relColumns.map((c) => (c === 'brain_id' ? this.#brainId : retagged[c]));
            const inserted = await trx.run(insertRelIgnoreSql, values as never[]);
            if (inserted.changes > 0) {
              await trx.run(
                `DELETE FROM ${this.tables.agentos_relationship_events}
                  WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?`,
                [this.#brainId, agentId, counterpartyKind, counterpartyId],
              );
              winningSourcePairs.add(key);
              modifiedRelPairs.add(key);
              relSnapshotsCopied += 1;
              resolved = true;
              break;
            }
            // Another handle inserted this pair concurrently; re-read with row lock and re-evaluate winner.
            continue;
          }
          const existingUpdatedAt = Number(existing.updated_at);
          const existingVersion = Number(existing.version);
          const wins =
            Number(row.updated_at) > existingUpdatedAt ||
            (Number(row.updated_at) === existingUpdatedAt && Number(row.version) > existingVersion);
          if (!wins) {
            losingSourcePairs.add(key);
            resolved = true;
            break;
          }
          await trx.run(
            `DELETE FROM ${this.tables.agentos_relationship_events}
              WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?`,
            [this.#brainId, agentId, counterpartyKind, counterpartyId],
          );
          const updateValues = [
            ...updateRelCols.map((c) => retagged[c]),
            this.#brainId,
            agentId,
            counterpartyKind,
            counterpartyId,
          ];
          await trx.run(updateRelSql, updateValues as never[]);
          winningSourcePairs.add(key);
          modifiedRelPairs.add(key);
          relSnapshotsCopied += 1;
          resolved = true;
          break;
        }
        if (!resolved) {
          throw new Error(
            `Brain.importFromSqlite: relationship pair (${agentId}, ${counterpartyKind}) could not be claimed after 4 concurrent merge attempts`,
          );
        }
      }

      tablesImported['agentos_relationships'] = relSnapshotsCopied;

      const heldOrphanPairs = new Set<string>();
      const orphanEventPairs = new Set<string>();
      for (const ev of sourceRelEvents) {
        const key = relPairKey(ev);
        if (!winningSourcePairs.has(key) && !losingSourcePairs.has(key)) {
          orphanEventPairs.add(key);
        }
      }
      for (const key of orphanEventPairs) {
        const [agentId, counterpartyKind, counterpartyId] = JSON.parse(key) as [
          string,
          string,
          string,
        ];
        const exists = await trx.get<{ found: number }>(
          `SELECT 1 AS found FROM ${this.tables.agentos_relationships}
            WHERE brain_id = ? AND agent_id = ? AND counterparty_kind = ? AND counterparty_id = ?${lockSuffix}`,
          [this.#brainId, agentId, counterpartyKind, counterpartyId],
        );
        if (exists) {
          heldOrphanPairs.add(key);
        }
      }
      const eventsToCopy = sourceRelEvents.filter((row) => {
        const key = relPairKey(row);
        if (winningSourcePairs.has(key)) return true;
        if (losingSourcePairs.has(key)) return false;
        return !heldOrphanPairs.has(key);
      });
      let relEventsCopied = 0;
      if (eventsToCopy.length > 0) {
        const columns = Object.keys(eventsToCopy[0]!).filter((c) => c !== '_tsv');
        const insertSql = `INSERT INTO ${this.tables.agentos_relationship_events} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
        const insertIgnoreSql = this._features.dialect.insertOrIgnore(
          this.tables.agentos_relationship_events,
          columns,
          columns.map(() => '?'),
        );
        for (const row of eventsToCopy) {
          const key = relPairKey(row);
          const values = columns.map((c) => (c === 'brain_id' ? this.#brainId : row[c]));
          // For winning snapshot pairs, every event (including supersessions) must commit atomically
          // with the snapshot; abort the transaction rather than leaving a snapshot missing its correction.
          const res = await trx.run(
            winningSourcePairs.has(key) ? insertSql : insertIgnoreSql,
            values as never[],
          );
          if (res.changes > 0) {
            relEventsCopied += 1;
            modifiedRelPairs.add(key);
          }
        }
      }
      tablesImported['agentos_relationship_events'] = relEventsCopied;
    }
    await reopenCompiledScopes(trx, this.#brainId, heldScopeIds, tracesAdded, this.tables);
    // This brain holds the encoded form once the copy is in when the handshake encoded the source, gave this brain the
    // source's record, or took an encoded source into an encoded brain; a replace deleted the record with this brain's
    // other brain_meta rows.
    if (decision.action === 'encode' || decision.action === 'record' || (decision.action === 'take' && sourceEncoded)) {
      await writeScopeIdFormRecord(trx, this);
    }
    // A trace's copy is found by its trace's key: one the file holds under another node id gets the key here.
    if ((tablesImported['knowledge_nodes'] ?? 0) > 0) await keyTraceCopies(trx, this.#brainId, undefined, this.tables);
    if ((await brainHoldsScopeIdFormRecord(source)) !== sourceRecord) {
      throw new ScopeIdFormChangedWhileCopied(
        `Brain.importFromSqlite: the source's scope-id form record changed while it was copied, on each of ` +
          `${SCOPE_ID_FORM_PASSES} passes`,
      );
    }
    return {
      tablesImported,
      replacedRelPairs: strategy === 'replace' ? 'all' : [...modifiedRelPairs],
    };
  }

  /**
   * Internal helper: bulk-insert `rows` into `target.<table>`, rewriting
   * `brain_id` on each row to `targetBrainId`. When `opts.upsert` is true,
   * uses `dialect.insertOrReplace` for keys that travel with the row.
   * Only a fresh export file keeps the source's history ids.
   * The rows go through `opts.db`, a transaction the caller holds on
   * `target`'s adapter, when it is given; otherwise through a transaction of
   * their own, one per table.
   */
  private async _bulkCopy(
    target: Brain,
    table: keyof BrainTableNames,
    rows: Record<string, unknown>[],
    targetBrainId: string,
    opts: { upsert?: boolean; db?: StorageAdapter; keepHistoryIds?: boolean } = {},
  ): Promise<void> {
    if (rows.length === 0) return;

    // Postgres FTS (PostgresFts) adds a `_tsv` tsvector shadow column to the content
    // table via `ALTER TABLE ... ADD COLUMN _tsv`. SQLite has no such column (it uses a
    // separate FTS5 virtual table), and the value is regenerated from source columns by
    // the receiving Brain's own FTS index — so it must never cross backends. Copying it
    // verbatim fails with "table memory_traces has no column named _tsv" on a
    // Postgres -> SQLite export. Strip it from the portable column set in both directions.
    const numbered = NUMBERED_TABLES.has(table);
    const columns = Object.keys(rows[0]!).filter((c) => c !== '_tsv' && !(numbered && !opts.keepHistoryIds && c === 'id'));
    const placeholders = columns.map(() => '?').join(', ');
    const colList = columns.join(', ');

    const targetTable = target.tables[table];
    const stmt = opts.upsert && !numbered
      ? target._features.dialect.insertOrReplace(
          targetTable,
          columns,
          columns.map(() => '?'),
          PORTABLE_TABLE_PRIMARY_KEYS[table] ?? 'brain_id, id',
        )
      : `INSERT INTO ${targetTable} (${colList}) VALUES (${placeholders})`;

    // Single transaction per table for bulk-insert performance + atomicity,
    // unless the caller holds one. Either is a transaction from
    // adapter.transaction() (not raw exec BEGIN/COMMIT), so all writes pin to
    // one pooled connection on Postgres. Raw BEGIN against a pool connection
    // would land each query on a different connection, breaking the
    // transactional guarantee silently.
    const write = async (db: StorageAdapter): Promise<void> => {
      for (const row of rows) {
        const values = columns.map((c) =>
          c === 'brain_id' ? targetBrainId : row[c],
        );
        await db.run(stmt, values as never[]);
      }
    };
    if (opts.db) {
      await write(opts.db);
    } else {
      await withAdapterTransactionLock(target._adapter, () => target._adapter.transaction(write));
    }
  }

  /**
   * Close the database connection.
   *
   * Must be called when the agent shuts down to flush the WAL and release
   * the file lock. Failing to close may leave the database in WAL mode with
   * an unconsumed WAL file.
   */
  async close(): Promise<void> {
    try {
      await this._adapter.close();
    } catch (err) {
      // Adapter close failures (pool drain timeouts, lock-release races on
      // shutdown) shouldn't propagate to callers who are themselves shutting
      // down and can't usefully react.
      console.warn('[Brain.close] adapter close failed:', err);
    }
  }
}

// PORTABLE_TABLES + PORTABLE_TABLE_PRIMARY_KEYS moved to ./portable-tables.ts
// (single source of truth shared with v1-to-v2 migration + postgres test cleanup).
