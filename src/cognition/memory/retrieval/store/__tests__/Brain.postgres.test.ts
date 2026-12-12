/**
 * @fileoverview Postgres integration tests for `Brain.openPostgres`.
 *
 * Gated on `AGENTOS_TEST_POSTGRES_URL` — when the env var is absent, every
 * test is skipped so the suite stays green for contributors without a local
 * Postgres. CI provides the env var via the `pgvector/pgvector:pg16`
 * service container declared in `.github/workflows/ci.yml`.
 *
 * Each test uses a unique `brainId` (Date.now + random suffix) so concurrent
 * runs and re-runs of this file don't collide on shared schema. The
 * `afterEach` cleanup wipes every brain-owned table for the test brainId so
 * the database stays clean for subsequent runs.
 *
 * @module memory/retrieval/store/__tests__/Brain.postgres.test
 */

import { describe, it, expect, afterEach } from 'vitest';
import {
  createStorageFeatures,
  PostgresAdapter,
  type StorageAdapter,
  type StorageCapability,
  type StorageParameters,
  type StorageRunResult,
} from '@framers/sql-storage-adapter';
import { Brain } from '../Brain.js';
import { SqlKnowledgeGraph } from '../SqlKnowledgeGraph.js';
import { EntityGraphBatchInTransactionError } from '../../graph/knowledge/EntityGraphBatchInTransactionError.js';
import { MigrationRunner, MIGRATIONS, LATEST_SCHEMA_VERSION, type Migration } from '../migrations/index.js';
import { fillScopeIds } from '../migrations/v2-to-v3.js';
import { PORTABLE_TABLES, RELATIONSHIP_TABLES } from '../portable-tables.js';

const POSTGRES_URL = process.env.AGENTOS_TEST_POSTGRES_URL;
const describeIfPostgres = POSTGRES_URL ? describe : describe.skip;

function uniqueBrainId(): string {
  return `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function cleanup(brain: Brain): Promise<void> {
  // Order matters: child tables before parents to satisfy FKs.
  for (const table of [...PORTABLE_TABLES, ...RELATIONSHIP_TABLES].reverse()) {
    try {
      await brain.run(`DELETE FROM ${table} WHERE brain_id = ?`, [brain.brainId]);
    } catch (err) {
      // Table may not exist on first run; log non-trivial failures so CI
      // artifacts capture context if cleanup fails for an unexpected reason.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/does not exist|no such table/i.test(msg)) {
        process.stderr.write(`[Brain.postgres.test cleanup] ${table}: ${msg}\n`);
      }
    }
  }
}

/**
 * A schema of its own, which stands in for a fresh database, and the URL of a connection whose opens make their tables
 * there: its search path puts the schema ahead of `public`.
 */
async function freshSchema(admin: Brain): Promise<{ schema: string; url: string }> {
  const schema = `agentos_fresh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  await admin.exec(`CREATE SCHEMA ${schema}`);
  const url = new URL(POSTGRES_URL!);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  return { schema, url: url.toString() };
}

/** The indexes `ensureScopeIdColumn` gives `memory_traces`, in the order an open makes them. */
const SCOPE_ID_INDEXES = ['idx_memory_traces_brain_scope_id', 'idx_memory_traces_unfiled_scope_id'];

/** The index a `CREATE INDEX IF NOT EXISTS` statement makes, or `undefined` for any other statement. */
function indexCreatedBy(statement: string): string | undefined {
  return /^\s*CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)\s/i.exec(statement)?.[1];
}

/** Waits until a statement of another session waits for a lock that the session `pid` holds. */
async function waitUntilBlockedBy(observer: Brain, pid: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const row = await observer.get<{ blocked: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND ? = ANY (pg_blocking_pids(pid))) AS blocked',
      [pid],
    );
    if (row?.blocked === true) return;
    if (Date.now() > deadline) throw new Error(`no statement waited for session ${pid} within 15 s`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Has `open`, an open's statement that makes the index `statement` makes, lose the race for that index to a session
 * of `rival`'s, as it loses to another brain's open of the same database: the session makes the index in a
 * transaction it holds open, `open` starts and waits for the session's row of the catalog, and the session commits.
 * Postgres then fails `open` with unique_violation (23505) on pg_class_relname_nsp_index.
 */
async function loseRace(
  rival: PostgresAdapter,
  observer: Brain,
  statement: string,
  open: () => Promise<void>,
): Promise<void> {
  let losing: Promise<void> | undefined;
  await rival.withConnection(async (session) => {
    await session.exec('BEGIN');
    await session.exec(statement);
    const row = await session.get<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    losing = open();
    // Awaited below, once the session has committed.
    losing.catch(() => undefined);
    await waitUntilBlockedBy(observer, Number(row?.pid));
    await session.exec('COMMIT');
  });
  await losing;
}

/** How a script of an open runs: `run` runs it, and `inTransaction` tells whether it runs in a transaction. */
type ScriptRace = (script: string, run: () => Promise<void>, inTransaction: boolean) => Promise<void>;

/** A storage adapter that runs each script of `target`'s through `race`, in a transaction of `target`'s too. */
class RacingAdapter implements StorageAdapter {
  readonly kind: string;
  readonly capabilities: ReadonlySet<StorageCapability>;

  constructor(
    private readonly target: StorageAdapter,
    private readonly race: ScriptRace,
    private readonly inTransaction = false,
  ) {
    this.kind = target.kind;
    this.capabilities = target.capabilities;
  }

  open(): Promise<void> {
    return this.target.open();
  }

  close(): Promise<void> {
    return this.target.close();
  }

  run(statement: string, parameters?: StorageParameters): Promise<StorageRunResult> {
    return this.target.run(statement, parameters);
  }

  get<T = unknown>(statement: string, parameters?: StorageParameters): Promise<T | null> {
    return this.target.get<T>(statement, parameters);
  }

  all<T = unknown>(statement: string, parameters?: StorageParameters): Promise<T[]> {
    return this.target.all<T>(statement, parameters);
  }

  exec(script: string): Promise<void> {
    return this.race(script, () => this.target.exec(script), this.inTransaction);
  }

  transaction<T>(fn: (trx: StorageAdapter) => Promise<T>): Promise<T> {
    return this.target.transaction((trx) => fn(new RacingAdapter(trx, this.race, true)));
  }
}

/** A promise and the function that resolves it. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** `target` with `overrides` in place of its own members, and its other methods bound to it. */
function overriding(target: StorageAdapter, overrides: Partial<StorageAdapter>): StorageAdapter {
  return new Proxy(target, {
    get(t, prop) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) return (overrides as Record<PropertyKey, unknown>)[prop];
      const value: unknown = Reflect.get(t, prop, t);
      return typeof value === 'function' ? value.bind(t) : value;
    },
  });
}

/**
 * `adapter`, stopping after the first statement it runs, in a transaction or out of one, whose text matches
 * `statement`: it calls `stopped` there and runs nothing more until `go` resolves.
 */
function stoppingAfter(adapter: StorageAdapter, statement: RegExp, stopped: () => void, go: Promise<void>): StorageAdapter {
  let stopping = true;
  const wrap = (target: StorageAdapter): StorageAdapter =>
    overriding(target, {
      exec: async (sql: string) => {
        await target.exec(sql);
        if (stopping && statement.test(sql)) {
          stopping = false;
          stopped();
          await go;
        }
      },
      transaction: <T>(fn: (trx: StorageAdapter) => Promise<T>) => target.transaction((trx) => fn(wrap(trx))),
    });
  return wrap(adapter);
}

/** `adapter`, keeping the text of each statement its transactions run in `statements`. */
function keepingTransactionStatements(adapter: StorageAdapter, statements: string[]): StorageAdapter {
  const keeping = (trx: StorageAdapter): StorageAdapter =>
    overriding(trx, {
      all: <T>(sql: string, params?: StorageParameters) => {
        statements.push(sql);
        return trx.all<T>(sql, params);
      },
      get: <T>(sql: string, params?: StorageParameters) => {
        statements.push(sql);
        return trx.get<T>(sql, params);
      },
      run: (sql: string, params?: StorageParameters) => {
        statements.push(sql);
        return trx.run(sql, params);
      },
      exec: (sql: string) => {
        statements.push(sql);
        return trx.exec(sql);
      },
    });
  return overriding(adapter, {
    transaction: <T>(fn: (trx: StorageAdapter) => Promise<T>) => adapter.transaction((trx) => fn(keeping(trx))),
  });
}

/** Whether a connection whose application_name is `applicationName` waits on a lock. */
async function waitsOnLock(brain: Brain, applicationName: string): Promise<boolean> {
  const row = await brain.get<{ n: string | number }>(
    `SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`,
    [applicationName],
  );
  return Number(row?.n) > 0;
}

/** Resolves once `ready` answers true, asking every 50 ms; rejects after 30 seconds. */
async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error('until: still not ready after 30 seconds');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Whether `promise` has settled, read at each call. */
function settledFlag(promise: Promise<unknown>): () => boolean {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return () => settled;
}

/**
 * A schema of its own, on the search path of every connection `url` opens, for tables an older release left behind.
 * `adapterFor` opens a connection pool there (with an application_name, to find its lock waits); `drop` closes those
 * pools and drops the schema.
 */
async function ownSchema(admin: Brain): Promise<{
  url: string;
  adapterFor: (applicationName?: string) => Promise<StorageAdapter>;
  drop: () => Promise<void>;
}> {
  const schema = `agentos_scope_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  await admin.exec(`CREATE SCHEMA ${schema}`);
  const url = new URL(POSTGRES_URL!);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  const pools: PostgresAdapter[] = [];
  return {
    url: url.toString(),
    adapterFor: async (applicationName) => {
      const pool = new PostgresAdapter({ connectionString: url.toString(), application_name: applicationName });
      await pool.open();
      pools.push(pool);
      return pool;
    },
    drop: async () => {
      for (const pool of pools) await pool.close().catch(() => undefined);
      await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
    },
  };
}

describeIfPostgres('Brain.openPostgres', () => {
  const openedBrains: Brain[] = [];

  afterEach(async () => {
    while (openedBrains.length > 0) {
      const brain = openedBrains.pop()!;
      try {
        await cleanup(brain);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[Brain.postgres.test afterEach.cleanup] ${msg}\n`);
      }
      try {
        await brain.close();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[Brain.postgres.test afterEach.close] ${msg}\n`);
      }
    }
  });

  it('opens a Brain backed by Postgres and accepts brainId scoping', async () => {
    const brainId = uniqueBrainId();
    const brain = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brain);

    expect(brain.brainId).toBe(brainId);

    // Schema initialised; brain_meta seeded.
    const ver = await brain.getMeta('schema_version');
    expect(ver).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it('throws when brainId is missing', async () => {
    await expect(
      Brain.openPostgres(POSTGRES_URL!, {} as { brainId: string }),
    ).rejects.toThrow(/brainId is required/i);
  });

  it('writes and reads memory traces scoped by brain_id', async () => {
    const brainId = uniqueBrainId();
    const brain = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brain);

    await brain.run(
      `INSERT INTO memory_traces (brain_id, id, type, scope, content, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      [brainId, 'pg-t1', 'episodic', 'user', 'hello postgres', Date.now()],
    );

    const rows = await brain.all<{ id: string; content: string }>(
      `SELECT id, content FROM memory_traces WHERE brain_id = $1`,
      [brainId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'pg-t1', content: 'hello postgres' });
  });

  it('two brains in the same Postgres database stay isolated', async () => {
    const brainAId = uniqueBrainId();
    const brainBId = uniqueBrainId();
    const brainA = await Brain.openPostgres(POSTGRES_URL!, { brainId: brainAId });
    const brainB = await Brain.openPostgres(POSTGRES_URL!, { brainId: brainBId });
    openedBrains.push(brainA, brainB);

    await brainA.run(
      `INSERT INTO memory_traces (brain_id, id, type, scope, content, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      [brainAId, 'isolated-a', 'episodic', 'user', 'A-only', Date.now()],
    );
    await brainB.run(
      `INSERT INTO memory_traces (brain_id, id, type, scope, content, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      [brainBId, 'isolated-b', 'episodic', 'user', 'B-only', Date.now()],
    );

    // Each brain's query scoped by its own brainId returns only its own rows.
    const aRows = await brainA.all<{ content: string }>(
      `SELECT content FROM memory_traces WHERE brain_id = $1`,
      [brainAId],
    );
    const bRows = await brainB.all<{ content: string }>(
      `SELECT content FROM memory_traces WHERE brain_id = $1`,
      [brainBId],
    );

    expect(aRows.map((r) => r.content)).toEqual(['A-only']);
    expect(bRows.map((r) => r.content)).toEqual(['B-only']);
  });

  it('migrateV1ToV2 is idempotent on Postgres (re-open is a no-op)', async () => {
    const brainId = uniqueBrainId();

    const brain1 = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brain1);
    expect(await brain1.getMeta('schema_version')).toBe(String(LATEST_SCHEMA_VERSION));
    await brain1.close();
    openedBrains.pop();

    // Second open should detect latest schema version and skip migration without error.
    const brain2 = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brain2);
    expect(await brain2.getMeta('schema_version')).toBe(String(LATEST_SCHEMA_VERSION));
  });

  it('files at the next open a trace a release without scope_id wrote to a brain at version 3', async () => {
    const brainId = uniqueBrainId();
    const brain1 = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brain1);
    // A release without the column writes its default, '', whatever scope id the metadata names.
    await brain1.run(
      `INSERT INTO memory_traces (brain_id, id, type, scope, content, created_at, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [brainId, 'late-trace', 'episodic', 'user', 'late', Date.now(), JSON.stringify({ scopeId: 'cy' })],
    );
    await brain1.close();
    openedBrains.pop();

    const brain2 = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brain2);
    const row = await brain2.get<{ scope_id: string }>(
      `SELECT scope_id FROM memory_traces WHERE brain_id = $1 AND id = $2`,
      [brainId, 'late-trace'],
    );
    expect(row?.scope_id).toBe('cy');
  });

  it('files at the next open a trace whose metadata spells the scopeId key with a JSON escape', async () => {
    const brainId = uniqueBrainId();
    const brain1 = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brain1);
    // JSON.parse reads the key "\u0073copeId" as scopeId: a writer may escape any letter of a key.
    await brain1.run(
      `INSERT INTO memory_traces (brain_id, id, type, scope, content, created_at, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [brainId, 'escaped-trace', 'episodic', 'user', 'escaped', Date.now(), '{"\\u0073copeId":"cy"}'],
    );
    await brain1.close();
    openedBrains.pop();

    const brain2 = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brain2);
    const row = await brain2.get<{ scope_id: string }>(
      `SELECT scope_id FROM memory_traces WHERE brain_id = $1 AND id = $2`,
      [brainId, 'escaped-trace'],
    );
    expect(row?.scope_id).toBe('cy');
  });

  it('files the traces of an open by a read of an index that leaves out the traces filed under a scope id', async () => {
    const brainId = uniqueBrainId();
    const brain = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brain);
    // Traces filed under a scope id, which the fill never reads; then fresh statistics.
    await brain.run(
      `INSERT INTO memory_traces (brain_id, id, type, scope, content, created_at, metadata, scope_id)
         SELECT $1, 'scoped-' || g, 'episodic', 'user', 'scoped', 1, '{"scopeId":"cy"}', 'cy' FROM generate_series(1, 200) AS g`,
      [brainId],
    );
    await brain.exec('ANALYZE memory_traces');

    const statements: Array<{ sql: string; params?: Parameters<StorageAdapter['all']>[1] }> = [];
    const reading = {
      all: (sql: string, params?: Parameters<StorageAdapter['all']>[1]) => {
        statements.push({ sql, params });
        return brain.adapter.all(sql, params);
      },
      run: (sql: string, params?: Parameters<StorageAdapter['run']>[1]) => brain.adapter.run(sql, params),
    } as unknown as StorageAdapter;
    await fillScopeIds(reading, brainId);
    expect(statements).toHaveLength(1);

    // With sequential scans priced out, the brain's other indexes would walk all 200 rows; the index the fill reads holds none.
    const plan = await brain.transaction(async (trx) => {
      await trx.exec('SET LOCAL enable_seqscan = off');
      return trx.all<Record<string, string>>(`EXPLAIN ${statements[0]!.sql}`, statements[0]!.params);
    });
    expect(plan.map((step) => Object.values(step)[0]).join('\n')).toContain('idx_memory_traces_unfiled_scope_id');
  });

  it("keeps metadata out of every index of memory_traces, so a write of a trace's metadata stays a heap-only update", async () => {
    const brain = await Brain.openPostgres(POSTGRES_URL!, { brainId: uniqueBrainId() });
    openedBrains.push(brain);
    // Postgres updates a row without a new entry in any index only when the update changes no column an index reads,
    // in its key, an expression or its predicate. A recall writes the metadata of every trace it returns.
    const readers = await brain.all<{ name: string }>(
      `SELECT i.relname AS name
         FROM pg_index x
         JOIN pg_class i ON i.oid = x.indexrelid
         JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attname = 'metadata'
        WHERE x.indrelid = to_regclass('memory_traces')
          AND (a.attnum = ANY (x.indkey::int2[])
            OR coalesce(pg_get_expr(x.indexprs, x.indrelid), '') LIKE '%metadata%'
            OR coalesce(pg_get_expr(x.indpred, x.indrelid), '') LIKE '%metadata%')`,
    );
    expect(readers.map((row) => row.name)).toEqual([]);
  });

  it('serializes concurrent first-opens against the same brainId', async () => {
    const brainId = uniqueBrainId();
    // Two parallel opens against the same brainId.
    const [brainA, brainB] = await Promise.all([
      Brain.openPostgres(POSTGRES_URL!, { brainId }),
      Brain.openPostgres(POSTGRES_URL!, { brainId }),
    ]);
    openedBrains.push(brainA, brainB);

    // Both must see schema_version = latest. MigrationRunner's lock
    // and transaction let one open run the migrations while the other waits;
    // both run the schema step, where a create that loses the race to the
    // other connection runs again and finds the object.
    expect(await brainA.getMeta('schema_version')).toBe(String(LATEST_SCHEMA_VERSION));
    expect(await brainB.getMeta('schema_version')).toBe(String(LATEST_SCHEMA_VERSION));

    // Both must be able to write and read independently (no corruption).
    await brainA.run(
      `INSERT INTO memory_traces (brain_id, id, type, scope, content, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      [brainId, 'race-trace-a', 'episodic', 'user', 'from A', Date.now()],
    );
    await brainB.run(
      `INSERT INTO memory_traces (brain_id, id, type, scope, content, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      [brainId, 'race-trace-b', 'episodic', 'user', 'from B', Date.now()],
    );

    const rows = await brainA.all<{ id: string }>(
      `SELECT id FROM memory_traces WHERE brain_id = $1 ORDER BY id`,
      [brainId],
    );
    expect(rows.map((r) => r.id)).toEqual(['race-trace-a', 'race-trace-b']);
  });

  it('sets the shared schema up once when several brains first open a fresh database at once', async () => {
    const admin = await Brain.openPostgres(POSTGRES_URL!, { brainId: uniqueBrainId() });
    openedBrains.push(admin);
    // Different brains: their CREATE ... IF NOT EXISTS statements race on the shared tables, and a create that loses
    // (pg_type_typname_nsp_index, pg_class_relname_nsp_index) runs again and finds the object. Which opens lose, and
    // for which objects, depends on how the opens interleave, so three rounds of ten first opens run, each round on a
    // fresh schema.
    for (let round = 0; round < 3; round += 1) {
      const { schema, url } = await freshSchema(admin);
      const fresh: Brain[] = [];
      try {
        const opens = await Promise.allSettled(
          Array.from({ length: 10 }, () => Brain.openPostgres(url, { brainId: uniqueBrainId() })),
        );
        const failures: string[] = [];
        for (const open of opens) {
          if (open.status === 'fulfilled') fresh.push(open.value);
          else failures.push(String(open.reason));
        }
        expect(failures).toEqual([]);
        for (const brain of fresh) {
          expect(await brain.getMeta('schema_version')).toBe(String(LATEST_SCHEMA_VERSION));
        }
        const created = await admin.all<{ n: string | number }>(
          `SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'memory_traces'`,
          [schema],
        );
        expect(Number(created[0]?.n)).toBe(1);
        // The fresh schema gets the table's indexes too, though public, later on the search path and set up by
        // the admin brain's open, already holds indexes of the same names.
        const indexes = await admin.all<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'memory_traces'`,
          [schema],
        );
        expect(indexes.map((row) => row.indexname)).toEqual(
          expect.arrayContaining([
            'idx_memory_traces_brain_type',
            'idx_memory_traces_brain_scope',
            ...SCOPE_ID_INDEXES,
          ]),
        );
      } finally {
        for (const brain of fresh) await brain.close().catch(() => undefined);
        await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
      }
    }
  });

  it('opens a brain whose open loses the race for each index of scope_id to another open', async () => {
    // The tables are there, memory_traces with its scope_id column, and neither index of scope_id is. Another open of
    // the database makes each index while this open makes it, and commits first, so this open loses the race for both
    // in the one step that makes them, as one of the first opens of several brains can.
    const admin = await Brain.openPostgres(POSTGRES_URL!, { brainId: uniqueBrainId() });
    openedBrains.push(admin);
    const { schema, url } = await freshSchema(admin);
    const rival = new PostgresAdapter(url);
    const store = new PostgresAdapter(url);
    let brain: Brain | undefined;
    try {
      await rival.open();
      await store.open();
      const first = await Brain.openPostgres(url, { brainId: uniqueBrainId() });
      await first.close();
      for (const index of SCOPE_ID_INDEXES) await admin.exec(`DROP INDEX ${schema}.${index}`);
      const lost: string[] = [];
      const racing = new RacingAdapter(store, async (script, run) => {
        const index = indexCreatedBy(script);
        if (index === undefined || !SCOPE_ID_INDEXES.includes(index) || lost.includes(index)) return run();
        lost.push(index);
        await loseRace(rival, admin, script, run);
      });
      brain = await Brain.openWithAdapter(racing, { brainId: uniqueBrainId() });
      expect(lost).toEqual(SCOPE_ID_INDEXES);
      expect(await brain.getMeta('schema_version')).toBe(String(LATEST_SCHEMA_VERSION));
      const indexes = await admin.all<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'memory_traces'`,
        [schema],
      );
      expect(indexes.map((row) => row.indexname)).toEqual(expect.arrayContaining(SCOPE_ID_INDEXES));
    } finally {
      await (brain ?? store).close().catch(() => undefined);
      await rival.close().catch(() => undefined);
      await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
    }
  });

  it('migrates a brain at version 2 and makes the index its table lacks once the migration commits, though another open makes it first', async () => {
    // A brain at schema version 2 runs the v2 -> v3 migration in a transaction. memory_traces has scope_id and the
    // per-scope index, and not the partial index. The migration of a table that has the column changes nothing, so the
    // open makes the partial index after the migration commits, outside any transaction, while another open makes it.
    const admin = await Brain.openPostgres(POSTGRES_URL!, { brainId: uniqueBrainId() });
    openedBrains.push(admin);
    const { schema, url } = await freshSchema(admin);
    const rival = new PostgresAdapter(url);
    const store = new PostgresAdapter(url);
    const brainId = uniqueBrainId();
    let brain: Brain | undefined;
    try {
      await rival.open();
      await store.open();
      const first = await Brain.openPostgres(url, { brainId: uniqueBrainId() });
      await first.run(`INSERT INTO brain_meta (brain_id, key, value) VALUES (?, 'schema_version', '2')`, [brainId]);
      await first.close();
      await admin.exec(`DROP INDEX ${schema}.idx_memory_traces_unfiled_scope_id`);
      // Whether each script that lost a race ran in a transaction.
      const lost: boolean[] = [];
      const racing = new RacingAdapter(store, async (script, run, inTransaction) => {
        if (indexCreatedBy(script) !== 'idx_memory_traces_unfiled_scope_id' || lost.length > 0) return run();
        lost.push(inTransaction);
        await loseRace(rival, admin, script, run);
      });
      brain = await Brain.openWithAdapter(racing, { brainId });
      expect(lost).toEqual([false]);
      expect(await brain.getMeta('schema_version')).toBe(String(LATEST_SCHEMA_VERSION));
      const indexes = await admin.all<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'memory_traces'`,
        [schema],
      );
      expect(indexes.map((row) => row.indexname)).toContain('idx_memory_traces_unfiled_scope_id');
    } finally {
      await (brain ?? store).close().catch(() => undefined);
      await rival.close().catch(() => undefined);
      await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
    }
  });

  it('runs a migration again when its transaction loses the race for an index to another open', async () => {
    // A migration that makes an index in its transaction, as a later schema version's can, while another open of the
    // database makes the same index and commits first. Postgres fails the migration's statement, the transaction rolls
    // back, and the runner runs it again: the second run finds the index.
    const admin = await Brain.openPostgres(POSTGRES_URL!, { brainId: uniqueBrainId() });
    openedBrains.push(admin);
    const { schema, url } = await freshSchema(admin);
    const rival = new PostgresAdapter(url);
    const store = new PostgresAdapter(url);
    const brainId = uniqueBrainId();
    try {
      await rival.open();
      await store.open();
      const first = await Brain.openPostgres(url, { brainId });
      await first.close();
      const statement = 'CREATE INDEX IF NOT EXISTS idx_memory_traces_brain_strength ON memory_traces (brain_id, strength)';
      let runs = 0;
      const nextVersion = LATEST_SCHEMA_VERSION + 1;
      const nextMigration: Migration = {
        version: nextVersion,
        async up(adapter) {
          runs += 1;
          await adapter.exec(statement);
        },
      };
      // Whether each script that lost a race ran in a transaction.
      const lost: boolean[] = [];
      const racing = new RacingAdapter(store, async (script, run, inTransaction) => {
        if (script !== statement || lost.length > 0) return run();
        lost.push(inTransaction);
        await loseRace(rival, admin, script, run);
      });
      const result = await MigrationRunner.runPending(racing, createStorageFeatures(racing), brainId, [...MIGRATIONS, nextMigration]);
      expect(lost).toEqual([true]);
      expect(runs).toBe(2);
      expect(result.applied).toEqual([nextVersion]);
      const version = await admin.get<{ value: string }>(
        `SELECT value FROM ${schema}.brain_meta WHERE brain_id = $1 AND key = 'schema_version'`,
        [brainId],
      );
      expect(version?.value).toBe(String(nextVersion));
      const indexes = await admin.all<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'memory_traces'`,
        [schema],
      );
      expect(indexes.map((row) => row.indexname)).toContain('idx_memory_traces_brain_strength');
    } finally {
      await store.close().catch(() => undefined);
      await rival.close().catch(() => undefined);
      await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
    }
  });

  it('gives a fresh schema the indexes of every table it makes there, though a schema later on the search path holds them', async () => {
    // One open alone, so no other open makes a table before this one looks for that table's indexes. public, later on
    // the search path and set up by the admin brain's open, holds tables and indexes of the same names.
    const schema = `agentos_fresh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const admin = await Brain.openPostgres(POSTGRES_URL!, { brainId: uniqueBrainId() });
    openedBrains.push(admin);
    await admin.exec(`CREATE SCHEMA ${schema}`);
    const url = new URL(POSTGRES_URL!);
    url.searchParams.set('options', `-c search_path=${schema},public`);
    let fresh: Brain | undefined;
    try {
      fresh = await Brain.openPostgres(url.toString(), { brainId: uniqueBrainId() });
      const indexes = await admin.all<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE schemaname = $1`, [schema]);
      expect(indexes.map((row) => row.indexname)).toEqual(
        expect.arrayContaining([
          'idx_memory_traces_brain_type',
          'idx_memory_traces_brain_scope',
          'idx_memory_traces_brain_scope_id',
          'idx_knowledge_nodes_brain_type',
          'idx_knowledge_edges_brain_source',
          'idx_knowledge_edges_brain_target',
          'idx_document_chunks_brain_document',
          'idx_consolidation_log_brain_time',
          'idx_retrieval_feedback_brain_trace',
          'idx_messages_brain_conversation',
          'idx_archived_traces_brain_time',
          'idx_archived_traces_brain_reason',
          'idx_archive_access_recency',
        ]),
      );
    } finally {
      await fresh?.close().catch(() => undefined);
      await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
    }
  });

  it("indexes a session's temporary table that shadows a brain table, where each CREATE INDEX of the open lands", async () => {
    // A session's temporary table is searched before every schema on the search path, so the open's unqualified
    // CREATE INDEX ... ON knowledge_nodes indexes it, though public, set up by the admin brain's open, holds the index.
    const admin = await Brain.openPostgres(POSTGRES_URL!, { brainId: uniqueBrainId() });
    openedBrains.push(admin);
    const pool = new PostgresAdapter(POSTGRES_URL!);
    await pool.open();
    try {
      await pool.withConnection(async (session) => {
        await session.exec('CREATE TEMP TABLE knowledge_nodes (LIKE public.knowledge_nodes)');
        let brain: Brain | undefined;
        try {
          brain = await Brain.openWithAdapter(session, { brainId: uniqueBrainId() });
          const indexes = await session.all<{ indexname: string }>(
            `SELECT c.relname AS indexname FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid
              WHERE x.indrelid = 'pg_temp.knowledge_nodes'::regclass`,
          );
          expect(indexes.map((row) => row.indexname)).toEqual(expect.arrayContaining(['idx_knowledge_nodes_brain_type']));
        } finally {
          await session.exec('DROP TABLE IF EXISTS pg_temp.knowledge_nodes');
          if (brain) {
            await cleanup(brain);
            await brain.close();
          }
        }
      });
    } finally {
      await pool.close();
    }
  });

  it('opens while another connection holds a write transaction on the shared tables', async () => {
    const writer = await Brain.openPostgres(POSTGRES_URL!, { brainId: uniqueBrainId() });
    openedBrains.push(writer);
    // The opening connection gives up on any lock after two seconds instead of waiting for the writer.
    const url = new URL(POSTGRES_URL!);
    url.searchParams.set('options', '-c lock_timeout=2000');
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inserted!: () => void;
    const writing = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    // A write transaction left open on memory_traces, as a long import holds one.
    const transaction = writer.transaction(async (trx) => {
      await trx.run(
        `INSERT INTO memory_traces (brain_id, id, type, scope, content, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
        [writer.brainId, 'held-trace', 'episodic', 'user', 'held open', Date.now()],
      );
      inserted();
      await held;
    });
    try {
      await writing;
      const opened = await Brain.openPostgres(url.toString(), { brainId: uniqueBrainId() });
      openedBrains.push(opened);
      expect(await opened.getMeta('schema_version')).toBe(String(LATEST_SCHEMA_VERSION));
    } finally {
      release();
      await transaction;
    }
  });

  it('opens a brain at version 2 and another brain at once, on a table that has scope_id and lacks an index of it', async () => {
    const admin = await Brain.openPostgres(POSTGRES_URL!, { brainId: uniqueBrainId() });
    openedBrains.push(admin);
    const own = await ownSchema(admin);
    const go = deferred();
    const opening: Array<Promise<Brain>> = [];
    let setup: Brain | undefined;
    try {
      // The tables a release with the column and without the index of the rows to file left behind, and a brain at
      // version 2 that holds a trace a release older than the column wrote.
      setup = await Brain.openPostgres(own.url, { brainId: uniqueBrainId() });
      await setup.exec('DROP INDEX idx_memory_traces_unfiled_scope_id');
      const oldId = uniqueBrainId();
      await setup.run(`INSERT INTO brain_meta (brain_id, key, value) VALUES ($1, 'schema_version', '2')`, [oldId]);
      await setup.run(
        `INSERT INTO memory_traces (brain_id, id, type, scope, content, created_at, metadata)
           VALUES ($1, 'late-trace', 'episodic', 'user', 'late', 1, $2)`,
        [oldId, JSON.stringify({ scopeId: 'cy' })],
      );

      // The open of that brain stops once it has made the index, wherever it makes it, and another brain opens then.
      let stopped = false;
      const stop = deferred();
      const reached = () => {
        stopped = true;
        stop.resolve();
      };
      const migrating = Brain.openWithAdapter(
        stoppingAfter(await own.adapterFor(), /idx_memory_traces_unfiled_scope_id/, reached, go.promise),
        { brainId: oldId },
      );
      opening.push(migrating);
      await Promise.race([stop.promise, migrating]);
      expect(stopped).toBe(true);
      const otherName = `scope-id-${Math.random().toString(36).slice(2, 10)}`;
      const other = Brain.openWithAdapter(await own.adapterFor(otherName), { brainId: uniqueBrainId() });
      opening.push(other);
      const otherSettled = settledFlag(other);
      await until(async () => otherSettled() || (await waitsOnLock(admin, otherName)));
      go.resolve();

      const results = await Promise.allSettled(opening);
      expect(results.map((result) => (result.status === 'fulfilled' ? 'opened' : String(result.reason)))).toEqual(['opened', 'opened']);
      const row = await setup.get<{ scope_id: string }>(
        `SELECT scope_id FROM memory_traces WHERE brain_id = $1 AND id = 'late-trace'`,
        [oldId],
      );
      expect(row?.scope_id).toBe('cy');
    } finally {
      go.resolve();
      await Promise.allSettled(opening);
      await setup?.close();
      await own.drop();
    }
  });

  it('reads no trace in the migration of a brain whose open waited while another brain added scope_id', async () => {
    const admin = await Brain.openPostgres(POSTGRES_URL!, { brainId: uniqueBrainId() });
    openedBrains.push(admin);
    const own = await ownSchema(admin);
    const go = deferred();
    const opening: Array<Promise<Brain>> = [];
    let setup: Brain | undefined;
    try {
      // The tables a release older than the column left behind (dropping the column drops its indexes), and two brains
      // at version 2, each with a trace that names a scope id and one that names none.
      setup = await Brain.openPostgres(own.url, { brainId: uniqueBrainId() });
      await setup.exec('ALTER TABLE memory_traces DROP COLUMN scope_id');
      const firstId = uniqueBrainId();
      const secondId = uniqueBrainId();
      for (const brainId of [firstId, secondId]) {
        await setup.run(`INSERT INTO brain_meta (brain_id, key, value) VALUES ($1, 'schema_version', '2')`, [brainId]);
        for (const [id, metadata] of [['t-scoped', { scopeId: 'cy' }], ['t-unscoped', { document_id: 'doc-1' }]] as const) {
          await setup.run(
            `INSERT INTO memory_traces (brain_id, id, type, scope, content, created_at, metadata)
               VALUES ($1, $2, 'episodic', 'user', 'x', 1, $3)`,
            [brainId, id, JSON.stringify(metadata)],
          );
        }
      }

      // The first brain's open stops once its migration has added the column, and the second brain's opens then.
      let stopped = false;
      const stop = deferred();
      const reached = () => {
        stopped = true;
        stop.resolve();
      };
      const first = Brain.openWithAdapter(
        stoppingAfter(await own.adapterFor(), /ADD COLUMN (IF NOT EXISTS )?scope_id/, reached, go.promise),
        { brainId: firstId },
      );
      opening.push(first);
      await Promise.race([stop.promise, first]);
      expect(stopped).toBe(true);
      const secondName = `scope-id-${Math.random().toString(36).slice(2, 10)}`;
      const inMigration: string[] = [];
      const second = Brain.openWithAdapter(
        keepingTransactionStatements(await own.adapterFor(secondName), inMigration),
        { brainId: secondId },
      );
      opening.push(second);
      const secondSettled = settledFlag(second);
      await until(async () => secondSettled() || (await waitsOnLock(admin, secondName)));
      go.resolve();

      const results = await Promise.allSettled(opening);
      expect(results.map((result) => (result.status === 'fulfilled' ? 'opened' : String(result.reason)))).toEqual(['opened', 'opened']);
      // The first migration filled every brain's rows. The second holds the table's lock from the moment it gets it, and
      // reads none of them again.
      expect(inMigration.filter((sql) => /\bFROM memory_traces\b/.test(sql))).toEqual([]);
      const rows = await setup.all<{ brain_id: string; id: string; scope_id: string }>(
        `SELECT brain_id, id, scope_id FROM memory_traces WHERE brain_id IN ($1, $2)`,
        [firstId, secondId],
      );
      expect(Object.fromEntries(rows.map((row) => [`${row.brain_id === firstId ? 'first' : 'second'}/${row.id}`, row.scope_id]))).toEqual({
        'first/t-scoped': 'cy',
        'first/t-unscoped': '',
        'second/t-scoped': 'cy',
        'second/t-unscoped': '',
      });
    } finally {
      go.resolve();
      await Promise.allSettled(opening);
      await setup?.close();
      await own.drop();
    }
  });

  it('enforces FK constraints across brain-scoped tables', async () => {
    const brainId = uniqueBrainId();
    const brain = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brain);

    // Insert a document_chunk referencing a non-existent document.
    // The composite FK (brain_id, document_id) -> documents(brain_id, id)
    // should fire and reject the insert.
    await expect(
      brain.run(
        `INSERT INTO document_chunks (brain_id, id, document_id, content, chunk_index)
           VALUES ($1, $2, $3, $4, $5)`,
        [brainId, 'orphan-chunk', 'nonexistent-doc', 'orphaned content', 0],
      ),
    ).rejects.toThrow(/foreign key|constraint|violates/i);
  });

  it('rolls back on synthetic mid-migration failure (transactional)', async () => {
    const brainId = uniqueBrainId();
    const failingBrainId = `${brainId}-failing`;

    // Use a real brain to seed brain_meta with a failing-brain row at v1, then
    // drive MigrationRunner with a synthetic Migration whose `up` throws.
    // Verify schema_version stays at '1' after the failure.
    const seedBrain = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(seedBrain);
    await seedBrain.run(
      `INSERT INTO brain_meta (brain_id, key, value) VALUES ($1, $2, $3)
         ON CONFLICT (brain_id, key) DO UPDATE SET value = EXCLUDED.value`,
      [failingBrainId, 'schema_version', '1'],
    );

    const { MigrationRunner } = await import('../migrations/index.js');
    const { createStorageFeatures } = await import('@framers/sql-storage-adapter');
    const features = createStorageFeatures(seedBrain.adapter);
    const failingMigration = {
      version: 99,
      up: async () => {
        throw new Error('synthetic mid-migration failure');
      },
    };

    await expect(
      MigrationRunner.runPending(seedBrain.adapter, features, failingBrainId, [failingMigration]),
    ).rejects.toThrow(/synthetic mid-migration failure/);

    // Verify schema_version was NOT bumped (transaction rolled back).
    const ver = await seedBrain.get<{ value: string }>(
      `SELECT value FROM brain_meta WHERE brain_id = $1 AND key = $2`,
      [failingBrainId, 'schema_version'],
    );
    expect(ver?.value).toBe('1');

    // Cleanup the test row.
    await seedBrain.run(`DELETE FROM brain_meta WHERE brain_id = $1`, [failingBrainId]);
  });

  it('importFromSqlite into Postgres rolls back fully on mid-table FK failure', async () => {
    // Reproduces the C1 bug from the post-0.3.1 code review: _bulkCopy used
    // raw `adapter.exec("BEGIN")` then `adapter.run(stmt, ...)` then
    // `adapter.exec("COMMIT")`. On Postgres the pool returns a different
    // connection per call, so each INSERT auto-committed and the BEGIN/COMMIT
    // were no-ops. The fix uses adapter.transaction() to pin all writes to
    // one pooled connection.
    //
    // Test setup: build a SQLite source with 5 valid document_chunks + 1
    // orphan chunk pointing at a nonexistent document. Importing into a
    // Postgres target with FK enforcement on must roll back document_chunks
    // entirely after the orphan fails. Without the fix, the 5 valid chunks
    // would persist (each individually committed).
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rb-pg-'));
    const sourcePath = path.join(tmpDir, 'rb-pg-source.sqlite');
    const brainId = uniqueBrainId();

    const source = await Brain.openSqlite(sourcePath, { brainId });
    await source.run(
      `INSERT INTO documents (brain_id, id, path, format, content_hash, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [brainId, 'parent-doc', '/x.md', 'markdown', 'hash', 1000],
    );
    // 5 valid chunks pointing at the parent doc.
    for (let i = 0; i < 5; i++) {
      await source.run(
        `INSERT INTO document_chunks (brain_id, id, document_id, content, chunk_index)
         VALUES (?, ?, ?, ?, ?)`,
        [brainId, `valid-chunk-${i}`, 'parent-doc', `chunk ${i}`, i],
      );
    }
    // 1 orphan chunk; bypass FK on source to seed it.
    await source.exec('PRAGMA foreign_keys = OFF');
    await source.run(
      `INSERT INTO document_chunks (brain_id, id, document_id, content, chunk_index)
       VALUES (?, ?, ?, ?, ?)`,
      [brainId, 'orphan-chunk', 'nonexistent-doc', 'orphan', 99],
    );
    await source.exec('PRAGMA foreign_keys = ON');
    await source.close();

    // Import into Postgres. FK enforcement is implicit in Postgres; the orphan
    // chunk INSERT must fail and trigger rollback of all 5 valid chunks.
    const target = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(target);

    await expect(target.importFromSqlite(sourcePath)).rejects.toThrow(
      /foreign key|constraint|violates/i,
    );

    // Verify document_chunks rolled back fully (zero rows for this brain).
    const chunks = await target.all<{ id: string }>(
      `SELECT id FROM document_chunks WHERE brain_id = $1`,
      [brainId],
    );
    expect(chunks).toEqual([]);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('SqlKnowledgeGraph.upsertEntityGraphBatch joins enclosing Brain.transaction() on PostgreSQL (including poolSize: 1) and honors savepoint + outer rollback', async () => {
    const brainId = uniqueBrainId();
    // poolSize: 1 proves the nested batch reuses the enclosing connection via savepoint
    // instead of attempting to open a second pooled connection (which would deadlock).
    const brain = await Brain.openPostgres(POSTGRES_URL!, { brainId, poolSize: 1 });
    openedBrains.push(brain);
    const kg = new SqlKnowledgeGraph(brain);
    await kg.initialize();
    const src = { type: 'conversation' as const, timestamp: new Date().toISOString() };

    // 1. Batch writes are visible inside the outer trx and disappear when the outer transaction rolls back.
    await expect(
      brain.transaction(async (trx) => {
        await kg.upsertEntityGraphBatch(
          [
            { id: 'pg-rb-a', type: 'concept', label: 'Rollback A', properties: {}, confidence: 1, source: src },
            { id: 'pg-rb-b', type: 'concept', label: 'Rollback B', properties: {}, confidence: 1, source: src },
          ],
          [
            {
              id: 'co:user:u1:t-rb:pg-rb-a:pg-rb-b',
              sourceId: 'pg-rb-a',
              targetId: 'pg-rb-b',
              type: 'related_to',
              label: 'co_occurs',
              weight: 1,
              bidirectional: true,
              confidence: 1,
              source: src,
              properties: { traceId: 't-rb', scopeKey: 'user:u1' },
            },
          ],
        );

        const insideNodes = await trx.all<{ id: string }>(
          `SELECT id FROM ${brain.tables.knowledge_nodes} WHERE brain_id = ? ORDER BY id`,
          [brainId],
        );
        expect(insideNodes.map((r) => r.id)).toEqual(['pg-rb-a', 'pg-rb-b']);
        throw new Error('abort-outer-pg-tx');
      }),
    ).rejects.toThrow('abort-outer-pg-tx');

    expect(await kg.getEntity('pg-rb-a')).toBeUndefined();
    expect(await kg.getRelations('pg-rb-a')).toHaveLength(0);

    // 2. A failing batch inside an outer transaction rolls back only its savepoint,
    // leaving the outer transaction healthy (not PostgreSQL 25P02 aborted) to commit outer work.
    await brain.transaction(async (trx) => {
      await trx.run(
        `INSERT INTO ${brain.tables.brain_meta} (brain_id, key, value) VALUES (?, ?, ?)
         ON CONFLICT (brain_id, key) DO UPDATE SET value = excluded.value`,
        [brainId, 'pg_outer_kept', 'yes'],
      );

      await expect(
        kg.upsertEntityGraphBatch(
          [{ id: 'pg-sp-partial', type: 'concept', label: 'Partial', properties: {}, confidence: 1, source: src }],
          [
            {
              id: 'co:user:u1:t-bad:pg-sp-partial:missing',
              sourceId: 'pg-sp-partial',
              targetId: 'nonexistent-pg-target',
              type: 'related_to',
              label: 'co_occurs',
              weight: 1,
              bidirectional: true,
              confidence: 1,
              source: src,
            },
          ],
        ),
      ).rejects.toThrow(/foreign key|constraint|violates/i);
    });

    const keptMeta = await brain.get<{ value: string }>(
      `SELECT value FROM ${brain.tables.brain_meta} WHERE brain_id = ? AND key = ?`,
      [brainId, 'pg_outer_kept'],
    );
    expect(keptMeta?.value).toBe('yes');
    expect(await kg.getEntity('pg-sp-partial')).toBeUndefined();
  });

  it('SqlKnowledgeGraph.upsertEntityGraphBatch isolates concurrent batches on one PostgreSQL adapter and avoids deadlocks across reversed-order connections', async () => {
    const brainId = uniqueBrainId();
    const brainA = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    const brainB = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brainA, brainB);
    const kgA = new SqlKnowledgeGraph(brainA);
    const kgB = new SqlKnowledgeGraph(brainB);
    await kgA.initialize();
    await kgB.initialize();
    const src = { type: 'conversation' as const, timestamp: new Date().toISOString() };

    // Part A: concurrent batches on one PostgreSQL adapter (including one failing FK batch)
    // must serialize cleanly so the failing batch never corrupts sibling transactions.
    const [ok1, bad, ok2] = await Promise.allSettled([
      kgA.upsertEntityGraphBatch(
        [
          { id: 'shared-1', type: 'concept', label: 'Shared 1', properties: {}, confidence: 1, source: src },
          { id: 'shared-2', type: 'concept', label: 'Shared 2', properties: {}, confidence: 1, source: src },
        ],
        [
          {
            id: 'co:user:u1:t1:shared-1:shared-2',
            sourceId: 'shared-1',
            targetId: 'shared-2',
            type: 'related_to',
            label: 'co_occurs',
            weight: 1,
            bidirectional: true,
            confidence: 1,
            source: src,
          },
        ],
      ),
      kgA.upsertEntityGraphBatch(
        [{ id: 'failing-only', type: 'concept', label: 'Fail', properties: {}, confidence: 1, source: src }],
        [
          {
            id: 'co:user:u1:t-fail:failing-only:missing',
            sourceId: 'failing-only',
            targetId: 'does-not-exist',
            type: 'related_to',
            label: 'co_occurs',
            weight: 1,
            bidirectional: true,
            confidence: 1,
            source: src,
          },
        ],
      ),
      kgA.upsertEntityGraphBatch(
        [
          { id: 'shared-3', type: 'concept', label: 'Shared 3', properties: {}, confidence: 1, source: src },
          { id: 'shared-4', type: 'concept', label: 'Shared 4', properties: {}, confidence: 1, source: src },
        ],
        [
          {
            id: 'co:user:u1:t2:shared-3:shared-4',
            sourceId: 'shared-3',
            targetId: 'shared-4',
            type: 'related_to',
            label: 'co_occurs',
            weight: 1,
            bidirectional: true,
            confidence: 1,
            source: src,
          },
        ],
      ),
    ]);

    expect(ok1.status).toBe('fulfilled');
    expect(bad.status).toBe('rejected');
    expect(ok2.status).toBe('fulfilled');
    expect(await kgA.getEntity('failing-only')).toBeUndefined();
    expect(await kgA.getRelations('shared-1')).toHaveLength(1);
    expect(await kgA.getRelations('shared-3')).toHaveLength(1);

    // Part B: concurrent batches on TWO separate PostgreSQL connections with opposite entity
    // input order must acquire locks in deterministic ascending ID order and never deadlock.
    const forward = Array.from({ length: 20 }, (_, i) => ({
      id: `lock-ent-${String(i).padStart(2, '0')}`,
      type: 'concept' as const,
      label: `Lock Entity ${i}`,
      properties: {},
      confidence: 1,
      source: src,
    }));
    const reversed = [...forward].reverse();

    for (let round = 0; round < 5; round++) {
      await Promise.all([
        kgA.upsertEntityGraphBatch(
          forward,
          [
            {
              id: `co:user:u1:fwd-${round}:lock-ent-00:lock-ent-19`,
              sourceId: 'lock-ent-00',
              targetId: 'lock-ent-19',
              type: 'related_to',
              label: 'co_occurs',
              weight: 1,
              bidirectional: true,
              confidence: 1,
              source: src,
            },
          ],
        ),
        kgB.upsertEntityGraphBatch(
          reversed,
          [
            {
              id: `co:user:u1:rev-${round}:lock-ent-00:lock-ent-19`,
              sourceId: 'lock-ent-00',
              targetId: 'lock-ent-19',
              type: 'related_to',
              label: 'co_occurs',
              weight: 1,
              bidirectional: true,
              confidence: 1,
              source: src,
            },
          ],
        ),
      ]);
    }

    const lockRels = await kgA.getRelations('lock-ent-00', { direction: 'both', types: ['related_to'] });
    expect(lockRels).toHaveLength(10);
  });

  it('SqlKnowledgeGraph.upsertEntityGraphBatch rejects with recovered EntityGraphBatchInTransactionError on real PostgreSQL lock_timeout and keeps outer transaction usable', async () => {
    const brainId = uniqueBrainId();
    const brainA = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    const brainB = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brainA, brainB);
    const kgA = new SqlKnowledgeGraph(brainA);
    await kgA.initialize();
    const src = { type: 'conversation' as const, timestamp: new Date().toISOString() };

    await kgA.upsertEntity({
      id: 'pg-lock-target',
      type: 'concept',
      label: 'Initial Target',
      properties: {},
      confidence: 1,
      source: src,
    });

    let markLockHeld!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      markLockHeld = resolve;
    });
    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    const lockerTx = brainB.transaction(async (lockTrx) => {
      await lockTrx.get(
        `SELECT id FROM ${brainB.tables.knowledge_nodes} WHERE brain_id = ? AND id = ? FOR UPDATE`,
        [brainId, 'pg-lock-target'],
      );
      markLockHeld();
      await lockReleased;
    });

    await lockHeld;
    let failure: unknown;
    try {
      await brainA.transaction(async (trx) => {
        await trx.exec("SET LOCAL lock_timeout = '150ms'");
        try {
          await kgA.upsertEntityGraphBatch(
            [
              { id: 'pg-lock-sibling', type: 'concept', label: 'Sibling', properties: {}, confidence: 1, source: src },
              { id: 'pg-lock-target', type: 'concept', label: 'Contended', properties: {}, confidence: 1, source: src },
            ],
            [],
          );
        } catch (error) {
          failure = error;
        }
        // Savepoint rollback left the outer transaction healthy, so unrelated work commits cleanly.
        await trx.run(
          `INSERT INTO ${brainA.tables.brain_meta} (brain_id, key, value) VALUES (?, ?, ?)
           ON CONFLICT (brain_id, key) DO UPDATE SET value = excluded.value`,
          [brainId, 'pg_lock_outer_kept', 'yes'],
        );
      });
    } finally {
      releaseLock();
      await lockerTx;
    }

    expect(failure).toBeInstanceOf(EntityGraphBatchInTransactionError);
    const inTxError = failure as EntityGraphBatchInTransactionError;
    expect(inTxError.recovered).toBe(true);
    expect(inTxError.recoveryError).toBeUndefined();
    expect(inTxError.message).toMatch(/lock timeout/i);

    const keptMeta = await brainA.get<{ value: string }>(
      `SELECT value FROM ${brainA.tables.brain_meta} WHERE brain_id = ? AND key = ?`,
      [brainId, 'pg_lock_outer_kept'],
    );
    expect(keptMeta?.value).toBe('yes');
    expect(await kgA.getEntity('pg-lock-sibling')).toBeUndefined();
    expect((await kgA.getEntity('pg-lock-target'))?.label).toBe('Initial Target');
  });

  it('SqlKnowledgeGraph.upsertEntityGraphBatch joins direct brain.adapter.transaction() on PostgreSQL without deadlocking on locked rows or poolSize: 1', async () => {
    const brainId = uniqueBrainId();
    const brain = await Brain.openPostgres(POSTGRES_URL!, { brainId, poolSize: 2 });
    openedBrains.push(brain);
    const kg = new SqlKnowledgeGraph(brain);
    await kg.initialize();
    const src = { type: 'conversation' as const, timestamp: new Date().toISOString() };

    await kg.upsertEntity({
      id: 'pg-direct-a',
      type: 'concept',
      label: 'Original Direct A',
      properties: {},
      confidence: 1,
      source: src,
    });

    // Direct brain.adapter.transaction() locks pg-direct-a; if upsertEntityGraphBatch opened a
    // second pooled connection it would wait on this row lock and fail with lock_timeout.
    await brain.adapter.transaction(async (trx) => {
      await trx.exec("SET LOCAL lock_timeout = '1500ms'");
      await trx.run(
        `UPDATE ${brain.tables.knowledge_nodes} SET label = ? WHERE brain_id = ? AND id = ?`,
        ['Caller Locked A', brainId, 'pg-direct-a'],
      );
      await kg.upsertEntityGraphBatch(
        [
          { id: 'pg-direct-a', type: 'concept', label: 'Batch Updated A', properties: {}, confidence: 1, source: src },
          { id: 'pg-direct-b', type: 'concept', label: 'Batch Direct B', properties: {}, confidence: 1, source: src },
        ],
        [
          {
            id: 'co:user:u1:t-direct:pg-direct-a:pg-direct-b',
            sourceId: 'pg-direct-a',
            targetId: 'pg-direct-b',
            type: 'related_to',
            label: 'co_occurs',
            weight: 1,
            bidirectional: true,
            confidence: 1,
            source: src,
            properties: { traceId: 't-direct', scopeKey: 'user:u1' },
          },
        ],
      );
    });

    expect((await kg.getEntity('pg-direct-a'))?.label).toBe('Batch Updated A');
    expect((await kg.getEntity('pg-direct-b'))?.label).toBe('Batch Direct B');
    expect(await kg.getRelations('pg-direct-a')).toHaveLength(1);

    // Also verify poolSize: 1 + rollback through brain.adapter.transaction().
    const rbBrainId = uniqueBrainId();
    const rbBrain = await Brain.openPostgres(POSTGRES_URL!, { brainId: rbBrainId, poolSize: 1 });
    openedBrains.push(rbBrain);
    const rbKg = new SqlKnowledgeGraph(rbBrain);
    await rbKg.initialize();

    await expect(
      rbBrain.adapter.transaction(async () => {
        await rbKg.upsertEntityGraphBatch(
          [{ id: 'pg-direct-rb', type: 'concept', label: 'Direct Rollback', properties: {}, confidence: 1, source: src }],
          [],
        );
        throw new Error('abort-direct-pg-tx');
      }),
    ).rejects.toThrow('abort-direct-pg-tx');

    expect(await rbKg.getEntity('pg-direct-rb')).toBeUndefined();
  });

  it('SqlKnowledgeGraph.upsertEntityGraphBatch joins a transaction opened directly on the raw PostgresAdapter passed to Brain.openWithAdapter()', async () => {
    const brainId = uniqueBrainId();
    const rawAdapter = new PostgresAdapter(POSTGRES_URL!);
    await rawAdapter.open();
    const brain = await Brain.openWithAdapter(rawAdapter, { brainId });
    openedBrains.push(brain);
    const kg = new SqlKnowledgeGraph(brain);
    await kg.initialize();
    const src = { type: 'conversation' as const, timestamp: new Date().toISOString() };

    await kg.upsertEntity({
      id: 'pg-raw-a',
      type: 'concept',
      label: 'Original Raw A',
      properties: {},
      confidence: 1,
      source: src,
    });

    // Transaction opened on the caller's original rawAdapter reference (not brain.adapter or brain.transaction).
    await rawAdapter.transaction(async (trx) => {
      await trx.exec("SET LOCAL lock_timeout = '1500ms'");
      await trx.run(
        `UPDATE ${brain.tables.knowledge_nodes} SET label = ? WHERE brain_id = ? AND id = ?`,
        ['Raw Caller Locked A', brainId, 'pg-raw-a'],
      );
      await kg.upsertEntityGraphBatch(
        [
          { id: 'pg-raw-a', type: 'concept', label: 'Raw Batch Updated A', properties: {}, confidence: 1, source: src },
          { id: 'pg-raw-b', type: 'concept', label: 'Raw Batch B', properties: {}, confidence: 1, source: src },
        ],
        [
          {
            id: 'co:user:u1:t-raw:pg-raw-a:pg-raw-b',
            sourceId: 'pg-raw-a',
            targetId: 'pg-raw-b',
            type: 'related_to',
            label: 'co_occurs',
            weight: 1,
            bidirectional: true,
            confidence: 1,
            source: src,
            properties: { traceId: 't-raw', scopeKey: 'user:u1' },
          },
        ],
      );
    });

    expect((await kg.getEntity('pg-raw-a'))?.label).toBe('Raw Batch Updated A');
    expect((await kg.getEntity('pg-raw-b'))?.label).toBe('Raw Batch B');
    expect(await kg.getRelations('pg-raw-a')).toHaveLength(1);
  });

  it('SqlKnowledgeGraph grouped neighbor reads match getRelations grouping on PostgreSQL (including C-collation tie-break and scope filtering)', async () => {
    const brainId = uniqueBrainId();
    const brain = await Brain.openPostgres(POSTGRES_URL!, { brainId });
    openedBrains.push(brain);
    const kg = new SqlKnowledgeGraph(brain);
    await kg.initialize();
    const src = { type: 'conversation' as const, timestamp: new Date().toISOString() };

    // Use punctuation in IDs ('ent-a' vs 'ent_a') to verify COLLATE "C" code-unit tie-breaking matches SQLite.
    for (const id of ['center', 'ent_a', 'ent-a', 'ent-c', 'ent-legacy', 'ent-u2', 'ent-other-label']) {
      await kg.upsertEntity({
        id,
        type: 'concept',
        label: id,
        properties: {},
        confidence: 1,
        source: src,
      });
    }

    await kg.upsertRelation({
      id: 'pg-nb-1',
      sourceId: 'center',
      targetId: 'ent_a',
      type: 'related_to',
      label: 'co_occurs',
      weight: 0.25,
      bidirectional: true,
      confidence: 1,
      source: src,
      properties: { scopeKey: 'user:u1', traceId: 't1' },
    });
    await kg.upsertRelation({
      id: 'pg-nb-2',
      sourceId: 'ent_a',
      targetId: 'center',
      type: 'related_to',
      label: 'co_occurs',
      weight: 0.25,
      bidirectional: true,
      confidence: 1,
      source: src,
      properties: { scopeKey: 'user:u1', traceId: 't2' },
    });
    await kg.upsertRelation({
      id: 'pg-na-1',
      sourceId: 'center',
      targetId: 'ent-a',
      type: 'related_to',
      label: 'co_occurs',
      weight: 0.5,
      bidirectional: true,
      confidence: 1,
      source: src,
      properties: { scopeKey: 'user:u1', traceId: 't3' },
    });
    await kg.upsertRelation({
      id: 'pg-nc-1',
      sourceId: 'center',
      targetId: 'ent-c',
      type: 'related_to',
      label: 'co_occurs',
      weight: 0.25,
      bidirectional: true,
      confidence: 1,
      source: src,
      properties: { scopeKey: 'user:u1', traceId: 't4' },
    });
    await kg.upsertRelation({
      id: 'pg-legacy-1',
      sourceId: 'center',
      targetId: 'ent-legacy',
      type: 'related_to',
      label: 'co_occurs',
      weight: 0.75,
      bidirectional: true,
      confidence: 1,
      source: src,
      properties: { traceId: 't5' },
    });
    await kg.upsertRelation({
      id: 'pg-u2-1',
      sourceId: 'center',
      targetId: 'ent-u2',
      type: 'related_to',
      label: 'co_occurs',
      weight: 1.0,
      bidirectional: true,
      confidence: 1,
      source: src,
      properties: { scopeKey: 'user:u2', traceId: 't6' },
    });
    await kg.upsertRelation({
      id: 'pg-label-1',
      sourceId: 'center',
      targetId: 'ent-other-label',
      type: 'related_to',
      label: 'mentions',
      weight: 1.0,
      bidirectional: true,
      confidence: 1,
      source: src,
      properties: { scopeKey: 'user:u1', traceId: 't7' },
    });

    const strictFilter = { types: ['related_to' as const], label: 'co_occurs', scopeKey: 'user:u1' };
    const allRels = await kg.getRelations('center', { direction: 'both', types: ['related_to'] });
    const refMap = new Map<string, { relationCount: number; totalWeight: number }>();
    for (const r of allRels) {
      if (r.label !== 'co_occurs' || r.properties?.scopeKey !== 'user:u1') continue;
      const other = r.sourceId === 'center' ? r.targetId : r.sourceId;
      const cur = refMap.get(other) ?? { relationCount: 0, totalWeight: 0 };
      cur.relationCount += 1;
      cur.totalWeight += r.weight;
      refMap.set(other, cur);
    }
    const expectedStrict = [...refMap.entries()]
      .map(([id, agg]) => ({ id, ...agg }))
      .sort((a, b) => b.totalWeight - a.totalWeight || (a.id < b.id ? -1 : 1));

    const summaries = await kg.getNeighborSummaries('center', strictFilter);
    // In ASCII/code-unit order, '-' (45) < '_' (95), so 'ent-a' sorts before 'ent_a' on tie (0.8 === 0.8).
    expect(summaries).toEqual(expectedStrict);
    expect(summaries.map((s) => s.id)).toEqual(['ent-a', 'ent_a', 'ent-c']);
    expect(await kg.countNeighbors('center', { ...strictFilter, limit: 1 })).toBe(3);

    const withUnscoped = await kg.getNeighborSummaries('center', { ...strictFilter, includeUnscoped: true });
    expect(withUnscoped.map((s) => s.id)).toEqual(['ent-legacy', 'ent-a', 'ent_a', 'ent-c']);
    expect(await kg.countNeighbors('center', { ...strictFilter, includeUnscoped: true })).toBe(4);

    const topRels = await kg.getRelationsToTopNeighbors('center', { ...strictFilter, limit: 2 });
    expect(topRels.map((r) => r.id).sort()).toEqual(['pg-na-1', 'pg-nb-1', 'pg-nb-2']);

    // Malformed JSON, non-string scopeKey, and Unicode-escaped JSON keys on PostgreSQL 16.
    await kg.upsertEntity({ id: 'ent-bad-json', type: 'concept', label: 'bad', properties: {}, confidence: 1, source: src });
    await kg.upsertEntity({ id: 'ent-num-scope', type: 'concept', label: 'num', properties: {}, confidence: 1, source: src });
    await kg.upsertEntity({ id: 'ent-unicode-key', type: 'concept', label: 'uni', properties: {}, confidence: 1, source: src });
    await brain.run(
      `INSERT INTO ${brain.tables.knowledge_edges}
        (brain_id, id, source_id, target_id, type, weight, bidirectional, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        brainId,
        'pg-bad-json',
        'center',
        'ent-bad-json',
        'related_to',
        5.0,
        1,
        '{"_label":"co_occurs","scopeKey":truncated',
        Date.now(),
        brainId,
        'pg-num-scope',
        'center',
        'ent-num-scope',
        'related_to',
        2.0,
        1,
        JSON.stringify({ _label: 'co_occurs', _properties: { scopeKey: 123 } }),
        Date.now(),
        brainId,
        'pg-unicode-key',
        'center',
        'ent-unicode-key',
        'related_to',
        1.5,
        1,
        '{"\\u005flabel":"co_occurs","_properties":{"scopeKey":"user:u1"}}',
        Date.now(),
      ],
    );

    const strictPg = await kg.getNeighborSummaries('center', strictFilter);
    expect(strictPg.map((s) => s.id)).toContain('ent-unicode-key');
    expect(strictPg.map((s) => s.id)).not.toContain('ent-num-scope');
    expect(strictPg.map((s) => s.id)).not.toContain('ent-bad-json');

    // Verify queryLiveCoOccursNeighbors joins memory_traces on PostgreSQL 16, filtering deleted/out-of-scope traces
    // and collapsing recurring traces in one multi-scope query.
    const now = Date.now();
    await brain.run(
      `INSERT INTO ${brain.tables.memory_traces}
        (brain_id, id, type, scope, scope_id, content, strength, created_at, last_accessed, deleted, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        brainId, 't1', 'semantic', 'user', 'u1', 'live 1', 1, now, now, 0, '{}',
        brainId, 't2', 'semantic', 'user', 'u1', 'deleted 2', 1, now, now, 1, '{}',
        brainId, 't3', 'semantic', 'user', 'u1', 'live 3', 1, now, now, 0, '{}',
      ],
    );
    const live = await kg.queryLiveCoOccursNeighbors('center', {
      scopeKeys: ['user:u1', 'user:u2'],
      includeUnattributedLegacy: false,
      limitPerScope: 10,
      maxNodeDegree: 256,
    });
    const u1Live = live.get('user:u1');
    expect(u1Live).toBeDefined();
    // t2 was deleted so ent_a has weight 0.25 (only t1), ent-a has 0.5 (t3), ent-unicode-key (no traceId, scoped) has 1.5;
    // t4 (ent-c) has no memory_traces row so it is excluded; ent-legacy (t5) has no trace row so excluded.
    expect(u1Live!.neighbors.map((n) => n.id)).toEqual(['ent-unicode-key', 'ent-a', 'ent_a']);
    expect(u1Live!.degree).toBe(3);
  });
});
