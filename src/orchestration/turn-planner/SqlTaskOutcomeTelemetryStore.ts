/**
 * The storage adapter is loaded when the store first opens so importing the
 * telemetry module does not load a database backend.
 */
import type {
  StorageAdapter,
  StorageResolutionOptions,
} from '@framers/sql-storage-adapter';
import type { ITaskOutcomeTelemetryStore } from '../../api/runtime/AgentOSOrchestrator.js';
import { retryLostCreate } from '../../cognition/memory/retrieval/store/migrations/lost-create.js';

type TaskOutcomeKpiWindowEntry = Parameters<ITaskOutcomeTelemetryStore['saveWindow']>[1][number];

const DEFAULT_TABLE_NAME = 'agentos_task_outcome_kpi_windows';

type TelemetryConnection = {
  adapter: StorageAdapter;
  upsertWindowSql: string;
};

/** Adapter resolution options and the SQL table for persisted telemetry windows. */
export interface SqlTaskOutcomeTelemetryStoreConfig extends StorageResolutionOptions {
  /**
   * SQL table used for persisted KPI windows.
   * Default: `agentos_task_outcome_kpi_windows`
   */
  tableName?: string;
}

function sanitizeTableName(tableName: string): string {
  const normalized = String(tableName || '').trim();
  if (!normalized) return DEFAULT_TABLE_NAME;
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(normalized)) {
    throw new Error(
      `Invalid tableName '${tableName}'. Use letters, numbers, and underscores only.`,
    );
  }
  return normalized;
}

function sanitizeEntry(raw: any): TaskOutcomeKpiWindowEntry | null {
  const status = raw?.status;
  if (status !== 'success' && status !== 'partial' && status !== 'failed') return null;

  const score = Number(raw?.score);
  const timestamp = Number(raw?.timestamp);
  if (!Number.isFinite(score) || !Number.isFinite(timestamp)) return null;

  return {
    status,
    score: Math.max(0, Math.min(1, score)),
    timestamp: Math.max(0, Math.trunc(timestamp)),
  };
}

/**
 * SQL-backed persistence for `AgentOSOrchestrator` task outcome KPI windows.
 * Uses `@framers/sql-storage-adapter` so the same store works across SQLite, Postgres, and WASM adapters.
 */
export class SqlTaskOutcomeTelemetryStore implements ITaskOutcomeTelemetryStore {
  private connection: Promise<TelemetryConnection> | null = null;
  private readonly tableName: string;
  private readonly resolutionOptions: StorageResolutionOptions;

  constructor(config: SqlTaskOutcomeTelemetryStoreConfig = {}) {
    const { tableName, ...resolutionOptions } = config;
    this.tableName = sanitizeTableName(tableName ?? DEFAULT_TABLE_NAME);
    this.resolutionOptions = resolutionOptions;
  }

  async initialize(): Promise<void> {
    await this.getConnection();
  }

  private getConnection(): Promise<TelemetryConnection> {
    this.connection ??= this.open().catch((error: unknown) => {
      this.connection = null;
      throw error;
    });
    return this.connection;
  }

  private async open(): Promise<TelemetryConnection> {
    let storage: typeof import('@framers/sql-storage-adapter');
    try {
      storage = await import('@framers/sql-storage-adapter');
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      throw new Error(
        'SqlTaskOutcomeTelemetryStore could not load `@framers/sql-storage-adapter`. ' +
          `Underlying error: ${cause}`,
      );
    }
    const adapter = await storage.resolveStorageAdapter(this.resolutionOptions);
    try {
      await this.ensureSchema(adapter);
      const { dialect } = storage.createStorageFeatures(adapter);
      const upsertWindowSql = dialect.insertOrReplace(
        this.tableName,
        ['scope_key', 'entries_json', 'updated_at'],
        ['?', '?', '?'],
        'scope_key',
      );
      return { adapter, upsertWindowSql };
    } catch (error) {
      await adapter.close().catch(() => undefined);
      throw error;
    }
  }

  async close(): Promise<void> {
    if (!this.connection) return;
    const { adapter } = await this.connection;
    await adapter.close();
    this.connection = null;
  }

  async loadWindows(): Promise<Record<string, TaskOutcomeKpiWindowEntry[]>> {
    const { adapter } = await this.getConnection();
    const rows = await adapter.all<{ scope_key: string; entries_json: string }>(
      `SELECT scope_key, entries_json FROM ${this.tableName}`,
    );

    const windows: Record<string, TaskOutcomeKpiWindowEntry[]> = {};
    for (const row of rows) {
      const scopeKey = typeof row?.scope_key === 'string' ? row.scope_key.trim() : '';
      if (!scopeKey) continue;
      try {
        const parsed = JSON.parse(String(row.entries_json ?? '[]'));
        if (!Array.isArray(parsed)) continue;
        const entries = parsed
          .map((entry) => sanitizeEntry(entry))
          .filter((entry): entry is TaskOutcomeKpiWindowEntry => Boolean(entry));
        windows[scopeKey] = entries;
      } catch {
        // Ignore malformed rows; preserve availability.
      }
    }

    return windows;
  }

  async saveWindow(scopeKey: string, entries: TaskOutcomeKpiWindowEntry[]): Promise<void> {
    const { adapter, upsertWindowSql } = await this.getConnection();
    const normalizedScopeKey = String(scopeKey ?? '').trim();
    if (!normalizedScopeKey) return;

    const sanitizedEntries = (Array.isArray(entries) ? entries : [])
      .map((entry) => sanitizeEntry(entry))
      .filter((entry): entry is TaskOutcomeKpiWindowEntry => Boolean(entry));
    const payload = JSON.stringify(sanitizedEntries);
    await adapter.run(upsertWindowSql, [normalizedScopeKey, payload, Date.now()]);
  }

  private async ensureSchema(adapter: StorageAdapter): Promise<void> {
    const updatedAtIndex = sanitizeTableName(`${this.tableName}_updated_at_idx`);
    await retryLostCreate(() => adapter.exec(`
      CREATE TABLE IF NOT EXISTS ${this.tableName} (
        scope_key TEXT PRIMARY KEY,
        entries_json TEXT NOT NULL,
        updated_at BIGINT NOT NULL
      )
    `));
    if (adapter.kind === 'postgres') {
      // Look up the same relation the unqualified store queries use. Checking the
      // type first avoids taking an exclusive table lock on every open.
      const narrowTimestamp = await adapter.get(
        `SELECT 1 FROM pg_catalog.pg_attribute
         WHERE attrelid = pg_catalog.to_regclass(?) AND attname = 'updated_at'
           AND atttypid = 'pg_catalog.int4'::pg_catalog.regtype AND NOT attisdropped`,
        [this.tableName],
      );
      if (narrowTimestamp) {
        await adapter.exec(`ALTER TABLE ${this.tableName} ALTER COLUMN updated_at TYPE BIGINT`);
      }
    }
    await retryLostCreate(() => adapter.exec(
      `CREATE INDEX IF NOT EXISTS ${updatedAtIndex} ON ${this.tableName} (updated_at)`,
    ));
  }
}
