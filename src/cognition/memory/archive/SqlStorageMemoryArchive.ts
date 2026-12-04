/**
 * @fileoverview Default IMemoryArchive implementation backed by StorageAdapter.
 *
 * Uses the same `@framers/sql-storage-adapter` contract as `Brain`,
 * `GraphRAGEngine`, and every other agentos persistence layer. Supports all
 * sql-storage-adapter backends: better-sqlite3, sql.js, IndexedDB, Capacitor
 * SQLite, and PostgreSQL.
 *
 * Two usage modes:
 * 1. **Shared adapter** — pass the brain's `StorageAdapter`. Archive tables
 *    live in the same database. Soul exports bundle one file.
 * 2. **Standalone adapter** — pass a separate adapter. Archive tables live
 *    in their own database or schema.
 *
 * @module agentos/memory/archive/SqlStorageMemoryArchive
 * @see {@link IMemoryArchive} for the contract definition.
 * @see {@link ../../retrieval/store/Brain} for the shared-adapter pattern.
 */

import type { StorageAdapter, StorageFeatures } from '@framers/sql-storage-adapter';
import { initializeStorageTables } from '../../../core/storage/tableInitialization.js';
import { createLogger } from '../../../core/logging/loggerFactory.js';
import { retryLostCreate } from '../retrieval/store/migrations/lost-create.js';
import { sha256 } from '../core/util/crossPlatformCrypto.js';
import type {
  IMemoryArchive,
  ArchivedTrace,
  RehydratedTrace,
  ArchiveWriteResult,
  ArchiveListEntry,
} from './IMemoryArchive.js';

// ---------------------------------------------------------------------------
// DDL — exported for Brain to include in _initSchema()
// ---------------------------------------------------------------------------

/** Selects the physical names of the archive's tables. */
export interface SqlStorageMemoryArchiveOptions {
  /** Prefix shared by the trace archive and its access log. */
  tablePrefix?: string;
}

function archiveTables(prefix: string) {
  if (typeof prefix !== 'string' || (prefix !== '' && !/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(prefix))) {
    throw new Error('SqlStorageMemoryArchive tablePrefix must be an identifier prefix of at most 32 characters.');
  }
  return { traces: `${prefix.toLowerCase()}archived_traces`, access: `${prefix.toLowerCase()}archive_access_log` };
}

/** DDL for both archive tables and their indexes, under the given prefix. */
export function archiveSchemaSql(prefix = '') {
  const tables = archiveTables(prefix);
  return [
    `
CREATE TABLE IF NOT EXISTS ${tables.traces} (
  brain_id         TEXT    NOT NULL,
  trace_id         TEXT    NOT NULL,
  agent_id         TEXT    NOT NULL,
  verbatim_content TEXT    NOT NULL,
  content_hash     TEXT    NOT NULL,
  trace_type       TEXT    NOT NULL,
  emotional_context TEXT   NOT NULL DEFAULT '{}',
  entities         TEXT    NOT NULL DEFAULT '[]',
  tags             TEXT    NOT NULL DEFAULT '[]',
  created_at       BIGINT NOT NULL,
  archived_at      BIGINT NOT NULL,
  archive_reason   TEXT    NOT NULL,
  byte_size        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (brain_id, trace_id)
);
`,
    `
CREATE INDEX IF NOT EXISTS idx_${tables.traces}_brain_time
  ON ${tables.traces} (brain_id, archived_at);
`,
    `
CREATE INDEX IF NOT EXISTS idx_${tables.traces}_brain_reason
  ON ${tables.traces} (brain_id, archive_reason);
`,
    `
CREATE TABLE IF NOT EXISTS ${tables.access} (
  brain_id        TEXT    NOT NULL,
  trace_id        TEXT    NOT NULL,
  accessed_at     BIGINT NOT NULL,
  request_context TEXT,
  PRIMARY KEY (brain_id, trace_id, accessed_at)
);
`,
    `
CREATE INDEX IF NOT EXISTS idx_${prefix}archive_access_recency
  ON ${tables.access} (brain_id, trace_id, accessed_at DESC);
`,
  ] as const;
}

/** The schema statements for the unprefixed portable format. */
export const [
  DDL_ARCHIVED_TRACES,
  DDL_ARCHIVED_TRACES_IDX_AGENT_TIME,
  DDL_ARCHIVED_TRACES_IDX_REASON,
  DDL_ARCHIVE_ACCESS_LOG,
  DDL_ARCHIVE_ACCESS_LOG_IDX,
] = archiveSchemaSql();

/** Widens integer timestamp columns in archive tables made by older PostgreSQL versions of this store. */
export async function widenArchiveTimestamps(adapter: StorageAdapter, prefix = ''): Promise<void> {
  if (!adapter.kind.includes('postgres')) return;
  const tables = archiveTables(prefix);
  const narrow = await adapter.all<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND data_type = 'integer'
       AND ((table_name = ? AND column_name IN ('created_at', 'archived_at'))
         OR (table_name = ? AND column_name = 'accessed_at'))`,
    [tables.traces.toLowerCase(), tables.access.toLowerCase()],
  );
  for (const { table_name, column_name } of narrow) {
    await adapter.exec(`ALTER TABLE ${table_name} ALTER COLUMN ${column_name} TYPE BIGINT`);
  }
}

// ---------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------

/** @internal */
interface ArchivedTraceRow {
  trace_id: string;
  agent_id: string;
  verbatim_content: string;
  content_hash: string;
  trace_type: string;
  emotional_context: string;
  entities: string;
  tags: string;
  created_at: number;
  archived_at: number | string | bigint;
  archive_reason: string;
  byte_size: number | string | bigint;
}

/** @internal */
interface AccessLogRow {
  accessed_at: number | string | bigint;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * Default `IMemoryArchive` implementation using `@framers/sql-storage-adapter`.
 *
 * @example Shared adapter with Brain
 * ```ts
 * const brain = await Brain.openSqlite('/path/to/brain.sqlite');
 * const archive = new SqlStorageMemoryArchive(brain.adapter, brain.features, brain.brainId);
 * await archive.initialize();
 * ```
 *
 * @example Standalone Postgres adapter
 * ```ts
 * const pgAdapter = await resolveStorageAdapter({
 *   postgres: { connectionString: process.env.DATABASE_URL },
 * });
 * const features = createStorageFeatures(pgAdapter);
 * const archive = new SqlStorageMemoryArchive(pgAdapter, features, 'companion-alice');
 * await archive.initialize();
 * ```
 */
export class SqlStorageMemoryArchive implements IMemoryArchive {
  private tables: ReturnType<typeof archiveTables>;
  /**
   * Create an archive backed by the given storage adapter.
   *
   * @param adapter - An initialized `StorageAdapter` instance. Can be shared
   *   with `Brain` (same DB) or standalone (own DB).
   * @param features - Platform-aware feature bundle for dialect-portable SQL.
   * @param brainId - Brain identifier scoping every archive query.
   *   When constructed via Brain, pass `brain.brainId`. For standalone
   *   archives, supply a stable identifier per archived dataset.
   * @param options - Optional table prefix for a shared database.
   */
  constructor(
    private readonly adapter: StorageAdapter,
    private readonly features: StorageFeatures,
    private readonly brainId: string,
    private readonly options: SqlStorageMemoryArchiveOptions = {},
  ) {
    this.tables = archiveTables(options.tablePrefix ?? '');
  }

  /**
   * Create the `archived_traces` and `archive_access_log` tables.
   * Uses `CREATE TABLE/INDEX IF NOT EXISTS` — safe to call repeatedly.
   */
  async initialize(): Promise<void> {
    await initializeStorageTables(this.adapter, async () => {
      let prefix = this.options.tablePrefix;
      if (prefix == null) {
        const prefixed = archiveTables('agentos_brain_');
        const [hasPrefixed, hasLegacy] = await Promise.all([
          this.hasTableFamily(prefixed),
          this.hasTableFamily(archiveTables('')),
        ]);
        if (hasPrefixed && hasLegacy) throw new Error('Both prefixed and unprefixed archive tables exist. Set tablePrefix explicitly.');
        prefix = hasPrefixed ? 'agentos_brain_' : '';
        if (hasLegacy) {
          createLogger('SqlStorageMemoryArchive').info('Using existing unprefixed archive tables.');
        }
      }
      this.tables = archiveTables(prefix);
      for (const statement of archiveSchemaSql(prefix)) {
        await retryLostCreate(() => this.adapter.exec(statement));
      }
      await widenArchiveTimestamps(this.adapter, prefix);
    });
  }

  private async hasTableFamily(tables: ReturnType<typeof archiveTables>): Promise<boolean> {
    return (await this.hasArchiveTable(tables.traces)) || (await this.hasArchiveTable(tables.access));
  }

  private async hasArchiveTable(table: string): Promise<boolean> {
    if (this.adapter.kind.includes('postgres')) {
      return Boolean(await this.adapter.get(
        "SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ? AND table_type = 'BASE TABLE'",
        [table],
      ));
    }
    return Boolean(await this.adapter.get(
      "SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE",
      [table],
    ));
  }

  /**
   * Persist the verbatim trace content and identifying metadata.
   *
   * Idempotent: a second `store()` call with the same `traceId` is a no-op
   * and returns `{ success: true, bytesWritten: 0 }`.
   *
   * @param trace - The archived trace record to persist.
   * @returns Write result with success flag and bytes written.
   */
  async store(trace: ArchivedTrace): Promise<ArchiveWriteResult> {
    // Idempotent: skip if already stored
    const existing = await this.adapter.get<{ trace_id: string }>(
      `SELECT trace_id FROM ${this.tables.traces} WHERE brain_id = ? AND trace_id = ?`,
      [this.brainId, trace.traceId],
    );
    if (existing) {
      return { success: true, traceId: trace.traceId, bytesWritten: 0 };
    }

    const byteSize = new TextEncoder().encode(trace.verbatimContent).byteLength;

    await this.adapter.run(
      `INSERT INTO ${this.tables.traces}
        (brain_id, trace_id, agent_id, verbatim_content, content_hash, trace_type,
         emotional_context, entities, tags, created_at, archived_at,
         archive_reason, byte_size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        this.brainId,
        trace.traceId,
        trace.agentId,
        trace.verbatimContent,
        trace.contentHash,
        trace.traceType,
        JSON.stringify(trace.emotionalContext),
        JSON.stringify(trace.entities),
        JSON.stringify(trace.tags),
        trace.createdAt,
        trace.archivedAt,
        trace.archiveReason,
        byteSize,
      ],
    );

    return { success: true, traceId: trace.traceId, bytesWritten: byteSize };
  }

  /**
   * Return the verbatim content for a trace id, or `null` if not archived.
   *
   * Verifies content integrity via SHA-256 hash comparison. Returns `null`
   * (rather than throwing) on hash mismatch. Writes a row to the access log
   * on successful rehydration.
   *
   * @param traceId - The trace id to rehydrate.
   * @param requestContext - Optional caller hint for audit.
   * @returns The rehydrated trace data, or `null`.
   */
  async rehydrate(traceId: string, requestContext?: string): Promise<RehydratedTrace | null> {
    const row = await this.adapter.get<ArchivedTraceRow>(
      `SELECT verbatim_content, content_hash, archived_at, archive_reason FROM ${this.tables.traces} WHERE brain_id = ? AND trace_id = ?`,
      [this.brainId, traceId],
    );
    if (!row) return null;

    // Integrity check: verify hash matches stored content
    const computedHash = await sha256(row.verbatim_content);
    if (computedHash !== row.content_hash) {
      return null;
    }

    // Write access log entry for retention awareness
    await this.adapter.run(
      `INSERT INTO ${this.tables.access} (brain_id, trace_id, accessed_at, request_context) VALUES (?, ?, ?, ?)`,
      [this.brainId, traceId, Date.now(), requestContext ?? null],
    );

    return {
      traceId,
      verbatimContent: row.verbatim_content,
      contentHash: row.content_hash,
      archivedAt: Number(row.archived_at),
      archiveReason: row.archive_reason as ArchivedTrace['archiveReason'],
    };
  }

  /**
   * Remove archived content and its access log entries for a trace id.
   * No-op if the trace id is not found.
   *
   * @param traceId - The trace id to remove from the archive.
   */
  async drop(traceId: string): Promise<void> {
    await this.adapter.run(
      `DELETE FROM ${this.tables.traces} WHERE brain_id = ? AND trace_id = ?`,
      [this.brainId, traceId],
    );
    await this.adapter.run(
      `DELETE FROM ${this.tables.access} WHERE brain_id = ? AND trace_id = ?`,
      [this.brainId, traceId],
    );
  }

  /**
   * Return archived trace metadata matching optional filters.
   *
   * @param options - Optional filters for agent, age, and result limit.
   * @returns Array of archive list entries (metadata only, no content).
   */
  async list(options?: {
    agentId?: string;
    olderThanMs?: number;
    limit?: number;
  }): Promise<ArchiveListEntry[]> {
    const conditions: string[] = ['brain_id = ?'];
    const params: (string | number)[] = [this.brainId];

    if (options?.agentId) {
      conditions.push('agent_id = ?');
      params.push(options.agentId);
    }
    if (options?.olderThanMs) {
      const cutoff = Date.now() - options.olderThanMs;
      conditions.push('archived_at < ?');
      params.push(cutoff);
    }

    const where = `WHERE ${conditions.join(' AND ')}`;
    const limit = options?.limit ? `LIMIT ${options.limit}` : '';

    const rows = await this.adapter.all<{
      trace_id: string;
      agent_id: string;
      archived_at: number | string | bigint;
      archive_reason: string;
      byte_size: number | string | bigint;
    }>(
      `SELECT trace_id, agent_id, archived_at, archive_reason, byte_size
       FROM ${this.tables.traces} ${where}
       ORDER BY archived_at ASC ${limit}`,
      params,
    );

    return rows.map((r) => ({
      traceId: r.trace_id,
      agentId: r.agent_id,
      archivedAt: Number(r.archived_at),
      archiveReason: r.archive_reason as ArchivedTrace['archiveReason'],
      byteSize: Number(r.byte_size),
    }));
  }

  /**
   * Return the most recent access timestamp for a trace id.
   *
   * @param traceId - The trace id to check.
   * @returns Unix ms of the most recent rehydration, or `null` if never rehydrated.
   */
  async lastAccessedAt(traceId: string): Promise<number | null> {
    const row = await this.adapter.get<AccessLogRow>(
      `SELECT accessed_at FROM ${this.tables.access} WHERE brain_id = ? AND trace_id = ? ORDER BY accessed_at DESC LIMIT 1`,
      [this.brainId, traceId],
    );
    return row ? Number(row.accessed_at) : null;
  }
}
