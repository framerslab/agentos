/**
 * @file wiki.sqlite.e2e.test.ts
 * The SQLite proofs of per-user wiki memory, on real files through the library's own calls. The suite runs in two
 * passes of the `Wiki memory / SQLite` job: `native` (better-sqlite3, which Test & Lint runs too) and
 * `sqljs-node-single` (the native binding hidden, so every open falls back to sql.js). Each proof case is titled with
 * its proof and the pass (`[B5 native] ...`) and checks the adapter it writes through.
 *
 * - B5: a SQLite connection wiki memory uses gets `secure_delete` set and read back before any content write, and a
 *   connection that does not keep it is refused before any write; a checkpoint another reader holds is reported
 *   unreached (sql.js keeps one handle to its file, so no reader holds it).
 * - B3: a person's deletion over a borrowed connection leaves none of their words in the file's bytes; a host's
 *   SqlLearningStore gets `secure_delete` through its adapter and a forgotten learner's row leaves no bytes behind,
 *   while any other learning store is refused.
 * - B6: the write barrier: shared holders run together, an exclusive holder runs alone, two leases of one store share
 *   one barrier, another store never shares its lock, and a holder that awaits a ledger step returns.
 * - The copy opener keeps borrowed adapters open, checks a sql.js copy against its primary before it can write,
 *   and leaves the store alone when the copy refuses a ledger write.
 * - The backend of an adapter is named from its kind, and no backend is admitted yet.
 *
 * A file's bytes are read only after the adapter has flushed to it: the native pass checkpoints the write-ahead log,
 * and sql.js saves its image after every statement outside a transaction.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = vi.fn(actual.existsSync);
  return { ...actual, existsSync, default: { ...actual, existsSync } };
});

const inodeOverrides = vi.hoisted(() => new Map<string, bigint>());
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stat = async (file: fs.PathLike, options?: { bigint?: boolean }) => {
    const result = await actual.stat(file, options);
    const inode = typeof file === 'string' ? inodeOverrides.get(file) : undefined;
    if (inode !== undefined) Object.assign(result, { ino: options?.bigint ? inode : Number(inode) });
    return result;
  };
  return { ...actual, stat, default: { ...actual, stat } };
});

import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { openWikiStore, type WikiStoreLease } from '../../../../api/runtime/wikiBrain.js';
import { resetLoggerFactory, setLogger } from '../../../../core/logging/loggerFactory.js';
import { InMemoryLearningStore } from '../../../learning/store/InMemoryLearningStore.js';
import { SqlLearningStore } from '../../../learning/store/SqlLearningStore.js';
import { SqlHnswIndexStorage } from '../../../rag/vector-search/SqlHnswIndexStorage.js';
import { Memory } from '../../io/facade/Memory.js';
import { forgetUserMemory, reapplyTombstones, type ForgetUserMemoryOptions } from '../../io/forgetUserMemory.js';
import { sweepRetention } from '../../io/retentionSweep.js';
import { correctSubjectMemory } from '../../io/userMemoryExport.js';
import { attachMemoryWiki } from '../../io/attachMemoryWiki.js';
import { UserWikiStore } from '../../../substrate/memory/wiki/UserWikiStore.js';
import type { WikiPage } from '../../../substrate/memory/wiki/types.js';
import { conversationScopeKey } from '../../retrieval/store/conversationScopeKey.js';
import { deleteTraceRows } from '../../retrieval/store/tracePersistence.js';
import {
  ADMITTED_WIKI_BACKENDS,
  admitWikiBackend,
  checkLearningStoreReachable,
  classifyBackend,
  ensureSecureDelete,
} from '../backendAdmission.js';
import { ForgottenLedger, type SuppressionSubject } from '../ForgottenLedger.js';
import { openForgottenCopy } from '../forgottenCopy.js';
import { writeBarrierFor } from '../writeBarrier.js';
import { assertBackend, assertPassReady, gateTitle, PASS, SQLITE_KIND } from './helpers/backendPass.js';

const AGENT = 'agent-1';
const ALICE: SuppressionSubject = { kind: 'user', id: 'alice' };
const aliceKey = conversationScopeKey(AGENT, { kind: 'user', id: 'alice' });
const bobKey = conversationScopeKey(AGENT, { kind: 'user', id: 'bob' });

const dirs: string[] = [];
const adapters: StorageAdapter[] = [];
const leases: WikiStoreLease[] = [];
const memories: Memory[] = [];
let events: Array<Record<string, unknown>>;

beforeAll(assertPassReady);

beforeEach(() => {
  events = [];
  setLogger(pino({ level: 'debug', base: undefined }, { write(line: string) { events.push(JSON.parse(line)); } }));
});

afterEach(async () => {
  resetLoggerFactory();
  inodeOverrides.clear();
  while (memories.length) await memories.pop()!.close().catch(() => undefined);
  while (leases.length) await leases.pop()!.close().catch(() => undefined);
  while (adapters.length) await adapters.pop()!.close().catch(() => undefined);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A new folder of this case's own, removed after it. */
function folder(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-sqlite-'));
  dirs.push(dir);
  return dir;
}

/** A SQLite connection on a file of the case's own, opened as the library opens one: better-sqlite3, else sql.js. */
async function sqlite(name = 'host.sqlite'): Promise<{ adapter: StorageAdapter; file: string }> {
  const file = path.join(folder(), name);
  const adapter = await resolveStorageAdapter({ filePath: file, priority: ['better-sqlite3', 'sqljs'], quiet: true });
  adapters.push(adapter);
  assertBackend(adapter);
  return { adapter, file };
}

/** A lease of a connection the case holds, closed after it. */
async function lease(adapter: StorageAdapter, wikiBrainId = 'wiki-1'): Promise<WikiStoreLease> {
  const leased = await openWikiStore({ store: { adapter }, wikiBrainId });
  leases.push(leased);
  return leased;
}

/** What `PRAGMA secure_delete` answers on a connection: 0 off, 1 on. */
async function secureDeleteOf(adapter: StorageAdapter): Promise<number> {
  const row = await adapter.get<Record<string, unknown>>('PRAGMA secure_delete');
  return Number(Object.values(row!)[0]);
}

/** Moves what a native connection holds in its write-ahead log into the file; sql.js has saved its image already. */
async function flush(adapter: StorageAdapter): Promise<void> {
  if (adapter.kind === 'better-sqlite3') await adapter.get('PRAGMA wal_checkpoint(TRUNCATE)');
}

/** Whether the bytes of the file, or of its write-ahead log, hold `text`. */
function bytesHold(file: string, text: string): boolean {
  const holds = (one: string): boolean => fs.existsSync(one) && fs.readFileSync(one).includes(text);
  return holds(file) || holds(`${file}-wal`);
}

/** The adapter with one of its methods replaced, every other call passed through to it. */
function withMethod<K extends keyof StorageAdapter>(adapter: StorageAdapter, name: K, replaced: StorageAdapter[K]): StorageAdapter {
  return new Proxy(adapter, {
    get(target, prop) {
      if (prop === name) return replaced;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** An adapter that is nothing but a kind, capabilities and the file it was opened on, for the checks that read no more. */
function shaped(kind: string, capabilities: string[] = ['transactions', 'persistence'], filePath?: string): StorageAdapter {
  return { kind, capabilities: new Set(capabilities), ...(filePath === undefined ? {} : { filePath }) } as unknown as StorageAdapter;
}

const refusals = () => events.filter(({ event }) => event === 'memory.wiki_refused');

/** The facade a deletion runs on: the lease's wiki Brain over the case's own connection, with a tombstone copy. */
async function facadeOn(leased: WikiStoreLease, persistHnswInAdapter = false): Promise<Memory> {
  const { adapter: copy } = await sqlite('copy.sqlite');
  const memory = await Memory.fromBrain(leased.wikiBrain, {
    persistHnswInAdapter,
    graph: false,
    selfImprove: false,
    decay: false,
    forgotten: { copy: (await openForgottenCopy({ adapter: copy, primary: leased.adapter })).adapter },
  });
  memories.push(memory);
  return memory;
}

/** Deletes alice for good: the store's own pass, with no pages of hers. */
const forgetAlice = (memory: Memory) =>
  forgetUserMemory({
    memory,
    wiki: { storeFor: () => ({ listPages: async () => [], deletePage: async () => undefined }) },
    subject: ALICE,
    agentId: AGENT,
  });

describe('secure deletion on a SQLite connection wiki memory uses', () => {
  it(gateTitle('B5', 'a borrowed SQLite connection gets secure_delete set and read back before any content write'), async () => {
    const { adapter } = await sqlite();
    await adapter.exec('PRAGMA secure_delete = OFF');
    expect(await secureDeleteOf(adapter)).toBe(0);

    await ensureSecureDelete(adapter);
    expect(await secureDeleteOf(adapter)).toBe(1);

    // A lease of the connection sets it too, before its first Brain view writes a table.
    await adapter.exec('PRAGMA secure_delete = OFF');
    const leased = await lease(adapter);
    expect(leased.ownership).toBe('borrowed');
    expect(await secureDeleteOf(adapter)).toBe(1);

    // The host turns it off while the lease is open: the next lease of the connection sets it again.
    await adapter.exec('PRAGMA secure_delete = OFF');
    await lease(adapter, 'wiki-2');
    expect(await secureDeleteOf(adapter)).toBe(1);
    expect(refusals()).toEqual([]);
  });

  it(gateTitle('B5', 'a connection that does not keep secure_delete on is refused before any write'), async () => {
    const { adapter } = await sqlite();
    const refusing = withMethod(adapter, 'exec', async (script: string) => {
      if (/secure_delete/i.test(script)) throw new Error('the pragma is not accepted here');
      return adapter.exec(script);
    });
    const ignoring = withMethod(adapter, 'get', (async (statement: string, parameters?: unknown) =>
      /^PRAGMA secure_delete$/i.test(statement.trim())
        ? { secure_delete: 0 }
        : adapter.get(statement, parameters as never)) as unknown as StorageAdapter['get']);

    await expect(ensureSecureDelete(refusing)).rejects.toMatchObject({ name: 'WikiMemoryError', code: 'WIKI_BACKEND_UNPROVED' });
    await expect(ensureSecureDelete(ignoring)).rejects.toMatchObject({ code: 'WIKI_BACKEND_UNPROVED' });
    await expect(openWikiStore({ store: { adapter: refusing }, wikiBrainId: 'wiki-1' })).rejects.toMatchObject({
      code: 'WIKI_BACKEND_UNPROVED',
    });
    const { adapter: primary } = await sqlite('primary.sqlite');
    await primary.exec('PRAGMA secure_delete = ON');
    await expect(openForgottenCopy({ adapter: ignoring, primary })).rejects.toMatchObject({ code: 'WIKI_BACKEND_UNPROVED' });

    // The lease wrote nothing: the file holds no table.
    expect(await adapter.all("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
    expect(refusals()).toEqual(Array(4).fill(expect.objectContaining({ code: 'WIKI_BACKEND_UNPROVED' })));
    expect(JSON.stringify(refusals())).not.toContain('host.sqlite');
  });

  it(
    PASS === 'native'
      ? gateTitle('B5', 'a checkpoint another reader holds is reported unreached, and the deletion incomplete')
      : gateTitle('B5', 'sql.js keeps one handle, so no reader holds its checkpoint, and the deletion completes'),
    async () => {
      const { adapter, file } = await sqlite();
      if (PASS === 'native') {
        await adapter.exec('PRAGMA journal_mode = WAL');
        // The checkpoint answers busy at once rather than waiting for the reader.
        await adapter.exec('PRAGMA busy_timeout = 0');
      }
      const memory = await facadeOn(await lease(adapter));
      await memory.remember('Alice keeps the code QZXV-2210.', { scope: 'conversation', scopeId: aliceKey });

      if (PASS === 'native') {
        const reader = await resolveStorageAdapter({ filePath: file, priority: ['better-sqlite3'], quiet: true });
        adapters.push(reader);
        assertBackend(reader);
        await reader.exec('BEGIN');
        await reader.get('SELECT count(*) AS n FROM memory_traces');
        try {
          const report = await forgetAlice(memory);
          expect(report.stores).toContainEqual(expect.objectContaining({ store: 'write-ahead log', reached: false }));
          expect(report.parts).toContainEqual(expect.objectContaining({ part: 'store', reached: false }));
          expect(report.complete).toBe(false);
        } finally {
          await reader.exec('ROLLBACK');
        }
        return;
      }

      assertBackend(adapter);
      // sql.js offers no second connection to the file: its image is the one this adapter saves.
      expect(adapter.capabilities.has('wal')).toBe(false);
      expect(adapter.capabilities.has('concurrent')).toBe(false);
      const report = await forgetAlice(memory);
      expect(report.stores.filter(({ store }) => store === 'write-ahead log')).not.toContainEqual(
        expect.objectContaining({ reached: false }),
      );
      expect(report.complete).toBe(true);
    },
  );
});

describe("a person's deletion on a SQLite connection", () => {
  it(gateTitle('B3', "a deletion over a borrowed connection leaves none of the person's words in the file"), async () => {
    const { adapter, file } = await sqlite();
    const memory = await facadeOn(await lease(adapter));
    await memory.remember('Alice keeps the code QZXV-7731.', { scope: 'conversation', scopeId: aliceKey });
    await memory.remember('Bob keeps a copper kettle.', { scope: 'conversation', scopeId: bobKey });
    await flush(adapter);
    // The file is the one the connection writes: both people's words are in it.
    expect(bytesHold(file, 'QZXV-7731')).toBe(true);
    expect(bytesHold(file, 'copper kettle')).toBe(true);

    const report = await forgetAlice(memory);

    expect(report.complete).toBe(true);
    expect(await adapter.all("SELECT id FROM memory_traces WHERE content LIKE '%QZXV-7731%'")).toEqual([]);
    expect(await memory.recall('QZXV', { scope: 'conversation', scopeId: aliceKey })).toEqual([]);
    expect(await memory.isForgotten(ALICE)).toBe(true);
    await flush(adapter);
    expect(bytesHold(file, 'QZXV-7731')).toBe(false);
    expect(bytesHold(file, 'copper kettle')).toBe(true);
  });

  it("does not place the deletes behind a write of the person that started while the deletion waited for the ledger", async () => {
    const { adapter } = await sqlite();
    const memory = await facadeOn(await lease(adapter));
    await memory.remember('Alice keeps the code QZXV-8842.', { scope: 'conversation', scopeId: aliceKey });
    const ledger = memory.forgotten!;
    // A write of alice starts once the deletion has read its wait, while it waits to enter the ledger's section.
    let running = 0;
    const exclusively = ledger.exclusively.bind(ledger);
    vi.spyOn(ledger, 'exclusively').mockImplementation(((work: () => Promise<unknown>) => {
      running = 1;
      return exclusively(work);
    }) as typeof ledger.exclusively);
    // Her turn holds what is placed on it until that write is released.
    let release!: () => void;
    const writeLands = new Promise<void>((resolve) => {
      release = resolve;
    });
    let placed = 0;

    const report = await forgetUserMemory({
      memory,
      wiki: { storeFor: () => ({ listPages: async () => [], deletePage: async () => undefined }) },
      subject: ALICE,
      agentId: AGENT,
      drain: async () => ({ drained: 0, pendingAtDeadline: 0 }),
      runningSinceDrain: () => running,
      onChain: async (work) => {
        placed += 1;
        await writeLands;
        return work();
      },
    });
    release();

    // The deletes ran at once rather than behind the write, which the report counts as running at the deadline.
    expect(placed).toBe(0);
    expect(report.pendingAtDeadline).toBe(1);
    expect(report.complete).toBe(false);
    expect(await adapter.all("SELECT id FROM memory_traces WHERE content LIKE '%QZXV-8842%'")).toEqual([]);
    expect(await memory.isForgotten(ALICE)).toBe(true);
  });

  it(gateTitle('B3', "a host's SqlLearningStore deletes a forgotten learner's row with no bytes left behind"), async () => {
    const { adapter, file } = await sqlite('learning.sqlite');
    await adapter.exec('PRAGMA secure_delete = OFF');
    const store = new SqlLearningStore({ adapter });

    expect(await checkLearningStoreReachable(store)).toBe(adapter);
    expect(await secureDeleteOf(adapter)).toBe(1);

    await store.putSessionRow({
      namespace: 'learning-1',
      agentKey: AGENT,
      sessionId: 'session-QZXV-4410',
      userId: 'alice',
      kind: 'learner',
      personaId: 'persona-1',
      conversationIds: [],
      brainIds: [],
      startedAt: '2026-01-01T00:00:00.000Z',
      version: 1,
    });
    await flush(adapter);
    expect(bytesHold(file, 'QZXV-4410')).toBe(true);

    expect((await store.deleteUserRows('learning-1', 'alice')).sessions).toBe(1);
    await flush(adapter);
    expect(bytesHold(file, 'QZXV-4410')).toBe(false);

    // No store passed: nothing to check. A store whose deletes cannot be proved is refused.
    expect(await checkLearningStoreReachable(undefined)).toBeUndefined();
    await expect(checkLearningStoreReachable(new InMemoryLearningStore())).rejects.toMatchObject({
      code: 'WIKI_BACKEND_UNPROVED',
    });
    expect(refusals()).toEqual([expect.objectContaining({ code: 'WIKI_BACKEND_UNPROVED' })]);
  });
});

describe('the tombstone copy opened from an adapter', () => {
  it('leaves newer primary rows on disk when passed a stale sql.js handle', async () => {
    const file = path.join(folder(), 'primary.sqlite');
    const open = async () => {
      const adapter = await resolveStorageAdapter({ filePath: file, priority: ['sqljs'], quiet: true });
      adapters.push(adapter);
      expect(adapter.kind).toBe('sqljs');
      return adapter;
    };
    const primary = await open();
    await primary.exec('CREATE TABLE records (value TEXT)');
    const stale = await open();
    await primary.run('INSERT INTO records VALUES (?)', ['saved-after-second-open']);

    const refused = await openForgottenCopy({ adapter: stale }).catch((error: unknown) => error);
    const disk = await open();
    expect(await disk.all('SELECT value FROM records')).toEqual([{ value: 'saved-after-second-open' }]);
    expect(refused).toMatchObject({ code: 'COPY_UNAVAILABLE' });
    await expect(openForgottenCopy({ adapter: stale, primary })).rejects.toMatchObject({ code: 'COPY_UNAVAILABLE' });
  });

  it('keeps the copy adapter open and leaves the store alone when the copy refuses a write', async () => {
    const { adapter: primary } = await sqlite('primary.sqlite');
    const { adapter: held } = await sqlite('copy.sqlite');
    await primary.exec('PRAGMA secure_delete = ON');
    await held.exec('PRAGMA secure_delete = OFF');
    const existsSync = vi.mocked(fs.existsSync);

    existsSync.mockClear();
    const copy = await openForgottenCopy({ adapter: held, primary });
    expect(existsSync).not.toHaveBeenCalled();
    expect(copy).toEqual({ adapter: held, owned: false });
    expect(await secureDeleteOf(held)).toBe(1);

    // The path form reads the file system and gives its caller the adapter to close.
    const ownedPath = path.join(folder(), 'owned.sqlite');
    const owned = await openForgottenCopy({ path: ownedPath });
    adapters.push(owned.adapter);
    expect(existsSync).toHaveBeenCalledWith(ownedPath);
    expect(owned).toMatchObject({ owned: true, existed: false });

    // A copy whose write fails: the store, written after its copy, is left as it was.
    let refuse = false;
    const flaky = withMethod(held, 'transaction', (<T>(fn: (trx: StorageAdapter) => Promise<T>) =>
      refuse ? Promise.reject(new Error('the copy is held')) : held.transaction(fn)) as unknown as StorageAdapter['transaction']);
    const ledger = await ForgottenLedger.open({ primary, copy: (await openForgottenCopy({ adapter: flaky, primary })).adapter });
    const before = await primary.all('SELECT hash FROM agentos_learning_forgotten ORDER BY hash');
    refuse = true;
    await expect(ledger.markForgotten(ALICE)).rejects.toThrow();
    expect(await primary.all('SELECT hash FROM agentos_learning_forgotten ORDER BY hash')).toEqual(before);

    // Neither opener closed the adapter it was given.
    expect(await held.get('SELECT 1 AS one')).toEqual({ one: 1 });

    // The store's own adapter is no copy of it.
    await expect(ForgottenLedger.open({ primary, copy: primary })).rejects.toMatchObject({ code: 'COPY_UNAVAILABLE' });
  });
});

describe('the backend of an adapter', () => {
  it('names a SQLite adapter by its kind, refuses one it cannot prove, and admits no backend yet', async () => {
    const { adapter } = await sqlite();
    expect(adapter.kind).toBe(SQLITE_KIND);
    expect(await classifyBackend(adapter)).toBe(PASS === 'sqljs-node-single' ? 'sqljs-node-single' : 'native-sqlite');

    expect(await classifyBackend(shaped('better-sqlite3'))).toBe('native-sqlite');
    expect(await classifyBackend(shaped('sqljs', undefined, '/stores/memory.sqlite'))).toBe('sqljs-node-single');
    expect(await classifyBackend(shaped('postgres'))).toBe('postgres');
    // A sql.js database held in memory saves to no file, whatever the adapter's capabilities say.
    const inMemory = await resolveStorageAdapter({ filePath: ':memory:', priority: ['sqljs'], quiet: true });
    adapters.push(inMemory);
    const unprovable = [
      inMemory,
      shaped('sqljs'),
      shaped('sqljs', ['transactions'], '/stores/memory.sqlite'),
      shaped('indexeddb'),
      shaped('capacitor'),
      shaped('a-new-kind'),
    ];
    for (const unproved of unprovable) {
      await expect(classifyBackend(unproved)).rejects.toMatchObject({ code: 'WIKI_BACKEND_UNPROVED' });
    }

    expect(ADMITTED_WIKI_BACKENDS).toEqual([]);
    await expect(admitWikiBackend(adapter, 'borrowed')).rejects.toMatchObject({ code: 'WIKI_BACKEND_UNPROVED' });
    expect(refusals()).toHaveLength(unprovable.length + 1);
    // Refused before any write.
    expect(await adapter.all("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
  });

  it('refuses a second sql.js handle to a file a lease holds', async () => {
    const file = path.join(folder(), 'leased.sqlite');
    const leased = await openWikiStore({ store: { path: file }, wikiBrainId: 'wiki-1' });
    assertBackend(leased.adapter);
    const second = await resolveStorageAdapter({ filePath: file, priority: ['sqljs'], quiet: true });
    try {
      await expect(openWikiStore({ store: { adapter: second }, wikiBrainId: 'wiki-1' })).rejects.toMatchObject({
        code: 'WIKI_STORE_INVALID',
      });
    } finally {
      await leased.close();
      await second.close();
    }
  });
});

describe('the write barrier of a SQLite store', () => {
  /** Lets every callback the event loop has queued run. */
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  if (PASS === 'native') {
    it(gateTitle('B6', 'leases through hard links to one native SQLite file share a write barrier'), async () => {
      const { adapter, file } = await sqlite();
      const first = await lease(adapter);
      // Finish the first connection's WAL work before the alias opens with its own sidecar paths.
      await flush(adapter);
      await adapter.exec('PRAGMA journal_mode = DELETE');
      const alias = path.join(path.dirname(file), 'alias.sqlite');
      fs.linkSync(file, alias);
      const linked = await resolveStorageAdapter({ filePath: alias, priority: ['better-sqlite3'], quiet: true });
      adapters.push(linked);
      assertBackend(linked);
      const second = await lease(linked);

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let left = false;
      const exclusive = writeBarrierFor(first).exclusive(async () => {
        await gate;
        left = true;
      });
      const shared = writeBarrierFor(second).shared(async () => left);
      await settle();
      release();
      expect(await shared).toBe(true);
      await exclusive;
      expect(second.key).toBe(first.key);
    });

    it(gateTitle('B6', 'owned paths with matching options reuse one adapter through a hard link'), async () => {
      const file = path.join(folder(), 'primary.sqlite');
      const first = await openWikiStore({ store: { path: file }, wikiBrainId: 'wiki-1' });
      leases.push(first);
      assertBackend(first.adapter);
      const alias = path.join(path.dirname(file), 'alias.sqlite');
      fs.linkSync(file, alias);
      const second = await openWikiStore({ store: { path: alias }, wikiBrainId: 'wiki-2' });
      leases.push(second);
      expect(second.adapter).toBe(first.adapter);
      expect(second.key).toBe(first.key);
    });

    it(gateTitle('B6', 'distinct files with inode numbers that round alike keep separate owned adapters'), async () => {
      const dir = fs.realpathSync(folder());
      const firstFile = path.join(dir, 'first.sqlite');
      const secondFile = path.join(dir, 'second.sqlite');
      // The connections and files are real. The filesystem fixture supplies inode numbers JavaScript would round.
      inodeOverrides.set(firstFile, 9007199254740992n);
      inodeOverrides.set(secondFile, 9007199254740993n);

      const first = await openWikiStore({ store: { path: firstFile }, wikiBrainId: 'wiki-1' });
      leases.push(first);
      await first.adapter.exec('CREATE TABLE first_only (value TEXT)');
      const second = await openWikiStore({ store: { path: secondFile }, wikiBrainId: 'wiki-2' });
      leases.push(second);

      expect(second.adapter).not.toBe(first.adapter);
      expect(second.key).not.toBe(first.key);
      expect(await second.adapter.all("SELECT name FROM sqlite_master WHERE name = 'first_only'")).toEqual([]);
    });
  }

  it(gateTitle('B6', 'shared holders run together and an exclusive holder runs alone, before the holders after it'), async () => {
    const { adapter } = await sqlite();
    const leased = await lease(adapter);
    assertBackend(leased.adapter);
    const barrier = writeBarrierFor(leased);
    const order: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });

    const first = barrier.shared(async (db) => {
      expect(db).toBe(adapter);
      order.push('shared 1 in');
      await gate;
      order.push('shared 1 out');
    });
    const second = barrier.shared(async () => {
      order.push('shared 2 in');
      await gate;
      order.push('shared 2 out');
    });
    const alone = barrier.exclusive(async () => {
      order.push('exclusive');
    });
    const later = barrier.shared(async () => {
      order.push('shared 3');
    });
    await settle();
    // The exclusive holder waits for both, and the shared holder after it waits for it.
    expect(order).toEqual(['shared 1 in', 'shared 2 in']);

    open();
    await Promise.all([first, second, alone, later]);
    expect(order).toEqual(['shared 1 in', 'shared 2 in', 'shared 1 out', 'shared 2 out', 'exclusive', 'shared 3']);
  });

  it(gateTitle('B6', 'two leases of one store share its barrier, and another store never shares its lock'), async () => {
    const { adapter, file } = await sqlite();
    const one = await lease(adapter, 'wiki-1');
    const two = await lease(adapter, 'wiki-2');
    expect(two.key).toBe(one.key);
    const { adapter: otherAdapter } = await sqlite('other.sqlite');
    const other = await lease(otherAdapter);
    expect(other.key).not.toBe(one.key);
    if (PASS === 'native') {
      // A second native connection to the same file is the same store: its lease shares the key, and the barrier.
      const secondHandle = await resolveStorageAdapter({ filePath: file, priority: ['better-sqlite3'], quiet: true });
      adapters.push(secondHandle);
      assertBackend(secondHandle);
      expect((await lease(secondHandle)).key).toBe(one.key);
    }

    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let done = false;
    const held = writeBarrierFor(one).exclusive(async () => {
      await gate;
      done = true;
    });
    // The other store's exclusive holder runs while this store's waits.
    await expect(writeBarrierFor(other).exclusive(async () => 'ran')).resolves.toBe('ran');
    const twin = writeBarrierFor(two).shared(async () => done);
    await settle();
    open();
    expect(await twin).toBe(true);
    await held;
  });

  it(gateTitle('B6', 'a holder that awaits a ledger step inside exclusive() returns'), async () => {
    const { adapter } = await sqlite();
    const leased = await lease(adapter);
    const { adapter: held } = await sqlite('copy.sqlite');
    const copy = await openForgottenCopy({ adapter: held, primary: adapter });
    const ledger = await ForgottenLedger.open({ primary: adapter, copy: copy.adapter });
    const barrier = writeBarrierFor(leased);

    await expect(barrier.exclusive(async () => (await ledger.markForgotten(ALICE)).written)).resolves.toBe(true);
    expect(await ledger.isForgotten(ALICE)).toBe(true);
    // The barrier is free again.
    await expect(barrier.shared(async () => 'free')).resolves.toBe('free');
  });

  it('gives a PostgreSQL store a barrier without touching the database before a holder runs', () => {
    // The table lock itself is proved against a real database in the PostgreSQL pass (wiki.postgres.e2e.test.ts).
    const barrier = writeBarrierFor({ key: 'postgres-store', adapter: shaped('postgres') });
    expect(typeof barrier.shared).toBe('function');
    expect(typeof barrier.exclusive).toBe('function');
    expect(refusals()).toHaveLength(0);
  });
});

function wikiFor(memory: Memory) {
  const storeFor = (scopeId: string) => new UserWikiStore({ scopeId, pages: memory, chunk: (text) => [{ text }] });
  const bob = storeFor(bobKey);
  return { storeFor: (scopeId: string) => scopeId === bobKey ? bob : storeFor(scopeId) };
}

describe('a page listing a trace under another key', () => {
  async function sharedSource() {
    const { adapter } = await sqlite();
    const leased = await lease(adapter);
    const memory = await facadeOn(leased);
    const wiki = wikiFor(memory);
    const hers = await memory.remember('Lark', { scope: 'conversation', scopeId: aliceKey });
    const his = await memory.remember('Wren', { scope: 'conversation', scopeId: bobKey });
    const store = wiki.storeFor(bobKey);
    const page: WikiPage = {
      id: 'entities/birds', type: 'entity', summary: '', updated: '', links: [],
      sources: [hers.id, his.id], body: 'Lark and wren',
    };
    await store.writePage(page);
    await store.writePage({ ...page, id: 'entities/wren', sources: [his.id], body: 'Wren' });
    return { memory, wiki, wikiBrain: leased.wikiBrain, hers, his, store };
  }

  it('deletes the citing page and names only the other source for the next compile', async () => {
    const { memory, wiki, wikiBrain, his, store } = await sharedSource();
    const report = await forgetUserMemory({ memory, wiki, subject: ALICE, agentId: AGENT });
    expect(report.complete).toBe(true);
    expect(report.pages).toEqual({ deleted: 1, failed: [] });
    expect((await store.listPages()).map((page) => page.id)).toEqual(['entities/wren']);
    expect(await memory.tracesStoredBefore('conversation', bobKey, Number.MAX_SAFE_INTEGER)).toEqual([his.id]);
    const rows = await wikiBrain.all<{ rebuild_sources: string }>(
      `SELECT rebuild_sources FROM ${wikiBrain.tables.memory_scopes} WHERE brain_id = ? AND scope = ? AND scope_id = ?`,
      [wikiBrain.brainId, 'conversation', bobKey],
    );
    expect(rows.map((row) => JSON.parse(row.rebuild_sources))).toEqual([[his.id]]);
  });

  it('deletes a page that lists what the person said in a session of somebody else', async () => {
    const { adapter } = await sqlite();
    const memory = await facadeOn(await lease(adapter));
    const wiki = wikiFor(memory);
    const session = conversationScopeKey(AGENT, { kind: 'session', id: 's-1' });
    const said = await memory.remember('Lark', { scope: 'conversation', scopeId: session, metadata: { turnUserId: ALICE.id } });
    const store = wiki.storeFor(bobKey);
    await store.writePage({ id: 'entities/birds', type: 'entity', summary: '', updated: '', links: [], sources: [said.id], body: 'Lark' });

    const report = await forgetUserMemory({ memory, wiki, subject: ALICE, agentId: AGENT });
    expect(report).toMatchObject({ complete: true, pages: { deleted: 1, failed: [] } });
    expect(await store.listPages()).toEqual([]);
  });

  it('keeps a page that was written again without the trace before its delete', async () => {
    const { memory, wiki, his, store } = await sharedSource();
    const lookup = memory.pagesCitingTraces.bind(memory);
    vi.spyOn(memory, 'pagesCitingTraces').mockImplementationOnce(async (ids) => {
      const found = await lookup(ids);
      await store.writePage({ id: 'entities/birds', type: 'entity', summary: '', updated: '', links: [], sources: [his.id], body: 'Wren alone' });
      return found;
    });
    const report = await forgetUserMemory({ memory, wiki, subject: ALICE, agentId: AGENT });
    expect(report).toMatchObject({ complete: true, pages: { deleted: 0, failed: [] } });
    expect((await store.readPage('entities/birds'))?.body.trim()).toBe('Wren alone');
  });

  it('names the sources a page lists when it is deleted, one added since the lookup included', async () => {
    const { memory, wiki, wikiBrain, hers, his, store } = await sharedSource();
    const added = await memory.remember('Heron', { scope: 'conversation', scopeId: bobKey });
    const lookup = memory.pagesCitingTraces.bind(memory);
    vi.spyOn(memory, 'pagesCitingTraces').mockImplementationOnce(async (ids) => {
      const found = await lookup(ids);
      await store.writePage({
        id: 'entities/birds', type: 'entity', summary: '', updated: '', links: [], sources: [hers.id, his.id, added.id], body: 'Lark, wren and heron',
      });
      return found;
    });
    await forgetUserMemory({ memory, wiki, subject: ALICE, agentId: AGENT });
    expect((await store.listPages()).map((page) => page.id)).toEqual(['entities/wren']);
    const row = await wikiBrain.get<{ rebuild_sources: string }>(
      `SELECT rebuild_sources FROM ${wikiBrain.tables.memory_scopes} WHERE brain_id = ? AND scope = ? AND scope_id = ?`,
      [wikiBrain.brainId, 'conversation', bobKey],
    );
    expect((JSON.parse(row!.rebuild_sources) as string[]).sort()).toEqual([his.id, added.id].sort());
  });

  it('finds the same pages for a long list of traces as for a short one', async () => {
    const { memory, hers } = await sharedSource();
    const short = await memory.pagesCitingTraces([hers.id]);
    expect(short.map((page) => page.pageId)).toEqual(['entities/birds']);
    const long = await memory.pagesCitingTraces([...Array.from({ length: 300 }, (_, i) => `trace-${i}`), hers.id]);
    expect(long).toEqual(short);
  });

  it('finds a page again by a source it was given before the delete that failed', async () => {
    const { memory, wiki, store } = await sharedSource();
    const other = await memory.remember('Kestrel', { scope: 'conversation', scopeId: aliceKey });
    const lookup = memory.pagesCitingTraces.bind(memory);
    vi.spyOn(memory, 'pagesCitingTraces').mockImplementationOnce(async (ids) => {
      const found = await lookup(ids);
      await store.writePage({ id: 'entities/birds', type: 'entity', summary: '', updated: '', links: [], sources: [other.id], body: 'Kestrel' });
      return found;
    });
    vi.spyOn(store, 'deletePage').mockRejectedValueOnce(new Error('page busy'));
    const report = await forgetUserMemory({ memory, wiki, subject: ALICE, agentId: AGENT });
    expect(report.pages.failed.map((page) => page.id)).toEqual(['entities/birds']);
    expect(await memory.storedTracesAmong([other.id])).toEqual([]);
    expect(await store.readPage('entities/birds')).not.toBeNull();

    await reapplyTombstones({ memory, wiki, agentId: AGENT });
    expect((await store.listPages()).map((page) => page.id)).toEqual(['entities/wren']);
  });

  it("takes the document a learner's trace was filed from when the trace is deleted again", async () => {
    const { adapter } = await sqlite();
    const leased = await lease(adapter);
    const memory = await facadeOn(leased);
    const { brainId, tables } = leased.wikiBrain;
    const trace = await memory.remember('Lark', { scope: 'user', scopeId: 'alice' });
    await leased.wikiBrain.run(
      `INSERT INTO ${tables.documents} (brain_id, id, path, format, content_hash, chunk_count, ingested_at) VALUES (?, 'doc', 'birds.md', 'md', 'h', 1, 1)`,
      [brainId],
    );
    await leased.wikiBrain.run(
      `INSERT INTO ${tables.document_chunks} (brain_id, id, document_id, trace_id, content, chunk_index) VALUES (?, 'chunk', 'doc', ?, 'Lark', 0)`,
      [brainId, trace.id],
    );
    await memory.forgotten!.markTracesDeleted([trace.id]);

    await reapplyTombstones({ memory, wiki: wikiFor(memory), agentId: AGENT });
    expect(await memory.storedTracesAmong([trace.id])).toEqual([]);
    expect(await leased.wikiBrain.all(`SELECT id FROM ${tables.document_chunks} WHERE brain_id = ?`, [brainId])).toEqual([]);
  });

  it('leaves the rows of a forgotten person to their own deletion, which also takes the documents they name', async () => {
    const { adapter } = await sqlite();
    const memory = await facadeOn(await lease(adapter));
    const wiki = wikiFor(memory);
    const hers = await memory.remember('Lark', { scope: 'conversation', scopeId: aliceKey });
    await memory.forgotten!.markForgotten(ALICE);
    await memory.forgotten!.markTracesDeleted([hers.id]);
    vi.spyOn(memory, 'deleteTraces').mockRejectedValueOnce(new Error('document busy'));

    const [first] = await reapplyTombstones({ memory, wiki, agentId: AGENT });
    expect(first.complete).toBe(false);
    expect(await memory.storedTracesAmong([hers.id])).toHaveLength(1);
    const [second] = await reapplyTombstones({ memory, wiki, agentId: AGENT });
    expect(second.complete).toBe(true);
    expect(await memory.storedTracesAmong([hers.id])).toHaveLength(0);
  });

  for (const { failure, by, again } of [
    { failure: 'delete', by: 'a re-application', again: (on: Pick<ForgetUserMemoryOptions, 'memory' | 'wiki'>) => reapplyTombstones({ ...on, agentId: AGENT }) },
    { failure: 'lookup', by: 'a re-application', again: (on: Pick<ForgetUserMemoryOptions, 'memory' | 'wiki'>) => reapplyTombstones({ ...on, agentId: AGENT }) },
    { failure: 'delete', by: 'the same deletion made again', again: (on: Pick<ForgetUserMemoryOptions, 'memory' | 'wiki'>) => forgetUserMemory({ ...on, subject: ALICE, agentId: AGENT }) },
  ]) {
    it(`a failed page ${failure} is finished by ${by}, though the trace is gone`, async () => {
      const { memory, wiki, hers, his, store } = await sharedSource();
      if (failure === 'delete') vi.spyOn(store, 'deletePage').mockRejectedValueOnce(new Error('page busy'));
      else vi.spyOn(memory, 'pagesCitingTraces').mockRejectedValueOnce(new Error('page busy'));
      const mind = {
        deleteKey: (key: string) => memory.deleteScope('conversation', key),
        deleteTraces: (ids: readonly string[]) => memory.deleteTraces(ids),
      };
      const report = await forgetUserMemory({
        memory, wiki, subject: ALICE, agentId: AGENT, ...(failure === 'lookup' ? { mind } : {}),
      });
      expect(report.complete).toBe(false);
      expect(report.pages.failed).toEqual([{ id: failure === 'delete' ? 'entities/birds' : '(all pages)', reason: 'page busy' }]);
      expect(await memory.storedTracesAmong([hers.id])).toHaveLength(0);
      expect(await memory.forgotten!.deletedTraceIds()).toEqual([hers.id]);
      expect(await store.readPage('entities/birds')).not.toBeNull();

      await again({ memory, wiki });
      expect((await store.listPages()).map((page) => page.id)).toEqual(['entities/wren']);
      expect(await memory.tracesStoredBefore('conversation', bobKey, Number.MAX_SAFE_INTEGER)).toEqual([his.id]);
    });
  }
});

describe('a store delete that fails after the mind ran', () => {
  for (const action of ['replay', 'sweep', 'correction'] as const) {
    it(`${action} reports rows left for a retry and rewrites the index once the mind takes the last row`, async () => {
      const { adapter } = await sqlite();
      const leased = await lease(adapter);
      const brain = leased.wikiBrain;
      const memory = await facadeOn(leased, true);
      const wiki = wikiFor(memory);
      const index = new SqlHnswIndexStorage(adapter, 'brain', JSON.stringify([brain.tablePrefix, brain.brainId]));
      const scope = { scope: 'conversation', scopeId: aliceKey, createdAt: 1 };
      const last = await memory.remember('Wren', scope);
      const ids = [last.id, (await memory.remember('Lark', scope)).id];
      if (action === 'replay') await memory.forgotten!.markTracesDeleted(ids);

      // The first attempt deletes one row and leaves one.
      let retry = false;
      const mind = {
        async deleteTraces(batch: readonly string[]) {
          const taken = retry ? batch : batch.filter((id) => id !== last.id);
          return { deleted: await deleteTraceRows(brain, brain.brainId, taken) };
        },
        evictTraces: vi.fn(async (_ids: readonly string[]) => undefined),
      };
      const options = { memory, wiki, agentId: AGENT, mind };
      const remove = vi.spyOn(memory, 'deleteTraces');
      const attempt = async (traceIds: string[]) => {
        remove.mockRejectedValueOnce(new Error('store busy'));
        if (action === 'replay') {
          await reapplyTombstones(options);
          const lines = events.filter(({ event }) => event === 'memory.tombstone_reapplied');
          expect(lines[lines.length - 1]).toMatchObject({ traces: 1, tracesMissed: retry ? 0 : 1 });
        } else if (action === 'sweep') {
          const result = await sweepRetention({ ...options, retention: { traces: { days: 1 } } });
          expect(result.traces).toBe(1);
        } else {
          const result = await correctSubjectMemory({ ...options, subject: ALICE, correction: { traceIds } });
          expect(result.deleted).toBe(1);
        }
      };

      if (action === 'replay') await attempt(ids);
      else await expect(attempt(ids)).rejects.toMatchObject({ message: 'store busy', deleted: 1 });
      expect((await memory.storedTracesAmong(ids)).map((row) => row.id)).toEqual([last.id]);
      expect(mind.evictTraces).not.toHaveBeenCalled();

      retry = true;
      const before = await index.readGeneration();
      await attempt([last.id]);
      expect(await memory.storedTracesAmong(ids)).toHaveLength(0);
      expect(mind.evictTraces).toHaveBeenCalledOnce();
      expect(mind.evictTraces.mock.calls[0][0]).toEqual([last.id]);
      expect(await index.readGeneration()).not.toBe(before);
    });
  }
});

describe('a compiled page on a SQLite store', () => {
  it('a page whose listed trace is deleted between the write check and the write is taken back once the compile is done', async () => {
    const { adapter } = await sqlite();
    const memory = await facadeOn(await lease(adapter));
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
    const live = await memory.remember('WREN-20', { type: 'episodic', scope: 'conversation', scopeId: bobKey });
    const gone = await memory.remember('FINCH-20', { type: 'episodic', scope: 'conversation', scopeId: bobKey });
    // The trace goes after the page write's check read it, and before the row is written: a store without the write
    // barrier reads the page's traces again once it is written.
    const writeRow = memory.writePageRow.bind(memory);
    vi.spyOn(memory, 'writePageRow').mockImplementationOnce(async (...args: Parameters<typeof writeRow>) => {
      await memory.deleteTraces([gone.id]);
      return writeRow(...args);
    });
    const page: WikiPage = { id: 'entities/birds', type: 'entity', summary: '', updated: '', sources: [live.id, gone.id], body: 'PAGE-BIRDS-RACE', links: [] };
    await wiki.runScope(bobKey, () => wiki.storeFor(bobKey).writePage(page));
    expect(await memory.readPageRow(bobKey, 'entities/birds')).toBeNull();
    expect(events).toContainEqual(expect.objectContaining({ event: 'memory.compile_skipped', reason: 'sources_gone' }));
  });
});

describe('a tombstone copy that asks for better-sqlite3', () => {
  it(
    PASS === 'sqljs-node-single'
      ? gateTitle('B5', 'is refused before any statement where only sql.js can open its file')
      : gateTitle('B5', 'opens its file with better-sqlite3, and refuses a database held in memory'),
    async () => {
      const file = path.join(folder(), 'forgotten.sqlite');
      if (PASS === 'sqljs-node-single') {
        await expect(openForgottenCopy({ path: file, native: true })).rejects.toMatchObject({ code: 'WIKI_BACKEND_UNPROVED' });
        expect(refusals()).toHaveLength(1);
        return;
      }
      const { adapter } = await openForgottenCopy({ path: file, native: true });
      adapters.push(adapter);
      assertBackend(adapter);
      expect(adapter.kind).toBe('better-sqlite3');
      expect(await secureDeleteOf(adapter)).toBe(1);
      // A database held in memory is gone when its adapter closes: refused before it is opened.
      await expect(openForgottenCopy({ path: ':memory:', native: true })).rejects.toMatchObject({ code: 'WIKI_BACKEND_UNPROVED' });
    },
  );
});
