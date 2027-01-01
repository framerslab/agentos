/**
 * @file wiki.postgres.e2e.test.ts
 * The PostgreSQL proofs of per-user wiki memory, against real databases through the library's own calls. The suite
 * runs in the `Wiki memory / PostgreSQL` job (`AGENTOS_WIKI_PASS=postgres`), which gives it two independent clusters
 * (`AGENTOS_TEST_POSTGRES_URL`, `AGENTOS_TEST_POSTGRES_COPY_URL`); in any other pass its cases are skipped. Each
 * proof case is titled with its proof and `postgres`, and checks the adapter it writes through.
 *
 * - B6, across processes: each process is a real child (`fixtures/wiki-postgres-process.ts`) with a pool of its own,
 *   of one connection and of ten. A second process refuses a write for a person the first forgot and still writes
 *   another person's; a write that holds the barrier when a deletion starts is erased by it; a write queued behind a
 *   deletion is refused once the deletion commits; a process that lacks a tombstone key another process wrote with
 *   refuses every person's write and its reapply throws `KEY_REQUIRED`; two processes that make the barrier table at
 *   the same moment both open, and one row exists.
 * - B6, pools: a store on one connection opens, writes, reapplies an empty ledger, closes and opens again; three
 *   stores open at once on a pool of three, through one adapter and through three adapters over one pool; a writer
 *   queued behind an exclusive holder on a pool of two is refused once the holder's ledger step has committed.
 * - B6, table families: a deletion names a Brain table family of the ledger's schema the store's role may not read as
 *   not reached, and is incomplete; once the role may read it, the deletion names it no more. A re-application of a
 *   tombstone whose deletion stopped after it was written names the family the same way and deletes the subject's
 *   rows the store holds; the store opens again beside the family with the ledger that holds the tombstone.
 * - B6, the learning store: its own write on a database a memory store's barrier guards waits for an exclusive
 *   holder, and its read runs beside it; the barrier is first made once a learning write that began without it has
 *   committed, and a database only a learning store uses gets none. A host's own `transaction(fn)` holds the barrier
 *   alone: a deletion started while it runs waits for it and then erases the learning row it wrote, with no deadlock
 *   victim; called inside a guarded write it is refused with `TRANSACTION_IN_SHARED_WORK` before `fn` runs, at once
 *   while the store's first use waits for the write's one connection, and on one connection it runs outside shared
 *   work and inside a deletion's holder.
 * - B6, embeddings: a guarded write works the vector of a trace or of a page's chunk out before it takes the barrier,
 *   so a deletion on the pool's one connection finishes while the embedding model runs; words the key already holds
 *   ask the model for nothing.
 * - B6, exports: a JSON string, a JSON file and a SQLite file export of a store with a ledger delete a forgotten
 *   person's rows again before they read, on one connection, and a store that lacks a tombstone key another handle
 *   wrote with exports nothing and leaves no file.
 * - B5, the wiki field's placement check: a copy in another database of the store's cluster, or on its own database,
 *   is refused `WIKI_BACKEND_UNPROVED`, as is a sql.js copy and a store whose role may not read its cluster's
 *   identifier; a copy on another cluster and a native SQLite file pass.
 * - B5, placement: a tombstone copy on the store's own table, through a second adapter over the same one-connection
 *   pool, is refused `COPY_UNAVAILABLE` at once; a copy in another database of the same cluster pairs on one connection
 *   a side, and an open beside a guarded write finishes; a copy on another cluster whose database and schema are named
 *   alike pairs.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { resetLoggerFactory, setLogger } from '../../../../core/logging/loggerFactory.js';
import { Memory } from '../../io/facade/Memory.js';
import { attachMemoryWiki } from '../../io/attachMemoryWiki.js';
import { routedAdapter, withBarrier } from '../../retrieval/store/barrierSpan.js';
import { inContentTransaction, LearningTransactionError, type SessionRow } from '../../../learning/store/LearningStore.js';
import { SqlLearningStore } from '../../../learning/store/SqlLearningStore.js';
import type { WikiPage } from '../../../substrate/memory/wiki/types.js';
import { forgetUserMemory, reapplyTombstones } from '../../io/forgetUserMemory.js';
import { eraseFromOtherBrains, reapplyInOtherBrains } from '../../io/wikiDeletion.js';
import { correctSubjectMemory } from '../../io/userMemoryExport.js';
import { conversationScopeKey } from '../../retrieval/store/conversationScopeKey.js';
import { ForgottenLedger, type SuppressionSubject } from '../ForgottenLedger.js';
import { openForgottenCopy } from '../forgottenCopy.js';
import { checkWikiCopyPlacement } from '../backendAdmission.js';
import { guardedWrite } from '../guardedWrite.js';
import { writeBarrierFor } from '../writeBarrier.js';
import { assertBackend, assertPassReady, gateTitle, PASS } from './helpers/backendPass.js';

const POSTGRES_URL = process.env.AGENTOS_TEST_POSTGRES_URL ?? '';
const COPY_CLUSTER_URL = process.env.AGENTOS_TEST_POSTGRES_COPY_URL ?? '';
const FIXTURE = fileURLToPath(new URL('./fixtures/wiki-postgres-process.ts', import.meta.url));
const AGENT = 'agent-1';
const ALICE: SuppressionSubject = { kind: 'user', id: 'alice' };
const BOB: SuppressionSubject = { kind: 'user', id: 'bob' };
/** This run's own mark, in the names of the schemas and databases its cases make and drop. */
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
/** How long a step of a case may take before the case fails: longer than the pools' 5-second checkout timeout. */
const STEP_MS = 20_000;

const schemas: string[] = [];
const databases: string[] = [];
const dirs: string[] = [];
const adapters: StorageAdapter[] = [];
const memories: Memory[] = [];
const children: Proc[] = [];
/** The table locks a case holds on the admin's connections, released after it whether or not it passed. */
const locks: Array<{ release(): Promise<void> }> = [];
/** Pools the cases made themselves, ended after each case. */
const pools: Array<{ end(): Promise<void> }> = [];
let admin: StorageAdapter;

/** The part of pg's `Pool` the cases construct: read through `require`, as the package ships no types here. */
type PoolClass = new (config: Record<string, unknown>) => { end(): Promise<void> };
const { Pool } = createRequire(import.meta.url)('pg') as { Pool: PoolClass };
/** better-sqlite3, to read a SQLite export with a connection of the test's own. */
type SqliteFile = { prepare(sql: string): { all(): unknown[] }; close(): void };
const Database = createRequire(import.meta.url)('better-sqlite3') as new (file: string, options?: { readonly?: boolean }) => SqliteFile;

/** One answer line of a child. */
interface Answer {
  id?: number;
  ok?: Record<string, unknown>;
  error?: { name: string; code: string; message: string };
  phase?: string;
  ready?: boolean;
}

/** A child process of the proofs: one store on a pool of its own. */
class Proc {
  private next = 0;
  private readonly waiting = new Map<number, (answer: Answer) => void>();
  private readonly phases = new Map<string, () => void>();
  private readonly reached = new Set<string>();
  private readonly ready: Promise<void>;
  private exited = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    let markReady: () => void = () => undefined;
    this.ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      let answer: Answer;
      try {
        answer = JSON.parse(line) as Answer;
      } catch {
        return;
      }
      if (answer.ready) markReady();
      if (answer.phase !== undefined) {
        const go = this.phases.get(answer.phase);
        if (go) {
          this.phases.delete(answer.phase);
          go();
        } else {
          this.reached.add(answer.phase);
        }
      }
      if (answer.id !== undefined) {
        const settle = this.waiting.get(answer.id);
        this.waiting.delete(answer.id);
        settle?.(answer);
      }
    });
    child.on('exit', () => {
      this.exited = true;
      for (const settle of this.waiting.values()) settle({ error: { name: 'Error', code: 'EXITED', message: 'the process exited' } });
      this.waiting.clear();
    });
  }

  /** Sends one command, and resolves with its answer; rejects with the error the process answered. */
  async send(op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    await within(this.ready, 'the process to start');
    const id = ++this.next;
    const answered = new Promise<Answer>((resolve) => this.waiting.set(id, resolve));
    this.child.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`);
    const answer = await answered;
    if (answer.error) throw Object.assign(new Error(answer.error.message), { name: answer.error.name, code: answer.error.code });
    return answer.ok ?? {};
  }

  /** Resolves once the process says it reached the pause `name`. */
  phase(name: string): Promise<void> {
    if (this.reached.delete(name)) return Promise.resolve();
    return new Promise<void>((resolve) => this.phases.set(name, resolve));
  }

  /** Lets the command paused at `name` go on. */
  release(name: string): Promise<Record<string, unknown>> {
    return this.send('release', { pause: name });
  }

  /** Ends the process: its pipe is closed, and it is killed if it does not exit. */
  async stop(): Promise<void> {
    if (this.exited) return;
    const gone = new Promise<void>((resolve) => this.child.once('exit', () => resolve()));
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 5_000);
    await gone;
    clearTimeout(timer);
  }
}

/** `work`, failed with a message naming `what` when it has not settled in {@link STEP_MS}: a wait that would never end. */
async function within<T>(work: Promise<T>, what: string, ms = STEP_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The name of a new schema of this run's own, dropped once the cases have run. */
function newSchema(): string {
  const schema = `wiki_pg_${RUN}_${schemas.length}`;
  schemas.push(schema);
  return schema;
}

/** A new folder of this case's own, removed after it. */
function folder(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-postgres-'));
  dirs.push(dir);
  return dir;
}

/** A PostgreSQL adapter of the case's own, whose tables go in `schema`, on a pool of `max` connections. */
async function postgres(schema: string, max: number, url = POSTGRES_URL): Promise<StorageAdapter> {
  const adapter = createPostgresAdapter({
    connectionString: url,
    segment: schema,
    max,
    connectionTimeoutMillis: 5_000,
    typeParsers: { int8: 'number' },
  });
  await adapter.open();
  adapters.push(adapter);
  assertBackend(adapter, 'postgres');
  return adapter;
}

/** Starts a process on `schema` with a pool of `max` connections and the tombstone copy at `copyFile`. */
function start(schema: string, max: number, copyFile: string): Proc {
  const child = spawn(process.execPath, ['--import', 'tsx', FIXTURE], {
    env: {
      ...process.env,
      WIKI_PG_URL: POSTGRES_URL,
      WIKI_PG_SCHEMA: schema,
      WIKI_PG_MAX: String(max),
      WIKI_PG_COPY: copyFile,
      WIKI_PG_AGENT: AGENT,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  }) as unknown as ChildProcessWithoutNullStreams;
  const proc = new Proc(child);
  children.push(proc);
  return proc;
}

/** How many backends wait for a lock on the barrier table of `schema`, or on its table `table`. */
async function waitersOn(schema: string, table = 'agentos_memory_barrier'): Promise<number> {
  const row = await admin.get<{ n: number | string }>(
    `SELECT COUNT(*) AS n FROM pg_locks l
       JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace s ON s.oid = c.relnamespace
      WHERE c.relname = ? AND s.nspname = ? AND NOT l.granted`,
    [table, schema],
  );
  return Number(row?.n ?? 0);
}

/** Resolves once `count` backends wait for the barrier of `schema`, or for its table `table`. */
async function untilWaiters(schema: string, count: number, table = 'agentos_memory_barrier'): Promise<void> {
  const deadline = Date.now() + STEP_MS;
  for (;;) {
    if ((await waitersOn(schema, table)) >= count) return;
    if (Date.now() > deadline) throw new Error(`no backend waited for ${table} of ${schema}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Holds `table` of `schema` locked against every read, on a connection of the admin's own, until the returned
 * `release()`: a statement of a store that reaches the table waits for it there.
 */
async function lockTable(schema: string, table: string): Promise<{ release(): Promise<void> }> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let taken!: () => void;
  const locked = new Promise<void>((resolve) => {
    taken = resolve;
  });
  const holding = admin.transaction(async (trx) => {
    await trx.exec(`LOCK TABLE "${schema}".${table} IN ACCESS EXCLUSIVE MODE`);
    taken();
    await held;
  });
  const lock = {
    release: async () => {
      release();
      await holding;
    },
  };
  locks.push(lock);
  await within(Promise.race([locked, holding]), `the lock on ${table}`);
  return lock;
}

/** A memory store with a ledger on `adapter`, whose copy is `copy`; closed after the case, its adapter left open. */
async function storeOn(
  adapter: StorageAdapter,
  copy: StorageAdapter,
  brainId = AGENT,
  key: { current: string; previous?: string[] } = { current: 'k1' },
): Promise<Memory> {
  const memory = await Memory.createWithAdapter(adapter, {
    brainId,
    graph: false,
    selfImprove: false,
    forgotten: { copy, key },
    leaveAdapterOpen: true,
  });
  memories.push(memory);
  return memory;
}

/** The file of each tombstone copy a case opened, by its adapter. */
const copyFiles = new WeakMap<StorageAdapter, string>();

/** A tombstone copy on a SQLite file of the case's own. */
async function sqliteCopy(): Promise<StorageAdapter> {
  const file = path.join(folder(), 'forgotten.sqlite');
  const { adapter } = await openForgottenCopy(file);
  adapters.push(adapter);
  copyFiles.set(adapter, file);
  return adapter;
}

/** A second connection to the file of a tombstone copy the case opened, as a second handle of the store holds one. */
async function openCopyAgain(copy: StorageAdapter): Promise<StorageAdapter> {
  const { adapter } = await openForgottenCopy(copyFiles.get(copy)!);
  adapters.push(adapter);
  return adapter;
}

const NO_PAGES = { storeFor: () => ({ listPages: async () => [], deletePage: async () => undefined }) };

/** A learner's session row of alice's, in the namespace the learning cases use. */
const sessionRow = (sessionId: string): SessionRow => ({
  namespace: 'learning-1',
  agentKey: AGENT,
  sessionId,
  userId: 'alice',
  kind: 'learner',
  personaId: 'persona-1',
  conversationIds: [],
  brainIds: [],
  startedAt: '2026-01-01T00:00:00.000Z',
  version: 1,
});

/** Resolves once a backend waits for the advisory lock that orders the barrier's first making in `schema`. */
async function untilInstallWaits(schema: string): Promise<void> {
  const deadline = Date.now() + STEP_MS;
  for (;;) {
    const row = await admin.get<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted AND classid::bigint = 1634168691
          AND objid::bigint = (hashtext(?)::bigint & 4294967295)`,
      [schema],
    );
    if (Number(row?.n ?? 0) >= 1) return;
    if (Date.now() > deadline) throw new Error(`no backend waited to make the barrier of ${schema}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Whether the barrier table is made in `schema`, read on the admin's connection. */
async function barrierMade(schema: string): Promise<boolean> {
  const row = await admin.get<{ made: boolean }>('SELECT to_regclass(?) IS NOT NULL AS made', [`"${schema}".agentos_memory_barrier`]);
  return row?.made === true;
}

/** One guarded write of a trace under the subject's conversation key. */
function write(memory: Memory, subject: SuppressionSubject, text: string) {
  return guardedWrite(
    memory.forgotten!,
    subject,
    () => memory.remember(text, { type: 'episodic', scope: 'conversation', scopeId: conversationScopeKey(AGENT, subject), metadata: { subject } }),
    async (trace) => {
      await memory.deleteTraces([trace.id]);
    },
  );
}

/** A compiled page's text, listing `sources` in its front matter, with `marker` as its body. */
function pageText(marker: string, sources: readonly string[]): string {
  return `---\ntype: entity\nsummary: ''\nupdated: ''\nsources:\n${sources.map((id) => `  - '${id}'`).join('\n')}\n---\n${marker}\n`;
}

const RUNS = PASS === 'postgres';

describe.skipIf(!RUNS)('per-user wiki memory on PostgreSQL', () => {
  beforeAll(async () => {
    assertPassReady();
    if (!COPY_CLUSTER_URL) throw new Error('the postgres pass needs AGENTOS_TEST_POSTGRES_COPY_URL');
    admin = createPostgresAdapter({ connectionString: POSTGRES_URL, max: 2 });
    await admin.open();
  });

  afterEach(async () => {
    while (locks.length) await locks.pop()!.release().catch(() => undefined);
    while (children.length) await children.pop()!.stop().catch(() => undefined);
    while (memories.length) await memories.pop()!.close().catch(() => undefined);
    while (adapters.length) await adapters.pop()!.close().catch(() => undefined);
    while (pools.length) await pools.pop()!.end().catch(() => undefined);
    while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  afterAll(async () => {
    for (const schema of schemas) await admin.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    for (const database of databases) await admin.exec(`DROP DATABASE IF EXISTS "${database}"`).catch(() => undefined);
    await admin.close();
    if (COPY_CLUSTER_URL) {
      const other = createPostgresAdapter({ connectionString: COPY_CLUSTER_URL, max: 1 });
      await other.open();
      for (const schema of schemas) await other.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await other.close();
    }
  });

  describe.each([1, 10])('two processes, each on a pool of %i', (max) => {
    it(gateTitle('B6', "a second process refuses a write for a person the first forgot, and writes another person's", 'postgres'), async () => {
      const schema = newSchema();
      const copyFile = path.join(folder(), 'forgotten.sqlite');
      const first = start(schema, max, copyFile);
      expect((await within(first.send('open', { key: { current: 'k1' } }), 'the first open')).kind).toContain('postgres');
      const second = start(schema, max, copyFile);
      await within(second.send('open', { key: { current: 'k1' } }), 'the second open');

      expect(await within(first.send('remember', { subject: ALICE, text: 'LARK-7' }), "alice's write")).toEqual({ status: 'written' });
      expect(await within(second.send('remember', { subject: BOB, text: 'WREN-2' }), "bob's write")).toEqual({ status: 'written' });
      expect(await within(first.send('forget', { subject: ALICE }), 'the deletion')).toEqual({ complete: true, written: true });

      // The process that did not delete her reads the tombstone after its lock, and writes nothing of hers.
      expect(await within(second.send('remember', { subject: ALICE, text: 'LARK-8' }), 'the refused write')).toEqual({ status: 'refused' });
      expect(await within(second.send('count', { subject: ALICE }), "alice's count")).toEqual({ rows: 0 });
      expect(await within(second.send('remember', { subject: BOB, text: 'WREN-3' }), "bob's second write")).toEqual({ status: 'written' });
      expect(await within(first.send('count', { subject: BOB }), "bob's count")).toEqual({ rows: 2 });
    });

    it(gateTitle('B6', 'a write that holds the barrier when a deletion starts in another process is erased by it', 'postgres'), async () => {
      const schema = newSchema();
      const copyFile = path.join(folder(), 'forgotten.sqlite');
      const writer = start(schema, max, copyFile);
      await within(writer.send('open', { key: { current: 'k1' } }), 'the writer to open');
      const deleter = start(schema, max, copyFile);
      await within(deleter.send('open', { key: { current: 'k1' } }), 'the deleter to open');

      // The write has its lock and has read no tombstone: it is in flight.
      const writing = writer.send('remember', { subject: ALICE, text: 'LARK-7', pause: 'in-flight' });
      await within(writer.phase('in-flight'), 'the write to hold the barrier');
      const deleting = deleter.send('forget', { subject: ALICE });
      // The deletion waits in PostgreSQL for the write's transaction.
      await within(untilWaiters(schema, 1), 'the deletion to wait for the barrier');
      await writer.release('in-flight');

      expect(await within(writing, 'the write')).toEqual({ status: 'written' });
      expect(await within(deleting, 'the deletion')).toEqual({ complete: true, written: true });
      expect(await within(deleter.send('count', { subject: ALICE }), "alice's count")).toEqual({ rows: 0 });
      expect(await within(writer.send('remember', { subject: ALICE, text: 'LARK-8' }), 'a later write')).toEqual({ status: 'refused' });
    });

    it(gateTitle('B6', 'a write queued behind a deletion in another process is refused once the deletion commits', 'postgres'), async () => {
      const schema = newSchema();
      const copyFile = path.join(folder(), 'forgotten.sqlite');
      const deleter = start(schema, max, copyFile);
      await within(deleter.send('open', { key: { current: 'k1' } }), 'the deleter to open');
      const writer = start(schema, max, copyFile);
      await within(writer.send('open', { key: { current: 'k1' } }), 'the writer to open');
      expect(await within(writer.send('remember', { subject: ALICE, text: 'LARK-7' }), 'the first write')).toEqual({ status: 'written' });

      // The deletion holds the barrier alone, its tombstone written and its erase not yet run.
      const deleting = deleter.send('tombstone', { subject: ALICE, pause: 'tombstone-written' });
      await within(deleter.phase('tombstone-written'), 'the deletion to hold the barrier');
      const writing = writer.send('remember', { subject: ALICE, text: 'LARK-8' });
      await within(untilWaiters(schema, 1), 'the write to wait for the barrier');
      await deleter.release('tombstone-written');

      expect(await within(deleting, 'the deletion')).toEqual({ complete: true });
      expect(await within(writing, 'the queued write')).toEqual({ status: 'refused' });
      expect(await within(writer.send('count', { subject: ALICE }), "alice's count")).toEqual({ rows: 0 });
    });
  });

  it(gateTitle('B6', 'a process without a tombstone key another process wrote with refuses every write, and its reapply needs the key', 'postgres'), async () => {
    const schema = newSchema();
    const copyFile = path.join(folder(), 'forgotten.sqlite');
    const old = start(schema, 1, copyFile);
    await within(old.send('open', { key: { current: 'k1' } }), 'the old process to open');
    expect(await within(old.send('remember', { subject: BOB, text: 'WREN-2' }), "bob's write")).toEqual({ status: 'written' });
    const rotated = start(schema, 1, copyFile);
    await within(rotated.send('open', { key: { current: 'k2', previous: ['k1'] } }), 'the rotated process to open');
    expect(await within(rotated.send('forget', { subject: ALICE }), 'the deletion')).toEqual({ complete: true, written: true });

    // The old process cannot tell whom the new key's tombstones cover: nobody's memory is written through it.
    expect(await within(old.send('suppression', { subject: BOB }), 'the old read')).toEqual({ answer: 'unknown' });
    expect(await within(old.send('remember', { subject: BOB, text: 'WREN-3' }), "bob's refused write")).toEqual({ status: 'refused' });
    expect(await within(old.send('remember', { subject: ALICE, text: 'LARK-7' }), "alice's refused write")).toEqual({ status: 'refused' });
    await expect(within(old.send('reapply'), 'the old reapply')).rejects.toMatchObject({ code: 'KEY_REQUIRED' });
    // It deleted nothing of anyone, and the process that holds both keys still writes for another person.
    expect(await within(rotated.send('count', { subject: BOB }), "bob's count")).toEqual({ rows: 1 });
    expect(await within(rotated.send('suppression', { subject: BOB }), 'the rotated read')).toEqual({ answer: 'clear' });
    expect(await within(rotated.send('remember', { subject: BOB, text: 'WREN-4' }), "bob's write with both keys")).toEqual({ status: 'written' });
  });

  it(gateTitle('B6', 'two processes that make the barrier table at the same moment both open, and one row exists', 'postgres'), async () => {
    const schema = newSchema();
    const copyFile = path.join(folder(), 'forgotten.sqlite');
    // A store with a ledger and no barrier table, as one made before the barrier existed.
    const seed = start(schema, 1, copyFile);
    await within(seed.send('open', { key: { current: 'k1' } }), 'the seeding open');
    await within(seed.send('close'), 'the seeding close');
    await seed.stop();
    await admin.exec(`DROP TABLE "${schema}".agentos_memory_barrier`);

    const one = start(schema, 1, copyFile);
    const two = start(schema, 1, copyFile);
    await within(Promise.all([one.send('open', { key: { current: 'k1' } }), two.send('open', { key: { current: 'k1' } })]), 'both opens');
    const rows = await admin.all<{ id: number }>(`SELECT id FROM "${schema}".agentos_memory_barrier`);
    expect(rows.map((row) => Number(row.id))).toEqual([1]);
    expect(await within(one.send('remember', { subject: BOB, text: 'WREN-2' }), 'a write after both opens')).toEqual({ status: 'written' });
  });

  it(gateTitle('B6', 'a store on one connection opens, writes, reapplies an empty ledger, closes and opens again', 'postgres'), async () => {
    const schema = newSchema();
    const adapter = await postgres(schema, 1);
    const copy = await sqliteCopy();
    const memory = await within(storeOn(adapter, copy), 'the open on one connection');
    expect((await within(write(memory, BOB, 'WREN-2'), 'the write')).status).toBe('written');
    // A host that never forgot anyone: the reapply every open runs holds the barrier and one connection, no second.
    expect(await within(reapplyTombstones({ memory, agentId: AGENT, wiki: NO_PAGES }), 'the reapply')).toHaveLength(0);
    memories.splice(memories.indexOf(memory), 1);
    await memory.close();

    const again = await within(storeOn(adapter, copy), 'the second open');
    expect((await within(again.forgotten!.markForgotten(ALICE), 'the tombstone')).written).toBe(true);
    expect((await within(write(again, ALICE, 'LARK-7'), 'the refused write')).status).toBe('refused');
    expect((await within(write(again, BOB, 'WREN-3'), "bob's write")).status).toBe('written');
    // The reapply of a ledger that holds a tombstone, on the one connection.
    await within(reapplyTombstones({ memory: again, agentId: AGENT, wiki: NO_PAGES }), 'the reapply of a held tombstone');
    const rows = await adapter.all<{ content: string }>('SELECT content FROM memory_traces WHERE brain_id = ?', [AGENT]);
    expect(rows.map((row) => row.content).sort()).toEqual(['WREN-2', 'WREN-3']);
  });

  it(gateTitle('B6', 'three stores open at once on a pool of three, through one adapter and through three adapters over one pool', 'postgres'), async () => {
    const copy = await sqliteCopy();
    const shared = await postgres(newSchema(), 3);
    const opened = await within(
      Promise.all(['a', 'b', 'c'].map((id) => storeOn(shared, copy, `brain-${id}`))),
      'three opens on one adapter',
    );
    expect(opened).toHaveLength(3);

    // Three adapter objects over one pool the host made: each open holds one of its three connections, never two.
    const schema = newSchema();
    await admin.exec(`CREATE SCHEMA "${schema}"`);
    const pool = new Pool({ connectionString: POSTGRES_URL, max: 3, connectionTimeoutMillis: 5_000, options: `-c search_path=${schema}` });
    pools.push(pool);
    const otherCopy = await sqliteCopy();
    const wrappers = await Promise.all(
      [0, 1, 2].map(async () => {
        const adapter = createPostgresAdapter({ pool } as unknown as Parameters<typeof createPostgresAdapter>[0]);
        await adapter.open();
        adapters.push(adapter);
        return adapter;
      }),
    );
    const ledgers = await within(
      Promise.all(wrappers.map((primary) => ForgottenLedger.open({ primary, copy: otherCopy, key: { current: 'k1' } }))),
      'three opens over one pool',
    );
    expect(new Set(await Promise.all(ledgers.map(async (ledger) => (await ledger.readState()).identity))).size).toBe(1);
  });

  it(gateTitle('B6', "a writer queued behind an exclusive holder on a pool of two is refused once the holder's ledger step commits", 'postgres'), async () => {
    const schema = newSchema();
    const adapter = await postgres(schema, 2);
    const memory = await storeOn(adapter, await sqliteCopy());
    const ledger = memory.forgotten!;
    let go: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      go = resolve;
    });
    let held: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    // The holder has the barrier alone and one of the two connections, and has not run its ledger step yet.
    const holder = ledger.exclusively(async () => {
      held();
      await released;
      return ledger.markForgotten(ALICE);
    });
    await within(holding, 'the holder to take the barrier');
    // The writer takes the other connection and waits in PostgreSQL for the barrier.
    const writer = write(memory, ALICE, 'LARK-7');
    await within(untilWaiters(schema, 1), 'the writer to wait for the barrier');
    go();
    // The holder's tombstone runs in its own transaction: it needs no third connection, and the pool has none.
    expect((await within(holder, 'the holder')).written).toBe(true);
    expect((await within(writer, 'the queued writer')).status).toBe('refused');
    expect(await adapter.all('SELECT id FROM memory_traces WHERE brain_id = ?', [AGENT])).toEqual([]);
  });

  /**
   * Runs `work` on an adapter of a role of its own, in a schema that role owns, beside another Brain table family
   * (`y_`) another role made there, which the role may not read; then drops the schema and the role. Each Memory the
   * work opens on the adapter is closed first.
   */
  async function besideUnreadableFamily(
    tag: string,
    work: (narrow: StorageAdapter, grantRead: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    const schema = newSchema();
    const role = `wiki_pg_${tag}_${RUN}`;
    const database = (await admin.get<{ name: string }>('SELECT current_database() AS name'))!.name;
    await admin.exec(`CREATE ROLE "${role}" LOGIN PASSWORD 'wiki-family'`);
    let narrow: StorageAdapter | undefined;
    const opened = memories.length;
    try {
      await admin.exec(`GRANT CREATE ON DATABASE "${database}" TO "${role}"`);
      await admin.exec(`CREATE SCHEMA "${schema}" AUTHORIZATION "${role}"`);
      // Another Brain table family in the store's schema, made by another role: the store's role may not read it.
      await admin.exec(`CREATE TABLE "${schema}".y_brain_meta (brain_id TEXT, key TEXT, value TEXT)`);
      await admin.exec(
        `CREATE TABLE "${schema}".y_memory_traces (brain_id TEXT, id TEXT, type TEXT, scope TEXT, scope_id TEXT, content TEXT, created_at BIGINT)`,
      );
      const url = new URL(POSTGRES_URL);
      url.username = role;
      url.password = 'wiki-family';
      narrow = createPostgresAdapter({
        connectionString: url.href,
        segment: schema,
        max: 2,
        connectionTimeoutMillis: 5_000,
        typeParsers: { int8: 'number' },
      });
      await narrow.open();
      assertBackend(narrow, 'postgres');
      expect((await narrow.get<{ ok: boolean }>(`SELECT has_table_privilege('"${schema}".y_brain_meta', 'SELECT') AS ok`))?.ok).toBe(false);
      await work(narrow, async () => {
        await admin.exec(`GRANT SELECT ON "${schema}".y_brain_meta, "${schema}".y_memory_traces TO "${role}"`);
      });
    } finally {
      for (const memory of memories.splice(opened)) await memory.close().catch(() => undefined);
      await narrow?.close().catch(() => undefined);
      await admin.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.exec(`DROP OWNED BY "${role}"`).catch(() => undefined);
      await admin.exec(`DROP ROLE IF EXISTS "${role}"`);
    }
  }

  it(gateTitle('B6', "a deletion names a Brain table family the store's role may not read as not reached, and is incomplete", 'postgres'), async () => {
    await besideUnreadableFamily('family', async (narrow, grantRead) => {
      const memory = await storeOn(narrow, await sqliteCopy());
      expect((await within(write(memory, ALICE, 'LARK-7'), "alice's write")).status).toBe('written');

      const report = await within(forgetUserMemory({ memory, wiki: NO_PAGES, subject: ALICE, agentId: AGENT }), 'the deletion');
      expect(report.stores).toContainEqual({ store: 'Brain tables "y_"', reached: false, reason: expect.any(String) });
      expect(report.parts.find(({ part }) => part === 'store')?.reached).toBe(false);
      expect(report.complete).toBe(false);
      // The store's own rows of alice are deleted all the same.
      expect(await narrow.all('SELECT id FROM memory_traces WHERE brain_id = ?', [AGENT])).toEqual([]);

      // Once the role may read the family, the deletion made again names it no more.
      await grantRead();
      const again = await within(forgetUserMemory({ memory, wiki: NO_PAGES, subject: ALICE, agentId: AGENT }), 'the deletion made again');
      expect(again.stores.filter(({ store }) => store.startsWith('Brain tables'))).toEqual([]);
      expect(again.complete).toBe(true);
    });
  });

  it(gateTitle('B6', "a re-application beside a Brain table family the store's role may not read names it as not reached and never fails, and the store opens again", 'postgres'), async () => {
    await besideUnreadableFamily('replay', async (narrow) => {
      const copy = await sqliteCopy();
      const memory = await storeOn(narrow, copy);
      expect((await within(write(memory, ALICE, 'LARK-7'), "alice's write")).status).toBe('written');
      expect((await within(write(memory, BOB, 'WREN-2'), "bob's write")).status).toBe('written');
      // A deletion that stopped once its tombstone was written: the ledger names alice and the store still holds her row.
      expect((await within(memory.forgotten!.markForgotten(ALICE), 'the tombstone')).written).toBe(true);

      const reports = await within(reapplyTombstones({ memory, agentId: AGENT, wiki: NO_PAGES }), 'the re-application');
      expect(reports).toHaveLength(1);
      expect(reports[0]!.stores).toContainEqual({ store: 'Brain tables "y_"', reached: false, reason: expect.any(String) });
      expect(reports[0]!.parts.find(({ part }) => part === 'store')?.reached).toBe(false);
      expect(reports[0]!.complete).toBe(false);
      const left = await narrow.all<{ content: string }>('SELECT content FROM memory_traces WHERE brain_id = ?', [AGENT]);
      expect(left.map((row) => row.content)).toEqual(['WREN-2']);
      memories.splice(memories.indexOf(memory), 1);
      await memory.close();

      // The store opens again beside the family with the ledger that holds alice's tombstone. A re-application with no
      // subject left to delete returns no report and does not fail; alice's write is refused and bob's goes on.
      const again = await within(storeOn(narrow, copy), 'the open beside the family');
      expect(await within(reapplyTombstones({ memory: again, agentId: AGENT, wiki: NO_PAGES }), 'the re-application at open')).toHaveLength(0);
      expect((await within(write(again, ALICE, 'LARK-8'), "alice's write after the open")).status).toBe('refused');
      expect((await within(write(again, BOB, 'WREN-3'), "bob's write after the open")).status).toBe('written');
    });
  });

  it(gateTitle('B6', "a deletion erases the person from every other Brain in the store's schema and names each, and a re-application erases what a restore brought back there", 'postgres'), async () => {
    const schema = newSchema();
    const adapter = await postgres(schema, 3);
    const copy = await sqliteCopy();
    const memory = await storeOn(adapter, copy);
    const other = await storeOn(adapter, copy, 'other-brain');
    expect((await within(write(memory, ALICE, 'LARK-7'), "alice's write")).status).toBe('written');
    expect((await within(write(other, ALICE, 'BEES-2'), "alice's write in the other Brain")).status).toBe('written');
    expect((await within(write(other, BOB, 'GOATS-3'), "bob's write in the other Brain")).status).toBe('written');
    const contents = async (brainId: string): Promise<string[]> =>
      (await adapter.all<{ content: string }>('SELECT content FROM memory_traces WHERE brain_id = ? ORDER BY content', [brainId])).map((row) => row.content);
    const ledger = memory.forgotten!;
    const { form, written } = await within(ledger.markForgotten(ALICE), 'the tombstone');

    const swept = await within(
      eraseFromOtherBrains({ memory, ledger, agentId: AGENT, subjects: [{ subject: ALICE, tombstone: { form, written } }] }),
      'the sweep',
    );
    expect(swept).toEqual({
      stores: [{ store: 'Brain other-brain', reached: true, deleted: expect.any(Number) }],
      pages: { deleted: 0, failed: [] },
      incomplete: false,
    });
    expect(await contents('other-brain')).toEqual(['GOATS-3']);

    // A restore brings alice's row back into the other Brain: a re-application erases it there again, and leaves bob's.
    await adapter.run(
      `INSERT INTO memory_traces
         (brain_id, id, type, scope, content, embedding, strength, created_at,
          last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id)
       VALUES (?, ?, 'episodic', 'conversation', ?, NULL, 1.0, ?, NULL, 0, '[]', '{}', '{}', 0, ?)`,
      ['other-brain', 'restored-1', 'BEES-2', Date.now(), conversationScopeKey(AGENT, ALICE)],
    );
    expect(await contents('other-brain')).toEqual(['BEES-2', 'GOATS-3']);
    // Recorded by its id as well, as a page that could not be deleted leaves one: her erase takes the row, and no step
    // counts as skipped for it.
    await within(ledger.markTracesDeleted(['restored-1']), 'the marker');
    const warn = vi.fn();
    setLogger({ debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn(), child() { return this; } });
    let reports: Awaited<ReturnType<typeof reapplyInOtherBrains>>;
    try {
      reports = await within(reapplyInOtherBrains({ memory, ledger, agentId: AGENT }), 'the re-application in the other Brain');
    } finally {
      resetLoggerFactory();
    }
    expect(warn.mock.calls.filter((call) => JSON.stringify(call).includes('deletion_step_skipped'))).toEqual([]);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.stores[0]).toEqual({ store: 'Brain other-brain', reached: true, deleted: expect.any(Number) });
    expect(await contents('other-brain')).toEqual(['GOATS-3']);
  });

  it(gateTitle('B6', "a learning store's own write on a database a memory store's barrier guards waits for an exclusive holder, and its read does not", 'postgres'), async () => {
    const schema = newSchema();
    const adapter = await postgres(schema, 3);
    const memory = await storeOn(adapter, await sqliteCopy());
    const ledger = memory.forgotten!;
    const learning = new SqlLearningStore({ adapter });
    // The store's first holder makes the barrier; the learning store's first read makes its tables.
    await within(ledger.exclusively(async () => undefined), 'the first holder');
    expect(await learning.sessionRowsOf('learning-1', 'alice')).toEqual([]);
    let go: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      go = resolve;
    });
    let held: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    // A deletion's holder has the barrier alone.
    const holder = ledger.exclusively(async () => {
      held();
      await released;
    });
    let put: Promise<unknown> | undefined;
    try {
      await within(holding, 'the holder to take the barrier');
      // The learning store's write waits in PostgreSQL for the barrier; its read runs beside the holder.
      put = learning.putSessionRow(sessionRow('session-LARK-7'));
      await within(untilWaiters(schema, 1), 'the learning write to wait for the barrier');
      expect(await within(learning.sessionRowsOf('learning-1', 'alice'), 'a learning read beside the holder')).toEqual([]);
      go();
      await within(holder, 'the holder');
      await within(put, 'the learning write');
    } finally {
      // A failed step still ends the holder's transaction and the write's, before the adapters close.
      go();
      await Promise.allSettled([holder, put]);
    }
    expect((await learning.sessionRowsOf('learning-1', 'alice')).map((row) => row.sessionId)).toEqual(['session-LARK-7']);
  });

  it(gateTitle('B6', 'the barrier is first made once a learning write that began without it has committed, and a database only a learning store uses gets none', 'postgres'), async () => {
    const schema = newSchema();
    const adapter = await postgres(schema, 3);
    const learning = new SqlLearningStore({ adapter });
    // Only a learning store uses the database: its writes and reads run, and no barrier is made.
    await within(learning.putSessionRow(sessionRow('session-WREN-1')), 'a learning write');
    expect((await learning.sessionRowsOf('learning-1', 'alice')).map((row) => row.sessionId)).toEqual(['session-WREN-1']);
    expect(await barrierMade(schema)).toBe(false);
    let go: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      go = resolve;
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    // A learning write holds its transaction open, with no barrier made.
    const writing = inContentTransaction(learning, async (tx) => {
      await tx.putSessionRow(sessionRow('session-WREN-2'));
      entered();
      await released;
    });
    let first: Promise<string> | undefined;
    try {
      await within(inside, 'the learning write to begin');
      // A memory store's first holder makes the barrier: the making waits for the learning write's advisory lock.
      first = withBarrier(routedAdapter(adapter), 'exclusive', async () => 'ran');
      await within(untilInstallWaits(schema), 'the barrier to wait for the learning write');
      expect(await barrierMade(schema)).toBe(false);
      go();
      await within(writing, 'the learning write');
      expect(await within(first, 'the first holder')).toBe('ran');
    } finally {
      // A failed step still ends the learning write's transaction and the holder's, before the adapters close.
      go();
      await Promise.allSettled([writing, first]);
    }
    expect(await barrierMade(schema)).toBe(true);
    const rows = (await learning.sessionRowsOf('learning-1', 'alice')).map((row) => row.sessionId);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining(['session-WREN-1', 'session-WREN-2']));
  });

  it(gateTitle('B6', "a host's learning-store transaction holds the barrier alone: a deletion started while it runs waits, then erases what it wrote, and neither is a deadlock victim", 'postgres'), async () => {
    const schema = newSchema();
    const adapter = await postgres(schema, 3);
    const memory = await storeOn(adapter, await sqliteCopy());
    const ledger = memory.forgotten!;
    const learning = new SqlLearningStore({ adapter });
    // The store's first holder makes the barrier; the learning store's first read makes its tables.
    await within(ledger.exclusively(async () => undefined), 'the first holder');
    expect(await learning.sessionRowsOf('learning-1', 'alice')).toEqual([]);
    let go: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      go = resolve;
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    // The host's own transaction writes a learning row of alice's and deletes another person's rows, pauses, then
    // writes a tombstone row: what it writes is the host's, so it runs alone.
    const host = learning.transaction(async (tx) => {
      await tx.putSessionRow(sessionRow('session-HERON-4'));
      await tx.deleteUserRows('learning-1', 'carol');
      entered();
      await released;
      await tx.insertForgotten('host-tombstone-HERON-4', '2026-01-01T00:00:00.000Z');
      return 'committed';
    });
    let deleting: Promise<Awaited<ReturnType<typeof forgetUserMemory>>> | undefined;
    let deleted = false;
    try {
      await within(inside, 'the host transaction to write');
      // alice's deletion starts while the host's transaction runs: its tombstone waits in PostgreSQL for the barrier.
      deleting = forgetUserMemory({
        memory,
        wiki: NO_PAGES,
        subject: ALICE,
        agentId: AGENT,
        extraStores: async () => {
          const rows = await learning.deleteUserRows('learning-1', 'alice');
          return [{ store: 'learning store', reached: true, deleted: Object.values(rows).reduce((sum, n) => sum + n, 0) }];
        },
      });
      void deleting.then(
        () => {
          deleted = true;
        },
        () => undefined,
      );
      await within(untilWaiters(schema, 1), 'the deletion to wait for the barrier');
      expect(deleted).toBe(false);
      go();
      expect(await within(host, 'the host transaction')).toBe('committed');
      const report = await within(deleting, 'the deletion');
      expect(report.tombstone.written).toBe(true);
      expect(report.stores).toContainEqual({ store: 'learning store', reached: true, deleted: 1 });
    } finally {
      // A failed step still ends the host's transaction and the deletion's, before the adapters close.
      go();
      await Promise.allSettled([host, deleting]);
    }
    // The learning row the host wrote for alice does not survive her deletion; the host's tombstone row stays.
    expect(await learning.sessionRowsOf('learning-1', 'alice')).toEqual([]);
    expect(await learning.isForgotten('host-tombstone-HERON-4')).toBe(true);
  });

  it(gateTitle('B6', "a host's learning-store transaction called inside a guarded write is refused before its function runs, and on one connection it runs outside one and inside a deletion", 'postgres'), async () => {
    const schema = newSchema();
    const adapter = await postgres(schema, 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    const ledger = memory.forgotten!;
    const learning = new SqlLearningStore({ adapter });
    await within(ledger.exclusively(async () => undefined), 'the first holder');
    expect(await learning.sessionRowsOf('learning-1', 'alice')).toEqual([]);
    const ran = vi.fn();
    let refused: unknown;
    const written = await within(
      guardedWrite(
        ledger,
        BOB,
        async () => {
          // A transaction that holds the barrier alone, asked for by work that holds it shared, would wait on itself.
          refused = await learning
            .transaction(async (tx) => {
              ran();
              await tx.putSessionRow(sessionRow('session-KITE-1'));
            })
            .then(
              () => undefined,
              (error: unknown) => error,
            );
          return memory.remember('KITE-1', { type: 'episodic', scope: 'conversation', scopeId: conversationScopeKey(AGENT, BOB), metadata: { subject: BOB } });
        },
        async (trace) => {
          await memory.deleteTraces([trace.id]);
        },
      ),
      'the guarded write',
    );
    expect(written.status).toBe('written');
    expect(refused).toBeInstanceOf(LearningTransactionError);
    expect(refused).toMatchObject({ name: 'LearningTransactionError', code: 'TRANSACTION_IN_SHARED_WORK' });
    expect(ran).not.toHaveBeenCalled();
    // Outside shared work the same call runs, holding the barrier alone on the pool's one connection.
    await within(
      learning.transaction(async (tx) => tx.putSessionRow(sessionRow('session-KITE-2'))),
      'the host transaction outside shared work',
    );
    // Inside a deletion's holder it runs on that holder's transaction.
    await within(
      ledger.exclusively(() => learning.transaction(async (tx) => tx.putSessionRow(sessionRow('session-KITE-3')))),
      'the host transaction inside an exclusive holder',
    );
    expect((await learning.sessionRowsOf('learning-1', 'alice')).map((row) => row.sessionId).sort()).toEqual(['session-KITE-2', 'session-KITE-3']);
  });

  it(gateTitle('B6', "a host's learning-store transaction inside a guarded write on one connection is refused at once while the store's first use waits for that connection", 'postgres'), async () => {
    const schema = newSchema();
    const adapter = await postgres(schema, 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    const ledger = memory.forgotten!;
    await within(ledger.exclusively(async () => undefined), 'the first holder');
    // A store whose tables this store has not made yet: its first use makes them on the pool.
    const learning = new SqlLearningStore({ adapter });
    let go: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      go = resolve;
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const ran = vi.fn();
    const writing = guardedWrite(
      ledger,
      BOB,
      async () => {
        entered();
        await released;
        return learning
          .transaction(async () => {
            ran();
          })
          .then(
            () => undefined,
            (error: unknown) => error,
          );
      },
      async () => undefined,
    );
    let firstUse: Promise<SessionRow[]> | undefined;
    try {
      await within(inside, 'the guarded write to begin');
      // The store's first use, outside the write, waits for the pool's one connection, which the write holds.
      firstUse = learning.sessionRowsOf('learning-1', 'alice');
      go();
      const written = await within(writing, 'the guarded write');
      expect(written.status).toBe('written');
      const refused = written.status === 'written' ? written.result : undefined;
      expect(refused).toBeInstanceOf(LearningTransactionError);
      expect(refused).toMatchObject({ code: 'TRANSACTION_IN_SHARED_WORK' });
      expect(ran).not.toHaveBeenCalled();
      expect(await within(firstUse, "the store's first use")).toEqual([]);
    } finally {
      // A failed step still ends the write's transaction, before the adapters close.
      go();
      await Promise.allSettled([writing, firstUse]);
    }
  });

  it(gateTitle('B6', 'a holder that fails leaves nothing of a statement that was queued behind the one that failed', 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 2);
    await adapter.exec('CREATE TABLE queued_probe (n INTEGER PRIMARY KEY)');
    const barrier = writeBarrierFor({ key: 'probe', adapter });
    // Two statements sent together: the first fails, and the second is still queued behind it when the work rejects.
    await expect(
      barrier.shared((db) =>
        Promise.all([db.run('INSERT INTO no_such_table (n) VALUES (1)'), db.run('INSERT INTO queued_probe (n) VALUES (1)')]),
      ),
    ).rejects.toThrow();
    // The queued insert ran in the transaction that rolled back, or not at all: never afterwards, on the pool.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(await adapter.all('SELECT n FROM queued_probe')).toEqual([]);
    // The barrier and the pool are free again.
    await within(barrier.shared((db) => db.run('INSERT INTO queued_probe (n) VALUES (2)')), 'a holder after the failed one');
    expect((await adapter.all<{ n: number }>('SELECT n FROM queued_probe')).map((row) => Number(row.n))).toEqual([2]);
  });

  it(gateTitle('B6', "a statement a transaction sends while a transaction inside it is open waits for that one, and is not rolled back with it", 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    await adapter.exec('CREATE TABLE nested_probe (n INTEGER PRIMARY KEY)');
    const barrier = writeBarrierFor({ key: 'probe', adapter });
    await within(
      barrier.shared((db) =>
        db.transaction(async (parent) => {
          let opened: () => void = () => undefined;
          const isOpen = new Promise<void>((resolve) => {
            opened = resolve;
          });
          let go: () => void = () => undefined;
          const proceed = new Promise<void>((resolve) => {
            go = resolve;
          });
          const child = parent.transaction(async (inner) => {
            await inner.run('INSERT INTO nested_probe (n) VALUES (10)');
            opened();
            await proceed;
            throw new Error('the inner transaction failed');
          });
          await isOpen;
          // Sent by the outer transaction while the inner one is open: it runs once the inner one has ended.
          const sent = parent.run('INSERT INTO nested_probe (n) VALUES (20)');
          go();
          await expect(child).rejects.toThrow('the inner transaction failed');
          await sent;
        }),
      ),
      'the holder with a nested transaction',
    );
    expect((await adapter.all<{ n: number }>('SELECT n FROM nested_probe')).map((row) => Number(row.n))).toEqual([20]);
  });

  it(gateTitle('B6', 'a statement a transaction inside a holder sends after it has ended is refused, and not run in the holder', 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    await adapter.exec('CREATE TABLE late_probe (n INTEGER PRIMARY KEY)');
    const barrier = writeBarrierFor({ key: 'probe', adapter });
    let late: Promise<unknown> = Promise.resolve();
    await within(
      barrier.shared(async (db) => {
        await db.transaction(async (inner) => {
          // Work the transaction starts and does not wait for: it sends a statement once the transaction has ended.
          late = new Promise((resolve) => setTimeout(resolve, 50)).then(() => inner.run('INSERT INTO late_probe (n) VALUES (1)'));
          late.catch(() => undefined);
        });
        // The holder stays open past that statement, and writes once more.
        await new Promise((resolve) => setTimeout(resolve, 200));
        await db.run('INSERT INTO late_probe (n) VALUES (2)');
      }),
      'the holder',
    );
    await expect(late).rejects.toThrow(/has ended/);
    expect((await adapter.all<{ n: number }>('SELECT n FROM late_probe')).map((row) => Number(row.n))).toEqual([2]);
  });

  it(gateTitle('B6', 'inside an exclusive holder an export is refused, and a joined guarded write that throws leaves nothing while the holder keeps its own write', 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    const ledger = memory.forgotten!;
    const key = conversationScopeKey(AGENT, BOB);
    await within(
      ledger.exclusively(async () => {
        await expect(memory.exportToString()).rejects.toThrow(/outside a holder/);
        expect((await write(memory, BOB, 'KEPT-1')).status).toBe('written');
        // A filing that throws after its trace is inserted, as a correction's filing whose last step fails.
        await expect(
          guardedWrite(
            ledger,
            BOB,
            async () => {
              await memory.remember('ROLLED-1', { type: 'episodic', scope: 'conversation', scopeId: key, metadata: { subject: BOB } });
              throw new Error('the filing failed');
            },
            async () => undefined,
          ),
        ).rejects.toThrow('the filing failed');
      }),
      'the exclusive holder',
    );
    const rows = await adapter.all<{ content: string }>('SELECT content FROM memory_traces WHERE brain_id = ?', [AGENT]);
    expect(rows.map((row) => row.content)).toEqual(['KEPT-1']);
    // Outside any holder the export runs.
    expect(await within(memory.exportToString(), 'the export after the holder')).toContain('KEPT-1');
  });

  it(gateTitle('B6', 'a consistent read inside a holder of the barrier is refused at read committed and runs in an export at repeatable read', 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    await write(memory, BOB, 'KEPT-2');
    const brain = (memory as unknown as { _brain: { readConsistently<T>(read: (source: StorageAdapter) => Promise<T>): Promise<T> } })._brain;
    let read = false;
    const traces = async (source: StorageAdapter) => {
      read = true;
      return source.all<{ content: string }>('SELECT content FROM memory_traces WHERE brain_id = ?', [AGENT]);
    };
    // A guarded write holds the barrier shared, at read committed: the read is refused before it runs.
    await expect(
      within(guardedWrite(memory.forgotten!, BOB, () => brain.readConsistently(traces), async () => undefined), 'the guarded write'),
    ).rejects.toThrow(/REPEATABLE READ/);
    expect(read).toBe(false);
    // An export's holder reads at repeatable read: its read runs in that holder's transaction.
    expect(await within(memory.exportToString(), 'the export')).toContain('KEPT-2');
  });

  it(gateTitle('B6', "an export deletes what a forgotten person said under another person's key and every page that lists a deleted trace, and a reapply deletes such a page", 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    const bobKey = conversationScopeKey(AGENT, BOB);
    const filed = (text: string, metadata: Record<string, unknown> = {}) =>
      memory.remember(text, { type: 'episodic', scope: 'conversation', scopeId: bobKey, metadata });
    const page = (pageId: string, marker: string, sources: string[]) =>
      memory.writePageRow(bobKey, { pageId, content: pageText(marker, sources), contentHash: marker });
    // What Alice said on Bob's session; she holds no key of her own.
    const said = await filed('HERON-3', { turnUserId: ALICE.id });
    const own = await filed('WREN-2');
    // A trace a correction deleted, whose page a compile wrote after it went.
    const corrected = await filed('FINCH-4');
    await page('entities/heron', 'PAGE-HERON', [said.id, own.id]);
    await page('entities/wren', 'PAGE-WREN', [own.id]);
    await page('entities/finch', 'PAGE-FINCH', [corrected.id]);
    await memory.deleteTraces([corrected.id]);
    await memory.forgotten!.markTracesDeleted([corrected.id]);
    await memory.forgotten!.markForgotten(ALICE);

    const text = await within(memory.exportToString(), 'the export');
    for (const gone of ['HERON-3', 'PAGE-HERON', 'PAGE-FINCH']) expect(text).not.toContain(gone);
    for (const kept of ['WREN-2', 'PAGE-WREN']) expect(text).toContain(kept);
    expect((await memory.listPageRows(bobKey)).map((row) => row.pageId)).toEqual(['entities/wren']);
    const left = await adapter.all<{ content: string }>('SELECT content FROM memory_traces WHERE brain_id = ?', [AGENT]);
    expect(left.map((row) => row.content)).toEqual(['WREN-2']);

    // A page written again from the deleted trace is found by its id at the next re-application.
    await page('entities/finch', 'PAGE-FINCH-AGAIN', [corrected.id, own.id]);
    const wiki = {
      storeFor: (key: string) => ({
        listPages: async () => [],
        deletePage: async (id: string) => {
          await memory.deletePageRows(key, id);
        },
      }),
    };
    await within(reapplyTombstones({ memory, agentId: AGENT, wiki }), 'the reapply');
    expect((await memory.listPageRows(bobKey)).map((row) => row.pageId)).toEqual(['entities/wren']);
  });

  it(gateTitle('B6', "an export deletes a page under another person's key that lists a trace of a forgotten person's own key, in any spelling", 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    const aliceKey = conversationScopeKey(AGENT, ALICE);
    const bobKey = conversationScopeKey(AGENT, BOB);
    const hers = await memory.remember('LARK-8', { type: 'episodic', scope: 'conversation', scopeId: aliceKey });
    const his = await memory.remember('WREN-8', { type: 'episodic', scope: 'conversation', scopeId: bobKey });
    expect(hers.id.startsWith('m')).toBe(true);
    // Two pages of Bob's that list her trace: one by its id as it is, one in a double-quoted YAML escape of its first
    // letter, so the text holds no copy of the id.
    await memory.writePageRow(bobKey, { pageId: 'entities/lark', content: pageText('PAGE-LARK-8', [hers.id, his.id]), contentHash: 'lark-8' });
    const escaped = `---\ntype: entity\nsummary: ''\nupdated: ''\nsources:\n  - "\\u006d${hers.id.slice(1)}"\n---\nPAGE-ESCAPED-8\n`;
    expect(escaped).not.toContain(hers.id);
    await memory.writePageRow(bobKey, { pageId: 'entities/escaped', content: escaped, contentHash: 'escaped-8' });
    await memory.writePageRow(bobKey, { pageId: 'entities/wren', content: pageText('PAGE-WREN-8', [his.id]), contentHash: 'wren-8' });
    await memory.forgotten!.markForgotten(ALICE);

    const text = await within(memory.exportToString(), 'the export');
    for (const gone of ['LARK-8', 'PAGE-LARK-8', 'PAGE-ESCAPED-8']) expect(text).not.toContain(gone);
    for (const kept of ['WREN-8', 'PAGE-WREN-8']) expect(text).toContain(kept);
    expect((await memory.listPageRows(bobKey)).map((row) => row.pageId)).toEqual(['entities/wren']);
  });

  it(gateTitle('B6', 'a reapply deletes a page under another key that lists a recorded trace a restore brought back', 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    const aliceKey = conversationScopeKey(AGENT, ALICE);
    const bobKey = conversationScopeKey(AGENT, BOB);
    const restored = await memory.remember('FINCH-9', { type: 'episodic', scope: 'conversation', scopeId: aliceKey });
    const his = await memory.remember('WREN-9', { type: 'episodic', scope: 'conversation', scopeId: bobKey });
    await memory.writePageRow(bobKey, { pageId: 'entities/finch', content: pageText('PAGE-FINCH-9', [restored.id, his.id]), contentHash: 'finch-9' });
    await memory.writePageRow(bobKey, { pageId: 'entities/wren', content: pageText('PAGE-WREN-9', [his.id]), contentHash: 'wren-9' });
    // Recorded as deleted while the store holds it, as after a restore from a backup taken before its deletion.
    await memory.forgotten!.markTracesDeleted([restored.id]);
    const wiki = {
      storeFor: (key: string) => ({
        listPages: async () => [],
        deletePage: async (id: string) => {
          await memory.deletePageRows(key, id);
        },
      }),
    };
    await within(reapplyTombstones({ memory, agentId: AGENT, wiki }), 'the reapply');
    expect(await adapter.all('SELECT id FROM memory_traces WHERE id = ?', [restored.id])).toEqual([]);
    expect((await memory.listPageRows(bobKey)).map((row) => row.pageId)).toEqual(['entities/wren']);
  });

  it(gateTitle('B6', "an export removes a forgotten contributor's shared insight", 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    const scope = { scope: 'user' as const, scopeId: BOB.id };
    const shared = await memory.remember('Shared insight', { ...scope, metadata: { contributorIds: [ALICE.id, BOB.id] } });
    await memory.remember('Kept insight', { ...scope, metadata: { contributorIds: [BOB.id] } });
    await memory.forgotten!.markForgotten(ALICE);
    const text = await memory.exportToString();
    expect(text).toContain('Kept insight');
    expect(text).not.toContain('Shared insight');
    expect(await adapter.all('SELECT id FROM memory_traces WHERE id = ?', [shared.id])).toEqual([]);
  });

  it(gateTitle('B6', "a JSON export carries the traces a scope's next compile reads after its replay deleted a page, and an import into another store keeps them", 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    const bobKey = conversationScopeKey(AGENT, BOB);
    const said = await memory.remember('HERON-7', { type: 'episodic', scope: 'conversation', scopeId: bobKey, metadata: { turnUserId: ALICE.id } });
    const own = await memory.remember('WREN-7', { type: 'episodic', scope: 'conversation', scopeId: bobKey });
    await memory.writePageRow(bobKey, { pageId: 'entities/heron', content: pageText('PAGE-HERON-7', [said.id, own.id]), contentHash: 'heron-7' });
    await memory.forgotten!.markForgotten(ALICE);

    const text = await within(memory.exportToString(), 'the export');
    expect(text).not.toContain('PAGE-HERON-7');
    const scopes = (JSON.parse(text) as { scopes: Array<{ scope_id: string; rebuild_sources: string | null }> }).scopes;
    expect(JSON.parse(scopes.find((row) => row.scope_id === bobKey)?.rebuild_sources ?? 'null')).toEqual([own.id]);

    // Imported into a store that holds no row of the scope: the scope comes in with the file's watermark, and its next
    // compile reads the trace whatever its time.
    const into = await postgres(newSchema(), 1);
    const target = await storeOn(into, await sqliteCopy());
    await within(target.importFromString(text, 'json'), 'the import');
    const [stored] = await into.all<{ id: string }>('SELECT id FROM memory_traces WHERE brain_id = ? AND content = ?', [AGENT, 'WREN-7']);
    expect(stored).toBeDefined();
    const [row] = await into.all<{ rebuild_sources: string | null }>(
      'SELECT rebuild_sources FROM memory_scopes WHERE brain_id = ? AND scope_id = ?',
      [AGENT, bobKey],
    );
    expect(JSON.parse(row?.rebuild_sources ?? 'null')).toEqual([stored!.id]);

    // A second trace of the same words in the file, listed as the rebuild source: the import keeps one trace of them,
    // and the scope lists the id that trace is stored under.
    const payload = JSON.parse(text) as { traces: Array<Record<string, unknown>>; scopes: Array<Record<string, unknown>> };
    const kept = payload.traces.find((trace) => trace.content === 'WREN-7')!;
    payload.traces.push({ ...kept, id: 'mt_same_words' });
    for (const scope of payload.scopes) if (scope.scope_id === bobKey) scope.rebuild_sources = JSON.stringify(['mt_same_words']);
    const into2 = await postgres(newSchema(), 1);
    const deduped = await storeOn(into2, await sqliteCopy());
    await within(deduped.importFromString(JSON.stringify(payload), 'json'), 'the import of the same words twice');
    const words = await into2.all<{ id: string }>('SELECT id FROM memory_traces WHERE brain_id = ? AND content = ?', [AGENT, 'WREN-7']);
    expect(words).toHaveLength(1);
    const [row2] = await into2.all<{ rebuild_sources: string | null }>(
      'SELECT rebuild_sources FROM memory_scopes WHERE brain_id = ? AND scope_id = ?',
      [AGENT, bobKey],
    );
    expect(JSON.parse(row2?.rebuild_sources ?? 'null')).toEqual([words[0].id]);
  });

  it(gateTitle('B6', "a page a compile wrote from what a forgotten user said on another person's session, left by the deletion, goes at the next reapply", 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    const bobKey = conversationScopeKey(AGENT, BOB);
    const said = await memory.remember('HERON-5', { type: 'episodic', scope: 'conversation', scopeId: bobKey, metadata: { turnUserId: ALICE.id } });
    await memory.writePageRow(bobKey, { pageId: 'entities/heron', content: pageText('PAGE-HERON-5', [said.id]), contentHash: 'heron-5' });
    // The page store the deletion is given: the compile's page is not there when the deletion first looks, and cannot be
    // deleted once the compile has written it.
    let looks = 0;
    const busy = {
      storeFor: (key: string) => ({
        listPages: async () => (key === bobKey && ++looks > 1 ? [{ id: 'entities/heron', sources: [said.id] }] : []),
        deletePage: async (): Promise<void> => {
          throw new Error('the page store is busy');
        },
      }),
    };
    const report = await within(forgetUserMemory({ memory, wiki: busy, subject: ALICE, agentId: AGENT }), 'the deletion');
    expect(looks).toBe(2);
    expect(report.pages.failed).toContainEqual({ id: 'entities/heron', reason: 'the page store is busy' });
    // Her trace is gone, and recorded as deleted: the page that lists it can still be found.
    expect(await adapter.all('SELECT id FROM memory_traces WHERE id = ?', [said.id])).toEqual([]);
    expect(await memory.forgotten!.deletedTraceIds([said.id])).toEqual([said.id]);

    const wiki = {
      storeFor: (key: string) => ({
        listPages: async () => [],
        deletePage: async (id: string) => {
          await memory.deletePageRows(key, id);
        },
      }),
    };
    await within(reapplyTombstones({ memory, agentId: AGENT, wiki }), 'the reapply');
    expect(await memory.listPageRows(bobKey)).toEqual([]);
  });

  it(gateTitle('B6', "a deletion inside a holder records what a forgotten user said elsewhere as deleted before it goes, and a clean-up after the holder leaves its report as returned", 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    const bobKey = conversationScopeKey(AGENT, BOB);
    const said = await memory.remember('HERON-6', { type: 'episodic', scope: 'conversation', scopeId: bobKey, metadata: { turnUserId: ALICE.id } });
    // The page store the deletion is given: the compile's page is there only at the second look, and cannot be deleted.
    let looks = 0;
    let deleteTries = 0;
    const busy = {
      storeFor: (key: string) => ({
        listPages: async () => (key === bobKey && ++looks > 1 ? [{ id: 'entities/heron', sources: [said.id] }] : []),
        deletePage: async (): Promise<void> => {
          deleteTries += 1;
          throw new Error('the page store is busy');
        },
      }),
    };
    // What the store's own side of the ledger and its traces hold, read in the deletion's transaction as it deletes her
    // trace: the marker is there, the trace not yet gone.
    let atDelete: { marker: number; trace: number } | undefined;
    const deleteTraces = memory.deleteTraces.bind(memory);
    memory.deleteTraces = async (ids, options) => {
      if (ids.includes(said.id) && atDelete === undefined) {
        const view = routedAdapter(adapter);
        atDelete = {
          marker: (await view.all('SELECT hash FROM agentos_learning_forgotten WHERE hash = ?', [`t1:${said.id}`])).length,
          trace: (await view.all('SELECT id FROM memory_traces WHERE id = ?', [said.id])).length,
        };
      }
      return deleteTraces(ids, options);
    };
    let returned = '';
    let report: Awaited<ReturnType<typeof forgetUserMemory>> | undefined;
    await within(
      memory.forgotten!.exclusively(async () => {
        report = await forgetUserMemory({ memory, wiki: busy, subject: ALICE, agentId: AGENT });
        returned = JSON.stringify(report);
      }),
      'the outer holder',
    );
    expect(atDelete).toEqual({ marker: 1, trace: 1 });
    // The clean-up runs once the holder has ended, lists the page and fails to delete it: the report the caller holds
    // is as it was returned.
    const deadline = Date.now() + 5_000;
    while (deleteTries < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect([looks, deleteTries]).toEqual([2, 1]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(JSON.stringify(report)).toBe(returned);
    expect(report!.pages.failed).toEqual([]);
    expect(await adapter.all('SELECT id FROM memory_traces WHERE id = ?', [said.id])).toEqual([]);
  });

  it(gateTitle('B6', "a guarded write on a pool's one connection and a vector index rebuild queued before its trace's index step both finish", 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await Memory.createWithAdapter(adapter, {
      brainId: AGENT,
      graph: false,
      selfImprove: false,
      forgotten: { copy: await sqliteCopy(), key: { current: 'k1' } },
      leaveAdapterOpen: true,
      persistHnswInAdapter: true,
      embeddings: { provider: 'fixture', dimensions: 2 },
      embed: async () => [1, 0],
    });
    memories.push(memory);
    expect(await within(memory.rebuildVectorIndex(), 'the first rebuild')).toEqual({ vectors: 0 });
    // The store keeps a vector index: without one there is no index step to order.
    expect((memory as unknown as { _hnswSidecar: unknown })._hnswSidecar).toBeTruthy();
    const key = conversationScopeKey(AGENT, BOB);
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let go: () => void = () => undefined;
    const proceed = new Promise<void>((resolve) => {
      go = resolve;
    });
    const writing = guardedWrite(
      memory.forgotten!,
      BOB,
      async () => {
        entered();
        await proceed;
        return memory.remember('VECTOR-1', { type: 'episodic', scope: 'conversation', scopeId: key, metadata: { subject: BOB } });
      },
      async () => undefined,
    );
    await inside;
    // Started outside the holder: the rebuild takes the index's turn first and reads on the pool, whose one connection
    // the write holds.
    const rebuilding = memory.rebuildVectorIndex();
    await new Promise((resolve) => setTimeout(resolve, 100));
    go();
    const [written] = await within(Promise.all([writing, rebuilding]), 'the write and the rebuild');
    expect(written.status).toBe('written');
    // The trace was stored with its vector. (Where hnswlib-node is not built the index holds no vectors, so a rebuild's
    // count says nothing here; the order above holds either way: the rebuild's reads and the trace's index step take
    // the facade's vector queue in turn, and read on the pool.)
    const [row] = await adapter.all<{ embedding: unknown }>('SELECT embedding FROM memory_traces WHERE brain_id = ? AND content = ?', [AGENT, 'VECTOR-1']);
    expect(row?.embedding).toBeTruthy();
    await within(memory.rebuildVectorIndex(), 'a rebuild after both');
  });

  it(gateTitle('B6', "a deletion on a pool's one connection and a vector index rebuild started outside it while it holds the connection both finish", 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await Memory.createWithAdapter(adapter, {
      brainId: AGENT,
      graph: false,
      selfImprove: false,
      forgotten: { copy: await sqliteCopy(), key: { current: 'k1' } },
      leaveAdapterOpen: true,
      persistHnswInAdapter: true,
      embeddings: { provider: 'fixture', dimensions: 2 },
      embed: async () => [1, 0],
    });
    memories.push(memory);
    expect(await within(memory.rebuildVectorIndex(), 'the first rebuild')).toEqual({ vectors: 0 });
    expect((memory as unknown as { _hnswSidecar: unknown })._hnswSidecar).toBeTruthy();
    // What Bob said on Alice's session: the deletion reaches it after it has looked at that session's pages.
    await memory.remember('VECTOR-2', {
      type: 'episodic',
      scope: 'conversation',
      scopeId: conversationScopeKey(AGENT, ALICE),
      metadata: { turnUserId: BOB.id },
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let go: () => void = () => undefined;
    const proceed = new Promise<void>((resolve) => {
      go = resolve;
    });
    let looked = false;
    const wiki = {
      storeFor: () => ({
        listPages: async () => {
          if (!looked) {
            looked = true;
            entered();
            await proceed;
          }
          return [];
        },
        deletePage: async () => undefined,
      }),
    };
    const deleting = forgetUserMemory({ memory, wiki, subject: BOB, agentId: AGENT });
    await inside;
    // Started outside the deletion while it holds the pool's one connection: the rebuild takes the index's turn first
    // and waits for that connection. The deletion's marks in the index and its own rewrite run once it has released it.
    const rebuilding = memory.rebuildVectorIndex();
    await new Promise((resolve) => setTimeout(resolve, 100));
    go();
    const [report] = await within(Promise.all([deleting, rebuilding]), 'the deletion and the rebuild');
    expect(report.stores).toContainEqual({ store: 'vector index', reached: true, deleted: expect.any(Number) });
    expect(await adapter.all('SELECT id FROM memory_traces WHERE brain_id = ? AND content = ?', [AGENT, 'VECTOR-2'])).toEqual([]);
    await within(memory.rebuildVectorIndex(), 'a rebuild after both');
  });

  it(gateTitle('B6', 'a compile on another connection moves no watermark past a trace whose guarded write has not committed', 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 3);
    const memory = await storeOn(adapter, await sqliteCopy());
    const key = conversationScopeKey(AGENT, BOB);
    /** The words of the traces each compile was handed. */
    const compiled: string[][] = [];
    memory.attachWiki({
      storeFor: () => ({ readPage: async () => null, writePage: async () => undefined }),
      compiler: {
        compile: async ({ traces }) => {
          compiled.push(traces.map((trace) => trace.content));
          return { pagesWritten: [], tracesConsumed: traces.length, conflicts: [] };
        },
      },
    });
    // The scope's registry row is there, and its watermark is past its first trace.
    expect((await write(memory, BOB, 'ZERO')).status).toBe('written');
    await memory.compileWiki({ scopes: [key] });
    expect(compiled).toEqual([['ZERO']]);

    let stored: () => void = () => undefined;
    const inserted = new Promise<void>((resolve) => {
      stored = resolve;
    });
    let commit: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      commit = resolve;
    });
    // The first write's row is inserted and its transaction is still open.
    const first = guardedWrite(
      memory.forgotten!,
      BOB,
      async () => {
        const trace = await memory.remember('FIRST', { type: 'episodic', scope: 'conversation', scopeId: key, metadata: { subject: BOB } });
        stored();
        await released;
        return trace;
      },
      async () => undefined,
    );
    await within(inserted, 'the first write to insert its row');
    await new Promise((resolve) => setTimeout(resolve, 10));
    // A later write of the same scope commits on another connection.
    expect((await within(write(memory, BOB, 'SECOND'), 'the second write')).status).toBe('written');
    // A compile now reads below the first write's time: it cannot see that row yet, so it leaves the later one too.
    await within(memory.compileWiki({ scopes: [key] }), 'the compile beside the open write');
    commit();
    expect((await within(first, 'the first write')).status).toBe('written');
    await within(memory.compileWiki({ scopes: [key] }), 'the compile after the commit');
    expect(compiled.flat().sort()).toEqual(['FIRST', 'SECOND', 'ZERO']);
  });

  it(gateTitle('B6', 'a guarded page write and a page delete of one scope made at once both finish on one connection', 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    // The check a souled agent's store runs on its direct writes: under the write barrier on PostgreSQL.
    memory.guardSubjectWrites((subject, write, takeBack) => guardedWrite(memory.forgotten!, subject, write, takeBack));
    const key = conversationScopeKey(AGENT, BOB);
    const page = (body: string) => ({ pageId: 'entities/canary', content: body, contentHash: body });
    await within(memory.writePageRow(key, page('first body')), 'the first page write');
    // The delete has the page's turn and its first statement on the wire when the write starts. It reads and deletes
    // in several statements; the write takes the page's turn before the barrier, so it never holds the pool's one
    // connection while it waits for the delete.
    const deleting = memory.deletePageRows(key);
    await new Promise((resolve) => setImmediate(resolve));
    const [deleted] = await within(
      Promise.all([deleting, memory.writePageRow(key, page('second body'))]),
      'a page delete and a guarded page write made at once',
    );
    expect(deleted.pages).toBe(1);
    expect((await memory.readPageRow(key, 'entities/canary'))?.content).toBe('second body');
  });

  it(gateTitle('B6', 'a page a wiki attached to a store with no subject guard writes, and a page delete of that scope made at once, both finish on one connection', 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    // No subject guard on the store: the attached wiki holds the barrier around its page writes itself.
    const memory = await storeOn(adapter, await sqliteCopy());
    await attachMemoryWiki({
      memory,
      memoryDir: folder(),
      agentId: AGENT,
      llm: async () => 'merged body',
      chunk: (text) => [{ text }],
      isForgotten: (subject) => memory.isForgotten(subject),
      ledger: memory.forgotten!,
    });
    const wiki = (memory as unknown as { _wiki: { storeFor(scopeId: string): { writePage(page: WikiPage): Promise<void> } } })._wiki;
    const key = conversationScopeKey(AGENT, BOB);
    const page = (body: string): WikiPage => ({ id: 'entities/canary', type: 'entity', summary: '', updated: '', sources: [], body, links: [] });
    await within(wiki.storeFor(key).writePage(page('first body')), 'the first page write');
    // The delete has the page's turn and its first statement on the wire when the write starts: the wiki's write takes
    // the page's turn before the barrier, so it never holds the pool's one connection while it waits for the delete.
    const deleting = memory.deletePageRows(key);
    await new Promise((resolve) => setImmediate(resolve));
    const [deleted] = await within(
      Promise.all([deleting, wiki.storeFor(key).writePage(page('second body'))]),
      "a page delete and the attached wiki's page write",
    );
    expect(deleted.pages).toBe(1);
    expect((await memory.readPageRow(key, 'entities/canary'))?.content).toContain('second body');
  });

  /** A store with a ledger on a pool of one connection, its wiki attached as a souled agent's is, and the wiki's hooks. */
  async function compiledStore() {
    const adapter = await postgres(newSchema(), 1);
    const memory = await storeOn(adapter, await sqliteCopy());
    await attachMemoryWiki({
      memory,
      memoryDir: folder(),
      agentId: AGENT,
      llm: async () => 'merged body',
      chunk: (text) => [{ text }],
      isForgotten: (subject) => memory.isForgotten(subject),
      ledger: memory.forgotten!,
    });
    const wiki = (
      memory as unknown as {
        _wiki: {
          storeFor(scopeId: string): { writePage(page: WikiPage): Promise<void> };
          runScope(scopeId: string, work: () => Promise<unknown>): Promise<unknown>;
        };
      }
    )._wiki;
    const key = conversationScopeKey(AGENT, BOB);
    const live = await memory.remember('WREN-10', { type: 'episodic', scope: 'conversation', scopeId: key });
    const gone = await memory.remember('FINCH-10', { type: 'episodic', scope: 'conversation', scopeId: key });
    const page = (body: string, sources: string[]): WikiPage => ({ id: 'entities/birds', type: 'entity', summary: '', updated: '', sources, body, links: [] });
    // Every trace it lists is stored: the page is written.
    await within(wiki.runScope(key, () => wiki.storeFor(key).writePage(page('PAGE-BIRDS-1', [live.id, gone.id]))), 'the first compile');
    expect((await memory.readPageRow(key, 'entities/birds'))?.content).toContain('PAGE-BIRDS-1');
    await memory.deleteTraces([gone.id]);
    const rebuildSources = async (): Promise<unknown> => {
      const [row] = await adapter.all<{ rebuild_sources: string | null }>(
        'SELECT rebuild_sources FROM memory_scopes WHERE brain_id = ? AND scope_id = ?',
        [AGENT, key],
      );
      return JSON.parse(row?.rebuild_sources ?? 'null');
    };
    /** Clears the scope's rebuild requests, as a compile that read them does when it ends. */
    const clearRequests = () => adapter.run('UPDATE memory_scopes SET rebuild_sources = NULL WHERE brain_id = ? AND scope_id = ?', [AGENT, key]);
    return { memory, wiki, key, live, gone, page, rebuildSources, clearRequests };
  }

  it(gateTitle('B6', 'a compiled page that lists a trace deleted since the compile read it is not written, and the page of that id goes once the compile is done', 'postgres'), async () => {
    const { memory, wiki, key, live, gone, page, rebuildSources, clearRequests } = await compiledStore();
    // The request the page write makes at once fails: the page still goes, and the trace that is left is named again
    // once the compile is done.
    const naming = vi.spyOn(memory, 'addRebuildSources').mockRejectedValueOnce(Object.assign(new Error('unwritable'), { code: 'EIO' }));
    // A compile that read both traces writes its page after one of them was deleted: the page is not written, the page
    // of that id, which lists the deleted trace, goes once the compile is done, and the trace that is left is named for
    // the next compile, after the compile has cleared the requests it read.
    await within(
      wiki.runScope(key, async () => {
        await wiki.storeFor(key).writePage(page('PAGE-BIRDS-2', [live.id, gone.id]));
        await clearRequests();
      }),
      'the compile that read a trace since deleted',
    );
    naming.mockRestore();
    expect(await memory.readPageRow(key, 'entities/birds')).toBeNull();
    expect(await rebuildSources()).toEqual([live.id]);
  });

  it(gateTitle('B6', 'a page of that id another write makes from stored traces before the compile is done is kept', 'postgres'), async () => {
    const { memory, wiki, key, live, gone, page, rebuildSources, clearRequests } = await compiledStore();
    await within(
      wiki.runScope(key, async () => {
        // Not written: it lists the deleted trace.
        await wiki.storeFor(key).writePage(page('PAGE-BIRDS-2', [live.id, gone.id]));
        // A later write of the page from the trace that is left, made before the compile is done, as a compile of the
        // scope queued behind this one makes it.
        await wiki.storeFor(key).writePage(page('PAGE-BIRDS-LATER', [live.id]));
        await clearRequests();
      }),
      'the compile and the later write',
    );
    // The page lists only stored traces: the clean-up keeps it.
    expect((await memory.readPageRow(key, 'entities/birds'))?.content).toContain('PAGE-BIRDS-LATER');
    expect(await rebuildSources()).toEqual([live.id]);
  });

  it(gateTitle('B6', "a guarded write in another process commits while an export reads, and the export holds nothing of a person forgotten before it", 'postgres'), async () => {
    const schema = newSchema();
    const copyFile = path.join(folder(), 'forgotten.sqlite');
    const adapter = await postgres(schema, 1);
    const copy = (await openForgottenCopy(copyFile)).adapter;
    adapters.push(copy);
    const memory = await storeOn(adapter, copy);
    const writer = start(schema, 1, copyFile);
    await within(writer.send('open', { key: { current: 'k1' } }), 'the writer to open');
    expect((await write(memory, ALICE, 'LARK-7')).status).toBe('written');
    expect((await write(memory, BOB, 'WREN-2')).status).toBe('written');
    // Her tombstone is written and nothing has erased her rows: the export's replay does.
    await memory.forgotten!.markForgotten(ALICE);

    // The export's read waits for the table it reads last, after its replay, holding the barrier.
    const lock = await lockTable(schema, 'memory_legacy_owner');
    const exporting = memory.exportToString();
    await within(untilWaiters(schema, 1, 'memory_legacy_owner'), 'the export to reach its last table');
    // Another person's write in another process takes the barrier shared beside the export's read, and commits.
    const carol: SuppressionSubject = { kind: 'user', id: 'carol' };
    expect(await within(writer.send('remember', { subject: carol, text: 'KITE-4' }), "carol's write beside the export")).toEqual({
      status: 'written',
    });
    await lock.release();

    const text = await within(exporting, 'the export');
    expect(text).toContain('WREN-2');
    expect(text).not.toContain('LARK-7');
    expect(await within(writer.send('count', { subject: carol }), "carol's count")).toEqual({ rows: 1 });
  });

  it(gateTitle('B6', 'an export whose ledger gains a tombstone between its replay and its read replays again before it reads', 'postgres'), async () => {
    const schema = newSchema();
    const copyFile = path.join(folder(), 'forgotten.sqlite');
    const adapter = await postgres(schema, 1);
    const copy = (await openForgottenCopy(copyFile)).adapter;
    adapters.push(copy);
    const memory = await storeOn(adapter, copy);
    const marker = start(schema, 1, copyFile);
    await within(marker.send('open', { key: { current: 'k1' } }), 'the other process to open');
    const carol: SuppressionSubject = { kind: 'user', id: 'carol' };
    expect((await write(memory, ALICE, 'LARK-7')).status).toBe('written');
    expect((await write(memory, BOB, 'WREN-2')).status).toBe('written');
    expect((await write(memory, carol, 'KITE-4')).status).toBe('written');
    await memory.forgotten!.markForgotten(ALICE);

    // The export's replay waits for the registry, the first table it reads, holding the barrier alone.
    const lock = await lockTable(schema, 'memory_scopes');
    const exporting = memory.exportToString();
    await within(untilWaiters(schema, 1, 'memory_scopes'), 'the replay to reach the registry');
    // Another process writes his tombstone alone, and erases nothing: it waits for the barrier behind the replay.
    const marking = marker.send('mark', { subject: BOB });
    await within(untilWaiters(schema, 1), 'the tombstone to wait for the barrier');
    await lock.release();
    await within(marking, 'his tombstone');

    // His tombstone was written after the replay and before the read: the export replays again, and reads after it.
    const text = await within(exporting, 'the export');
    expect(text).toContain('KITE-4');
    expect(text).not.toContain('LARK-7');
    expect(text).not.toContain('WREN-2');
  });

  it(gateTitle('B6', 'an export replays again when a writer outside the barrier stores what the ledger covers between its replay and its read', 'postgres'), async () => {
    const schema = newSchema();
    const copyFile = path.join(folder(), 'forgotten.sqlite');
    const adapter = await postgres(schema, 1);
    const copy = (await openForgottenCopy(copyFile)).adapter;
    adapters.push(copy);
    const memory = await storeOn(adapter, copy);
    const holder = start(schema, 1, copyFile);
    await within(holder.send('open', { key: { current: 'k1' } }), 'the other process to open');
    // A facade on the same tables with no ledger: its writes take no barrier and are checked against no tombstone.
    const bare = await Memory.createWithAdapter(await postgres(schema, 1), {
      brainId: AGENT,
      graph: false,
      selfImprove: false,
      leaveAdapterOpen: true,
    });
    memories.push(bare);
    expect((await write(memory, ALICE, 'LARK-7')).status).toBe('written');
    expect((await write(memory, BOB, 'WREN-2')).status).toBe('written');
    await memory.forgotten!.markForgotten(ALICE);

    // The export's replay waits for the registry, and another process waits for the barrier behind it.
    const lock = await lockTable(schema, 'memory_scopes');
    const exporting = memory.exportToString();
    await within(untilWaiters(schema, 1, 'memory_scopes'), 'the replay to reach the registry');
    const holding = holder.send('hold', { pause: 'held' });
    await within(untilWaiters(schema, 1), 'the other process to wait for the barrier');
    await lock.release();
    // The replay has committed. The other process holds the barrier, and the export's read waits behind it.
    await within(holder.phase('held'), 'the other process to hold the barrier');
    await within(untilWaiters(schema, 1), "the export's read to wait for the barrier");
    // Meanwhile the writer outside the barrier stores what the ledger covers: under her key, and under his naming her.
    await bare.remember('HERON-BARE-5', { type: 'episodic', scope: 'conversation', scopeId: conversationScopeKey(AGENT, ALICE) });
    await bare.remember('KITE-BARE-6', {
      type: 'episodic',
      scope: 'conversation',
      scopeId: conversationScopeKey(AGENT, BOB),
      metadata: { turnUserId: 'alice' },
    });
    await holder.release('held');
    await within(holding, 'the other process');

    // The ledger is as the replay left it, but the read's snapshot holds rows the replay would delete: it replays again.
    const text = await within(exporting, 'the export');
    expect(text).toContain('WREN-2');
    expect(text).not.toContain('LARK-7');
    expect(text).not.toContain('HERON-BARE-5');
    expect(text).not.toContain('KITE-BARE-6');
  });

  it(gateTitle('B6', "an export deletes a forgotten person's rows again before it reads, on one connection, and a store without the key exports nothing", 'postgres'), async () => {
    const schema = newSchema();
    const adapter = await postgres(schema, 1);
    const copy = await sqliteCopy();
    const memory = await storeOn(adapter, copy);
    expect((await write(memory, ALICE, 'LARK-7')).status).toBe('written');
    expect((await write(memory, BOB, 'WREN-2')).status).toBe('written');
    // Her tombstone is written and nothing has erased her rows, as after a deletion that stopped at its tombstone.
    await memory.forgotten!.markForgotten(ALICE);
    const contents = async (): Promise<string[]> =>
      (await adapter.all<{ content: string }>('SELECT content FROM memory_traces WHERE brain_id = ?', [AGENT])).map((row) => row.content).sort();
    expect(await contents()).toEqual(['LARK-7', 'WREN-2']);

    const text = await within(memory.exportToString(), 'the JSON string export');
    expect(text).toContain('WREN-2');
    expect(text).not.toContain('LARK-7');
    // The replay removed her rows from the store itself.
    expect(await contents()).toEqual(['WREN-2']);

    const dir = folder();
    const jsonFile = path.join(dir, 'export.json');
    await within(memory.export(jsonFile, { format: 'json' }), 'the JSON file export');
    expect(fs.readFileSync(jsonFile, 'utf8')).toContain('WREN-2');
    expect(fs.readFileSync(jsonFile, 'utf8')).not.toContain('LARK-7');
    const sqliteFile = path.join(dir, 'export.sqlite');
    await within(memory.export(sqliteFile, { format: 'sqlite' }), 'the SQLite file export');
    const exported = new Database(sqliteFile, { readonly: true });
    try {
      expect((exported.prepare('SELECT content FROM memory_traces').all() as Array<{ content: string }>).map((row) => row.content)).toEqual(['WREN-2']);
    } finally {
      exported.close();
    }
    // No staged file is left beside the export.
    expect(fs.readdirSync(dir).sort()).toEqual(['export.json', 'export.sqlite']);

    // Another handle writes a tombstone with a key this store was not opened with: the store exports nothing.
    const rotated = await storeOn(await postgres(schema, 1), await openCopyAgain(copy), AGENT, { current: 'k2', previous: ['k1'] });
    await rotated.forgotten!.markForgotten(BOB);
    await expect(within(memory.exportToString(), 'the refused string export')).rejects.toMatchObject({ code: 'KEY_REQUIRED' });
    const refused = path.join(dir, 'refused.json');
    await expect(within(memory.export(refused, { format: 'json' }), 'the refused file export')).rejects.toMatchObject({ code: 'KEY_REQUIRED' });
    const refusedSqlite = path.join(dir, 'refused.sqlite');
    await expect(within(memory.export(refusedSqlite, { format: 'sqlite' }), 'the refused SQLite export')).rejects.toMatchObject({ code: 'KEY_REQUIRED' });
    expect(fs.readdirSync(dir).sort()).toEqual(['export.json', 'export.sqlite']);
    // The handle that holds both keys exports, and its export holds nothing of either forgotten person.
    const after = await within(rotated.exportToString(), 'the export with both keys');
    expect(after).not.toContain('WREN-2');
    expect(after).not.toContain('LARK-7');
  });

  for (const what of ['a trace', "a page's chunk"] as const) {
    it(gateTitle('B6', `a guarded write works the vector of ${what} out before it takes the barrier: a deletion on the pool's one connection finishes while the embedding model runs`, 'postgres'), async () => {
      const adapter = await postgres(newSchema(), 1);
      let asked: () => void = () => undefined;
      const inside = new Promise<void>((resolve) => {
        asked = resolve;
      });
      let go: () => void = () => undefined;
      const proceed = new Promise<void>((resolve) => {
        go = resolve;
      });
      /** The texts the embedding model was sent, in order. */
      const embedded: string[] = [];
      const memory = await Memory.createWithAdapter(adapter, {
        brainId: AGENT,
        graph: false,
        selfImprove: false,
        forgotten: { copy: await sqliteCopy(), key: { current: 'k1' } },
        leaveAdapterOpen: true,
        embeddings: { provider: 'fixture', dimensions: 2 },
        embed: async (text: string) => {
          embedded.push(text);
          if (text === 'SLOW') {
            asked();
            await proceed;
          }
          return [1, 0];
        },
      });
      memories.push(memory);
      // The check a souled agent's store runs on its direct writes: on PostgreSQL it holds the barrier while the write
      // runs.
      memory.guardSubjectWrites(<T>(subject: SuppressionSubject, run: () => Promise<T>, takeBack: (result: T) => Promise<void>) =>
        guardedWrite(memory.forgotten!, subject, run, takeBack),
      );
      const key = conversationScopeKey(AGENT, BOB);
      try {
        const writing: Promise<unknown> =
          what === 'a trace'
            ? memory.remember('SLOW', { type: 'episodic', scope: 'conversation', scopeId: key, metadata: { subject: BOB } })
            : memory.writePageRow(key, { pageId: 'p1', content: 'SLOW', contentHash: 'h1', chunks: [{ type: 'semantic', text: 'SLOW' }] });
        await within(inside, 'the embedding model to be asked');
        // Alice's deletion holds the barrier exclusively, on the pool's one connection: the write holds neither while
        // its embedding model runs.
        const report = await within(
          forgetUserMemory({ memory, wiki: NO_PAGES, subject: ALICE, agentId: AGENT }),
          'the deletion while the embedding model runs',
        );
        expect(report.complete).toBe(true);
        go();
        await within(writing, 'the write');
        // The write stored the vector worked out before it, and the model was asked for it once.
        const [row] = await adapter.all<{ embedding: unknown }>('SELECT embedding FROM memory_traces WHERE brain_id = ? AND content = ?', [AGENT, 'SLOW']);
        expect(row?.embedding).toBeTruthy();
        expect(embedded.filter((text) => text === 'SLOW')).toEqual(['SLOW']);
      } finally {
        go();
      }
    });
  }

  /**
   * A store on a pool of one connection with a ledger and an embedder that records what it is sent; with `guard`, the
   * check a souled agent's store runs on its direct writes.
   */
  async function embeddingStore(guard = true): Promise<{ adapter: StorageAdapter; memory: Memory; embedded: string[] }> {
    const adapter = await postgres(newSchema(), 1);
    const embedded: string[] = [];
    const memory = await Memory.createWithAdapter(adapter, {
      brainId: AGENT,
      graph: false,
      selfImprove: false,
      forgotten: { copy: await sqliteCopy(), key: { current: 'k1' } },
      leaveAdapterOpen: true,
      embeddings: { provider: 'fixture', dimensions: 2 },
      embed: async (text: string) => {
        embedded.push(text);
        return [1, 0];
      },
    });
    memories.push(memory);
    if (guard) {
      memory.guardSubjectWrites(<T>(subject: SuppressionSubject, run: () => Promise<T>, takeBack: (result: T) => Promise<void>) =>
        guardedWrite(memory.forgotten!, subject, run, takeBack),
      );
    }
    return { adapter, memory, embedded };
  }

  it(gateTitle('B6', "a guarded write for a forgotten person sends their text to no embedding model, and is refused", 'postgres'), async () => {
    const { memory, embedded } = await embeddingStore();
    await within(forgetUserMemory({ memory, wiki: NO_PAGES, subject: BOB, agentId: AGENT }), 'the deletion');
    const key = conversationScopeKey(AGENT, BOB);
    await expect(
      memory.remember('SECRET-AFTER', { type: 'episodic', scope: 'conversation', scopeId: key, metadata: { subject: BOB } }),
    ).rejects.toMatchObject({ code: 'MEMORY_SUBJECT_FORGOTTEN' });
    await expect(
      memory.writePageRow(key, { pageId: 'p1', content: 'SECRET-PAGE', contentHash: 'h1', chunks: [{ type: 'semantic', text: 'SECRET-PAGE' }] }),
    ).rejects.toMatchObject({ code: 'MEMORY_SUBJECT_FORGOTTEN' });
    expect(embedded).toEqual([]);
  });

  it(gateTitle('B6', 'a reapply sends the embedding model no kept correction past its retention period', 'postgres'), async () => {
    const { memory, embedded } = await embeddingStore(false);
    const ledger = memory.forgotten!;
    const DAY = 86_400_000;
    // The copy keeps two corrections the store does not hold, as after a restore from before they were filed.
    await ledger.keepCorrection({ traceId: 'mt_old', scopeId: conversationScopeKey(AGENT, ALICE), text: 'EXPIRED-FIX', createdAt: Date.now() - 40 * DAY });
    await ledger.keepCorrection({ traceId: 'mt_new', scopeId: conversationScopeKey(AGENT, ALICE), text: 'FRESH-FIX', createdAt: Date.now() - DAY });
    await within(
      reapplyTombstones({ memory, wiki: NO_PAGES, agentId: AGENT, retentionDaysOf: () => 30 }),
      'the re-application',
    );
    // The correction within its retention period is filed again with its vector; the expired one goes to no model.
    expect(embedded).toEqual(['FRESH-FIX']);
  });

  it(gateTitle('B6', 'a page write still working out its vectors overwrites neither a later write of the page nor a delete of it', 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    let asked: () => void = () => undefined;
    let go: () => void = () => undefined;
    const memory = await Memory.createWithAdapter(adapter, {
      brainId: AGENT,
      graph: false,
      selfImprove: false,
      forgotten: { copy: await sqliteCopy(), key: { current: 'k1' } },
      leaveAdapterOpen: true,
      embeddings: { provider: 'fixture', dimensions: 2 },
      embed: async (text: string) => {
        if (text.startsWith('SLOW')) {
          asked();
          await new Promise<void>((resolve) => {
            go = resolve;
          });
        }
        return [1, 0];
      },
    });
    memories.push(memory);
    memory.guardSubjectWrites(<T>(subject: SuppressionSubject, run: () => Promise<T>, takeBack: (result: T) => Promise<void>) =>
      guardedWrite(memory.forgotten!, subject, run, takeBack),
    );
    const key = conversationScopeKey(AGENT, BOB);
    const pageOf = (pageId: string, body: string, chunk: string, keep = false) => ({
      pageId,
      content: body,
      contentHash: `h-${body}`,
      chunks: [{ type: 'semantic' as const, text: chunk }],
      ...(keep ? { keepChunksIfUnchanged: true } : {}),
    });
    /** Starts a write whose chunk the embedding model holds until `go()`, and waits for the model to be asked. */
    const slowWrite = async (pageId: string): Promise<{ writing: Promise<unknown> }> => {
      const inside = new Promise<void>((resolve) => {
        asked = resolve;
      });
      const writing = memory.writePageRow(key, pageOf(pageId, `BODY-B-${pageId}`, `SLOW-${pageId}`));
      await within(inside, 'the embedding model to be asked');
      return { writing };
    };

    // A restore of the stored body, called while an earlier write of a new body works out its vectors, is kept.
    await within(memory.writePageRow(key, pageOf('p1', 'BODY-A', 'A-CHUNK')), 'the first write');
    const earlier = await slowWrite('p1');
    await within(memory.writePageRow(key, pageOf('p1', 'BODY-A', 'A-CHUNK', true)), 'the restore');
    go();
    await within(earlier.writing, 'the earlier write');
    expect((await memory.readPageRow(key, 'p1'))?.content).toBe('BODY-A');

    // A delete called while an earlier write works out its vectors is not undone by it.
    await within(memory.writePageRow(key, pageOf('p2', 'BODY-A2', 'A2-CHUNK')), 'the write of the second page');
    const beforeDelete = await slowWrite('p2');
    await within(memory.deletePageRows(key, 'p2'), 'the delete');
    go();
    await within(beforeDelete.writing, 'the write called before the delete');
    expect(await memory.readPageRow(key, 'p2')).toBeNull();

    // A write called after the delete is made.
    await within(memory.writePageRow(key, pageOf('p2', 'BODY-C', 'C-CHUNK')), 'the write after the delete');
    expect((await memory.readPageRow(key, 'p2'))?.content).toBe('BODY-C');
  });

  it(gateTitle('B6', 'a correction to words the key holds already asks the embedding model for nothing', 'postgres'), async () => {
    const { memory, embedded } = await embeddingStore(false);
    const key = conversationScopeKey(AGENT, BOB);
    const kept = await memory.remember('SAME-WORDS', { type: 'episodic', scope: 'conversation', scopeId: key, metadata: { subject: BOB, turnUserId: BOB.id } });
    const wrong = await memory.remember('WRONG-WORDS', { type: 'episodic', scope: 'conversation', scopeId: key, metadata: { subject: BOB, turnUserId: BOB.id } });
    embedded.length = 0;
    await within(
      correctSubjectMemory({ memory, wiki: NO_PAGES, agentId: AGENT, subject: BOB, correction: { traceIds: [wrong.id], text: 'SAME-WORDS' } }),
      'the correction',
    );
    expect(embedded).toEqual([]);
    expect(await memory.storedTracesAmong([kept.id])).toHaveLength(1);
  });

  it(gateTitle('B6', 'two guarded writes of the same words at once share one embedding call', 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 2);
    let calls = 0;
    const memory = await Memory.createWithAdapter(adapter, {
      brainId: AGENT,
      graph: false,
      selfImprove: false,
      forgotten: { copy: await sqliteCopy(), key: { current: 'k1' } },
      leaveAdapterOpen: true,
      embeddings: { provider: 'fixture', dimensions: 2 },
      embed: async () => {
        calls += 1;
        // The first call fails after a pause; a second call, if one were made, would succeed.
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (calls === 1) throw new Error('the embedding model is down');
        return [1, 0];
      },
    });
    memories.push(memory);
    memory.guardSubjectWrites(<T>(subject: SuppressionSubject, run: () => Promise<T>, takeBack: (result: T) => Promise<void>) =>
      guardedWrite(memory.forgotten!, subject, run, takeBack),
    );
    const options = { type: 'episodic' as const, scope: 'conversation' as const, scopeId: conversationScopeKey(AGENT, BOB), metadata: { subject: BOB } };
    await within(Promise.all([memory.remember('AT-ONCE', options), memory.remember('AT-ONCE', options)]), 'the two writes');
    // One call for both: its answer, a failure here, is the answer of each, and no write calls the model again.
    expect(calls).toBe(1);
  });

  it(gateTitle('B6', "a compiled page's chunks get their vectors before its guarded write: a deletion on the pool's one connection finishes while the embedding model runs", 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    let asked: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      asked = resolve;
    });
    let go: () => void = () => undefined;
    const proceed = new Promise<void>((resolve) => {
      go = resolve;
    });
    const memory = await Memory.createWithAdapter(adapter, {
      brainId: AGENT,
      graph: false,
      selfImprove: false,
      forgotten: { copy: await sqliteCopy(), key: { current: 'k1' } },
      leaveAdapterOpen: true,
      embeddings: { provider: 'fixture', dimensions: 2 },
      embed: async (text: string) => {
        if (text.includes('SLOW-PAGE')) {
          asked();
          await proceed;
        }
        return [1, 0];
      },
    });
    memories.push(memory);
    await attachMemoryWiki({
      memory,
      memoryDir: folder(),
      agentId: AGENT,
      llm: async () => 'merged body',
      chunk: (text) => [{ text }],
      isForgotten: (subject) => memory.isForgotten(subject),
      ledger: memory.forgotten!,
    });
    const wiki = (
      memory as unknown as {
        _wiki: {
          storeFor(scopeId: string): { writePage(page: WikiPage): Promise<void> };
          runScope(scopeId: string, work: () => Promise<unknown>): Promise<unknown>;
        };
      }
    )._wiki;
    const key = conversationScopeKey(AGENT, BOB);
    const source = await memory.remember('WREN-30', { type: 'episodic', scope: 'conversation', scopeId: key });
    const page: WikiPage = { id: 'entities/birds', type: 'entity', summary: '', updated: '', sources: [source.id], body: 'SLOW-PAGE', links: [] };
    try {
      const writing = wiki.runScope(key, () => wiki.storeFor(key).writePage(page));
      await within(inside, 'the embedding model to be asked');
      // Alice's deletion holds the barrier exclusively on the pool's one connection: the compile's page write holds
      // neither while its chunk is embedded.
      const report = await within(
        forgetUserMemory({ memory, wiki: NO_PAGES, subject: ALICE, agentId: AGENT }),
        'the deletion while the embedding model runs',
      );
      expect(report.complete).toBe(true);
      go();
      await within(writing, 'the compile');
      expect((await memory.readPageRow(key, 'entities/birds'))?.content).toContain('SLOW-PAGE');
    } finally {
      go();
    }
  });

  it(gateTitle('B6', 'a guarded write of words the key holds already asks the embedding model for nothing', 'postgres'), async () => {
    const adapter = await postgres(newSchema(), 1);
    const embedded: string[] = [];
    const memory = await Memory.createWithAdapter(adapter, {
      brainId: AGENT,
      graph: false,
      selfImprove: false,
      forgotten: { copy: await sqliteCopy(), key: { current: 'k1' } },
      leaveAdapterOpen: true,
      embeddings: { provider: 'fixture', dimensions: 2 },
      embed: async (text: string) => {
        embedded.push(text);
        return [1, 0];
      },
    });
    memories.push(memory);
    memory.guardSubjectWrites(<T>(subject: SuppressionSubject, run: () => Promise<T>, takeBack: (result: T) => Promise<void>) =>
      guardedWrite(memory.forgotten!, subject, run, takeBack),
    );
    const options = { type: 'episodic' as const, scope: 'conversation' as const, scopeId: conversationScopeKey(AGENT, BOB), metadata: { subject: BOB } };
    const first = await within(memory.remember('TWICE', options), 'the first write');
    const second = await within(memory.remember('TWICE', options), 'the second write');
    expect(second.id).toBe(first.id);
    expect(embedded).toEqual(['TWICE']);
  });

  it(gateTitle('B5', "a copy on the store's own table, through a second adapter over one one-connection pool, is refused at once", 'postgres'), async () => {
    const schema = newSchema();
    await admin.exec(`CREATE SCHEMA "${schema}"`);
    const pool = new Pool({ connectionString: POSTGRES_URL, max: 1, connectionTimeoutMillis: 5_000, options: `-c search_path=${schema}` });
    pools.push(pool);
    const [primary, copy] = await Promise.all(
      [0, 1].map(async () => {
        const adapter = createPostgresAdapter({ pool } as unknown as Parameters<typeof createPostgresAdapter>[0]);
        await adapter.open();
        adapters.push(adapter);
        return adapter;
      }),
    );
    assertBackend(primary, 'postgres');
    const started = Date.now();
    // Each side is read in a statement of its own: the check never holds the pool's one connection while it asks for it.
    await expect(ForgottenLedger.open({ primary, copy })).rejects.toMatchObject({ code: 'COPY_UNAVAILABLE' });
    expect(Date.now() - started).toBeLessThan(4_000);
    // The pool still answers, and no ledger row was written.
    expect(await primary.all("SELECT hash FROM agentos_learning_forgotten WHERE hash NOT LIKE 'x1:%'")).toEqual([]);
  });

  it(gateTitle('B5', 'a copy in another database of the same cluster pairs on one connection a side, and an open beside a guarded write finishes', 'postgres'), async () => {
    const schema = newSchema();
    const database = `wiki_pg_copy_${RUN}`;
    await admin.exec(`CREATE DATABASE "${database}"`);
    databases.push(database);
    const copyUrl = new URL(POSTGRES_URL);
    copyUrl.pathname = `/${database}`;
    const primary = await postgres(schema, 1);
    const copy = await postgres(schema, 1, copyUrl.href);
    const key = { current: 'k1' };
    const ledger = await within(ForgottenLedger.open({ primary, copy, key }), 'the pair to open');
    expect((await within(ledger.markForgotten(ALICE), 'the tombstone')).written).toBe(true);
    expect(await ledger.isForgotten(ALICE)).toBe(true);
    expect(Number((await copy.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM agentos_learning_forgotten WHERE hash = 'c1:copy'"))?.n)).toBe(1);

    // A guarded write holds the store's one connection and reads the copy; an open beside it reads each side in
    // statements of its own, so neither waits on a connection the other holds.
    const [written, beside] = await within(
      Promise.all([
        guardedWrite(ledger, BOB, async () => 'kept', async () => undefined),
        ForgottenLedger.open({ primary, copy, key }),
      ]),
      'a guarded write and an open beside it',
    );
    expect(written).toEqual({ status: 'written', result: 'kept' });
    expect(await beside.isForgotten(ALICE)).toBe(true);
    expect(await guardedWrite(beside, ALICE, async () => 'kept', async () => undefined)).toEqual({ status: 'refused' });
  });

  it(gateTitle('B5', "the wiki field's placement check refuses a copy on the store's own cluster or held in memory, and admits one on another cluster and a native SQLite file", 'postgres'), async () => {
    const schema = newSchema();
    const database = `wiki_pg_place_${RUN}`;
    await admin.exec(`CREATE DATABASE "${database}"`);
    databases.push(database);
    const sameClusterUrl = new URL(POSTGRES_URL);
    sameClusterUrl.pathname = `/${database}`;
    const store = await postgres(schema, 1);
    // Another database of the store's cluster: a restore of the cluster takes it back with the store.
    const sameCluster = await postgres(schema, 1, sameClusterUrl.href);
    await expect(checkWikiCopyPlacement(store, sameCluster)).rejects.toMatchObject({ code: 'WIKI_BACKEND_UNPROVED' });
    // The store's own database through a second adapter: the same cluster too.
    await expect(checkWikiCopyPlacement(store, await postgres(schema, 1))).rejects.toMatchObject({ code: 'WIKI_BACKEND_UNPROVED' });
    // An independent cluster, whose database and schema are named alike.
    await expect(checkWikiCopyPlacement(store, await postgres(schema, 1, COPY_CLUSTER_URL))).resolves.toBeUndefined();
    // A native SQLite file opened for a PostgreSQL store's copy.
    const { adapter: native } = await openForgottenCopy({ path: path.join(folder(), 'forgotten.sqlite'), native: true });
    adapters.push(native);
    expect(native.kind).toBe('better-sqlite3');
    await expect(checkWikiCopyPlacement(store, native)).resolves.toBeUndefined();
    // A native database held in memory is gone when its adapter closes: refused, passed in or opened by path.
    await expect(openForgottenCopy({ path: ':memory:', native: true })).rejects.toMatchObject({ code: 'WIKI_BACKEND_UNPROVED' });
    const inMemory = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'], quiet: true });
    adapters.push(inMemory);
    expect(inMemory.kind).toBe('better-sqlite3');
    await expect(checkWikiCopyPlacement(store, inMemory)).rejects.toMatchObject({ code: 'WIKI_BACKEND_UNPROVED' });
    // A sql.js copy of a PostgreSQL store is refused.
    const sqljs = await resolveStorageAdapter({ filePath: path.join(folder(), 'forgotten-sqljs.sqlite'), priority: ['sqljs'], quiet: true });
    adapters.push(sqljs);
    expect(sqljs.kind).toBe('sqljs');
    await expect(checkWikiCopyPlacement(store, sqljs)).rejects.toMatchObject({ code: 'WIKI_BACKEND_UNPROVED' });
  });

  it(gateTitle('B5', "the wiki field's placement check refuses a store whose role may not read its cluster's identifier", 'postgres'), async () => {
    const role = `wiki_pg_noctl_${RUN}`;
    await admin.exec(`CREATE ROLE "${role}" LOGIN PASSWORD 'wiki-probe'`);
    const granted = async (): Promise<boolean> =>
      Boolean((await admin.get<{ ok: boolean }>("SELECT has_function_privilege(?, 'pg_control_system()', 'EXECUTE') AS ok", [role]))?.ok);
    // The function is open to every role by default: it is taken from PUBLIC for this case, and given back after it.
    const revoked = await granted();
    if (revoked) await admin.exec('REVOKE EXECUTE ON FUNCTION pg_control_system() FROM PUBLIC');
    let narrow: StorageAdapter | undefined;
    try {
      expect(await granted()).toBe(false);
      const url = new URL(POSTGRES_URL);
      url.username = role;
      url.password = 'wiki-probe';
      narrow = createPostgresAdapter({ connectionString: url.href, max: 1, connectionTimeoutMillis: 5_000, typeParsers: { int8: 'number' } });
      await narrow.open();
      assertBackend(narrow, 'postgres');
      // The connection the check reads through is the one that may not run the function.
      expect((await narrow.get<{ ok: boolean }>("SELECT has_function_privilege('pg_control_system()', 'EXECUTE') AS ok"))?.ok).toBe(false);
      await expect(checkWikiCopyPlacement(narrow, await postgres(newSchema(), 1, COPY_CLUSTER_URL))).rejects.toMatchObject({
        code: 'WIKI_BACKEND_UNPROVED',
      });
    } finally {
      await narrow?.close().catch(() => undefined);
      if (revoked) await admin.exec('GRANT EXECUTE ON FUNCTION pg_control_system() TO PUBLIC');
      await admin.exec(`DROP ROLE IF EXISTS "${role}"`);
    }
  });

  it(gateTitle('B5', 'a copy on another cluster whose database and schema are named alike pairs with the store', 'postgres'), async () => {
    const schema = newSchema();
    const primary = await postgres(schema, 1);
    const copy = await postgres(schema, 1, COPY_CLUSTER_URL);
    const ledger = await within(ForgottenLedger.open({ primary, copy, key: { current: 'k1' } }), 'the pair to open');
    expect((await within(ledger.markForgotten(ALICE), 'the tombstone')).written).toBe(true);
    // Both clusters hold the tombstone: the copy is a second database, never a second view of the first.
    for (const side of [primary, copy]) {
      const rows = await side.all<{ hash: string }>("SELECT hash FROM agentos_learning_forgotten WHERE hash NOT LIKE '%:%'");
      expect(rows).toHaveLength(1);
    }
  });
});
