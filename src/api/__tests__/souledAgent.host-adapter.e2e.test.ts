/**
 * A souled agent whose store lives on the host's own adapter (`soulStore: { adapter }`), end to end over the real
 * souledAgent(), agent, generateText, provider manager, Memory store and forgotten-user ledger; only the OpenAI
 * provider class is stubbed (helpers/stubProviders.ts), at its module boundary. The SQLite adapters are opened by the
 * test, as a host opens its own; the PostgreSQL cases run where AGENTOS_TEST_POSTGRES_URL is set, each in a schema of
 * its own.
 *
 * - Each person files and recalls their own turns in the host's database, nothing is written under `memory/.store/`,
 *   and a deletion of one person leaves the other's rows.
 * - An open with no `tombstoneCopy`, with a copy on the store's own adapter, on a database that holds another agent's
 *   memory, or beside a store file left in `memory/.store/` is refused, and the host's adapter stays open and usable.
 *   Another agent's database is refused before anything is written to it; a refusal for any other reason takes
 *   nothing back from the database.
 * - A `tombstoneCopy` whose `adapter` key holds no adapter is refused even beside a `path`: the open would read it as
 *   an adapter's and run with no second copy. On the file store too, a `tombstoneCopy` that is set and names no
 *   copy (`null`, `{}`, an empty or missing path, an `adapter` key holding no adapter) is refused before anything
 *   opens.
 * - A store on the host's adapter needs `retention` and a `tombstoneKey` that holds a key, with or without
 *   `sharedMemory`: the agent counts the people it holds memory of in its own process, and other processes serve the
 *   same database.
 * - `close()` leaves the host's adapters open, and a SQLite adapter deletes securely. A write that reaches the store
 *   once the agent is closed is not stored, though the adapter it would run on is still open; a write already
 *   running at the close finishes, and is taken back when its person was forgotten meanwhile.
 * - A PostgreSQL adapter that reads BIGINT as text is refused before anything opens.
 * - A store whose re-application of the tombstones leaves a forgotten person's rows (the database refused their
 *   deletes) is refused at the open with `MemoryLedgerError` `LEDGER_REAPPLY_FAILED`, the host's adapter left open; it
 *   opens once the deletes go through.
 * - Two agents opened at once on one empty database: at least one open is refused, and the database is left holding
 *   one agent's rows at most. On PostgreSQL, a retention sweep of one person, a deletion of another and a third's turn
 *   run at once on one adapter: each leaves the rows it should, and the agent's transactions on the adapter run one
 *   at a time.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Brain } from '../../cognition/memory/retrieval/store/Brain.js';
vi.mock('../../core/llm/providers/implementations/OpenAIProvider', async () => ({ OpenAIProvider: (await import('./helpers/stubProviders')).stubProviderClass('openai') }));
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pino from 'pino';
import { createPostgresAdapter, resolveStorageAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';
import { souledAgent, type SouledAgent, type SouledAgentOptions } from '../souledAgent';
import { conversationScopeKey } from '../../cognition/memory/retrieval/store/conversationScopeKey';
import { Memory } from '../../cognition/memory/io/facade/Memory';
import { reply, script, type ProviderScript } from './helpers/stubProviders';
import { resetLoggerFactory, setLogger } from '../../core/logging/loggerFactory';
import { globalLLMProviderHealth } from '../../core/safety/LLMProviderHealthRegistry';

/** The runtime every case runs on. */
const RUNTIME = 'legacy' as const;

const POSTGRES_URL = process.env.AGENTOS_TEST_POSTGRES_URL;
/** This run's own mark, in the names of the schemas its PostgreSQL cases make and drop. */
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
/** The schemas this run's PostgreSQL cases made. */
const schemas: string[] = [];

const DAY_MS = 24 * 60 * 60 * 1000;
/** The refusal of a database that holds another agent's memory. */
const ANOTHER_AGENT = /soulStore[\s\S]*another agent/;

let n = 0;
let dir: string;
const opened: SouledAgent[] = [];
const adapters: StorageAdapter[] = [];
/** Every line the library logged in the test, parsed. */
let events: Array<Record<string, unknown>>;
beforeEach(() => {
  globalLLMProviderHealth.reset();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'souled-host-adapter-e2e-'));
  events = [];
  setLogger(
    pino(
      { level: 'debug', base: undefined },
      {
        write(line: string) {
          events.push(JSON.parse(line));
        },
      },
    ),
  );
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  while (opened.length) await opened.pop()!.close().catch(() => undefined);
  while (adapters.length) await adapters.pop()!.close().catch(() => undefined);
  resetLoggerFactory();
  fs.rmSync(dir, { recursive: true, force: true });
});
afterAll(async () => {
  if (!POSTGRES_URL || schemas.length === 0) return;
  const admin = createPostgresAdapter({ connectionString: POSTGRES_URL });
  await admin.open();
  try {
    for (const schema of schemas) await admin.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await admin.close();
  }
});

/** A soul folder of its own for the agent `agentId`. */
function soulOf(agentId: string): string {
  const folder = path.join(dir, agentId);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'SOUL.md'), `---\nname: ${agentId}\nagentId: ${agentId}\n---\nYou are ${agentId}.`);
  return folder;
}
/** The store file a souled agent with no `soulStore` keeps in its soul folder. */
const storeFileOf = (agentId: string) => path.join(dir, agentId, 'memory', '.store', 'memory.sqlite');
/** A tombstone copy on a SQLite file of the test's own, outside the store. */
const copyAt = (name: string) => ({ path: path.join(dir, `${name}.forgotten.sqlite`) });

/** A SQLite adapter on a file of the test's folder, opened as a host opens its own. */
async function sqliteAdapter(name = 'host.sqlite'): Promise<StorageAdapter> {
  const adapter = await resolveStorageAdapter({ filePath: path.join(dir, name), priority: ['better-sqlite3', 'sqljs'], quiet: true });
  adapters.push(adapter);
  return adapter;
}
/** The name of a new schema of this run's own, dropped once the cases have run. */
function newSchema(): string {
  const schema = `souled_host_adapter_${RUN}_${schemas.length}`;
  schemas.push(schema);
  return schema;
}
/**
 * A PostgreSQL adapter whose tables go in `schema`, on a pool of `max` connections; it reads BIGINT as numbers unless
 * `bigintAsText`. A pool of one connection fails a statement that waits 5 seconds for it, so a statement that waits
 * for the connection its own caller holds fails the case instead of hanging it.
 */
async function postgresAdapter(schema: string, bigintAsText = false, max = 5): Promise<StorageAdapter> {
  const adapter = createPostgresAdapter({
    connectionString: POSTGRES_URL!,
    segment: schema,
    max,
    ...(max === 1 ? { connectionTimeoutMillis: 5_000 } : {}),
    ...(bigintAsText ? {} : { typeParsers: { int8: 'number' as const } }),
  });
  await adapter.open();
  adapters.push(adapter);
  return adapter;
}

/** What {@link countingTransactions} saw: the transactions opened on the adapter, and the most that were open at once. */
interface TransactionCount {
  started: number;
  mostAtOnce: number;
}
/**
 * `adapter` with its transactions counted. Each transaction opened through the returned handle is held for a moment
 * before its statements run, so two opened together overlap, and the count keeps the most that were open at once.
 * Every other call reaches the adapter as it is.
 */
function countingTransactions(adapter: StorageAdapter): { adapter: StorageAdapter; count: TransactionCount } {
  const count: TransactionCount = { started: 0, mostAtOnce: 0 };
  let open = 0;
  const transaction = async <T>(fn: (trx: StorageAdapter) => Promise<T>): Promise<T> => {
    count.started += 1;
    open += 1;
    count.mostAtOnce = Math.max(count.mostAtOnce, open);
    try {
      return await adapter.transaction(async (trx) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return fn(trx);
      });
    } finally {
      open -= 1;
    }
  };
  const counted = new Proxy(adapter, {
    get(target, property) {
      if (property === 'transaction') return transaction;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { adapter: counted, count };
}

/**
 * `adapter` with its statements recorded: the SQL of each read (`get`, `all`) and of everything else (`run`, `exec`,
 * and `transaction`, recorded as `BEGIN`). Every call reaches the adapter as it is.
 */
function recordingStatements(adapter: StorageAdapter): { adapter: StorageAdapter; read: string[]; written: string[] } {
  const read: string[] = [];
  const written: string[] = [];
  const recorded = new Proxy(adapter, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      const call = (value as (...args: unknown[]) => unknown).bind(target);
      const into =
        property === 'get' || property === 'all'
          ? read
          : property === 'run' || property === 'exec' || property === 'transaction'
            ? written
            : undefined;
      if (!into) return call;
      return (...args: unknown[]) => {
        into.push(property === 'transaction' ? 'BEGIN' : String(args[0]));
        return call(...args);
      };
    },
  });
  return { adapter: recorded, read, written };
}

/** A souled agent on the stubbed provider that may keep several people's memory. */
async function open(agentId: string, extra: Partial<SouledAgentOptions> = {}): Promise<{ a: SouledAgent; s: ProviderScript }> {
  const apiKey = `k-souled-host-adapter-${++n}`;
  const s = script('openai', apiKey, { whole: true, replies: Array.from({ length: 40 }, (_, i) => reply.text(`Noted ${n}-${i}.`)) });
  const a = await souledAgent({
    runtime: RUNTIME,
    provider: 'openai',
    model: 'stub-model',
    apiKey,
    fallbackProviders: [],
    soul: soulOf(agentId),
    retention: { traces: 'until-deletion' },
    tombstoneKey: 'k-souled-host-adapter',
    ...extra,
  } as unknown as SouledAgentOptions);
  opened.push(a);
  return { a, s };
}
/** Closes an agent the case is done with, before the next open on the same database. */
async function closed(a: SouledAgent): Promise<void> {
  opened.splice(opened.indexOf(a), 1);
  await a.close();
}

const userKey = (id: string) => conversationScopeKey('aria-1', { kind: 'user', id });
/** The live conversation traces of agent aria-1 under one key, read through the host's adapter. */
const tracesUnder = (adapter: StorageAdapter, key: string) =>
  adapter.all<{ id: string; content: string }>(
    "SELECT id, content FROM memory_traces WHERE brain_id = ? AND scope = 'conversation' AND scope_id = ? AND deleted = 0",
    ['aria-1', key],
  );
/** The brain ids the database's `brain_meta` holds, sorted; none while the table does not exist. */
async function brainsIn(adapter: StorageAdapter): Promise<string[]> {
  let rows: Array<{ brain_id: string }>;
  try {
    rows = await adapter.all<{ brain_id: string }>('SELECT DISTINCT brain_id FROM brain_meta');
  } catch {
    return [];
  }
  return rows.map((row) => row.brain_id).sort();
}
/** The host's adapter still answers. */
async function answers(adapter: StorageAdapter): Promise<void> {
  expect(Number((await adapter.get<{ n: number | string }>('SELECT 1 AS n'))?.n)).toBe(1);
}

/** One turn of a user, and a wait until both of its traces (the user's text and the reply) are stored. */
async function turn(a: SouledAgent, adapter: StorageAdapter, sessionId: string, userId: string, text: string): Promise<void> {
  const before = (await tracesUnder(adapter, userKey(userId))).length;
  await a.session(sessionId, { userId }).send(text);
  await vi.waitFor(async () => expect((await tracesUnder(adapter, userKey(userId))).length).toBeGreaterThanOrEqual(before + 2), {
    timeout: 8_000,
  });
}

/** The recall block one model call was sent: the user-role message that opens with `<memory_recall>`; none when the turn recalled nothing. */
const recallBlockIn = (call: ProviderScript['seen'][number]): string => {
  const block = call.messages.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('<memory_recall>'));
  return block ? (block.content as unknown as string) : '';
};

/**
 * Two people on agent aria-1 with its store on `adapter`: each files and recalls their own turns there, a deletion of
 * one leaves the other's rows, and a new agent on the same adapter recalls what is left.
 */
async function keepsEachPersonsMemory(adapter: StorageAdapter): Promise<void> {
  const { a, s } = await open('aria-1', { soulStore: { adapter }, tombstoneCopy: copyAt('aria') });
  await turn(a, adapter, 's1', 'alice', 'My canary is LARK-7.');
  await turn(a, adapter, 's2', 'bob', 'My canary is WREN-2.');
  // The store is the host's database: nothing is written under memory/.store/.
  expect(fs.existsSync(storeFileOf('aria-1'))).toBe(false);
  expect(JSON.stringify(await tracesUnder(adapter, userKey('alice')))).toContain('LARK-7');
  expect(JSON.stringify(await tracesUnder(adapter, userKey('bob')))).toContain('WREN-2');

  await a.session('s3', { userId: 'alice' }).send('What is my canary?');
  expect(recallBlockIn(s.seen.at(-1)!)).toContain('LARK-7');
  expect(recallBlockIn(s.seen.at(-1)!)).not.toContain('WREN-2');
  await a.session('s4', { userId: 'bob' }).send('What is my canary?');
  expect(recallBlockIn(s.seen.at(-1)!)).toContain('WREN-2');
  expect(recallBlockIn(s.seen.at(-1)!)).not.toContain('LARK-7');

  expect((await a.forgetUser!('alice')).complete).toBe(true);
  await closed(a);
  await answers(adapter);
  expect(await tracesUnder(adapter, userKey('alice'))).toEqual([]);
  expect(JSON.stringify(await adapter.all('SELECT content FROM memory_traces WHERE brain_id = ?', ['aria-1']))).not.toContain('LARK-7');
  expect(JSON.stringify(await tracesUnder(adapter, userKey('bob')))).toContain('WREN-2');

  // The memory outlives the agent: the next one on the same database recalls what is left.
  const { a: again, s: next } = await open('aria-1', { soulStore: { adapter }, tombstoneCopy: copyAt('aria') });
  await again.session('s5', { userId: 'bob' }).send('What is my canary?');
  expect(recallBlockIn(next.seen.at(-1)!)).toContain('WREN-2');
  await again.session('s6', { userId: 'alice' }).send('What is my canary?');
  expect(recallBlockIn(next.seen.at(-1)!)).not.toContain('LARK-7');
}

/** Every conversation trace of agent aria-1 under one key, soft-deleted ones included, read through the host's adapter. */
const rowsUnder = async (adapter: StorageAdapter, key: string): Promise<string[]> =>
  (await adapter.all<{ content: string }>('SELECT content FROM memory_traces WHERE brain_id = ? AND scope_id = ?', ['aria-1', key])).map(
    (row) => row.content,
  );

/** What a case needs to make the database refuse, and then allow again, the deletes of one conversation key's traces. */
interface RefusedDeletes {
  refuse(key: string): Promise<void>;
  allow(): Promise<void>;
}

/**
 * A store whose re-application of the tombstones leaves a forgotten person's rows is not opened. The database refuses
 * the deletes of alice's traces, so her deletion leaves them behind her tombstone; the next open refuses with
 * `MemoryLedgerError` `LEDGER_REAPPLY_FAILED`, writes one `memory.ledger_refused` line and leaves the host's adapter
 * open. Once the database lets the deletes through, the open deletes her rows and serves bob, though its report names
 * stores no deletion reaches (a conversation's own history, the organization's memory).
 */
async function refusesOpenOverForgottenRows(adapter: StorageAdapter, deletes: RefusedDeletes, silent = false): Promise<void> {
  const { a } = await open('aria-1', { soulStore: { adapter }, tombstoneCopy: copyAt('aria') });
  await turn(a, adapter, 's1', 'alice', 'My canary is LARK-7.');
  await turn(a, adapter, 's2', 'bob', 'My canary is WREN-2.');
  await deletes.refuse(userKey('alice'));
  const report = await a.forgetUser!('alice');
  // A delete the database refuses with an error leaves the deletion incomplete; one it skips without an error does not.
  if (!silent) expect(report.complete).toBe(false);
  await closed(a);
  expect(JSON.stringify(await rowsUnder(adapter, userKey('alice')))).toContain('LARK-7');

  events.length = 0;
  await expect(open('aria-1', { soulStore: { adapter }, tombstoneCopy: copyAt('aria') })).rejects.toMatchObject({
    name: 'MemoryLedgerError',
    code: 'LEDGER_REAPPLY_FAILED',
  });
  expect(events.filter((line) => line.event === 'memory.ledger_refused')).toEqual([
    expect.objectContaining({ type: 'MemoryLedgerError', code: 'LEDGER_REAPPLY_FAILED' }),
  ]);
  await answers(adapter);
  expect(JSON.stringify(await rowsUnder(adapter, userKey('alice')))).toContain('LARK-7');

  await deletes.allow();
  const { a: again, s } = await open('aria-1', { soulStore: { adapter }, tombstoneCopy: copyAt('aria') });
  expect(await rowsUnder(adapter, userKey('alice'))).toEqual([]);
  await again.session('s3', { userId: 'bob' }).send('What is my canary?');
  expect(recallBlockIn(s.seen.at(-1)!)).toContain('WREN-2');
  await closed(again);
}

/** The deletes of a key's traces refused by a SQLite trigger, with an error or, `silent`, skipped without one. */
const sqliteRefusedDeletes = (adapter: StorageAdapter, silent = false): RefusedDeletes => ({
  refuse: (key) =>
    adapter.exec(
      `CREATE TRIGGER refuse_forgotten_delete BEFORE DELETE ON memory_traces WHEN OLD.scope_id = '${key.replace(/'/g, "''")}'
       BEGIN SELECT ${silent ? 'RAISE(IGNORE)' : "RAISE(ABORT, 'refused')"}; END`,
    ),
  allow: () => adapter.exec('DROP TRIGGER refuse_forgotten_delete'),
});

/**
 * The deletes of a key's traces refused by a PostgreSQL trigger in the adapter's schema, with an error or, `silent`,
 * skipped without one (the row trigger returns no row).
 */
const postgresRefusedDeletes = (adapter: StorageAdapter, silent = false): RefusedDeletes => ({
  refuse: async (key) => {
    await adapter.exec(
      silent
        ? 'CREATE FUNCTION refuse_forgotten_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$'
        : "CREATE FUNCTION refuse_forgotten_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$",
    );
    await adapter.exec(
      `CREATE TRIGGER refuse_forgotten_delete BEFORE DELETE ON memory_traces FOR EACH ROW
       WHEN (OLD.scope_id = '${key.replace(/'/g, "''")}') EXECUTE FUNCTION refuse_forgotten_delete()`,
    );
  },
  allow: async () => {
    await adapter.exec('DROP TRIGGER refuse_forgotten_delete ON memory_traces');
    await adapter.exec('DROP FUNCTION refuse_forgotten_delete()');
  },
});

/**
 * Two agents with different ids opened at once on one empty database, through `first` and `second`: at least one open
 * is refused, both adapters still answer, and the database holds the brain of the agent that opened, or none.
 */
async function refusesOneOfTwoAtOnce(first: StorageAdapter, second: StorageAdapter): Promise<void> {
  const ids = ['aria-1', 'juno-2'] as const;
  const outcomes = await Promise.allSettled([
    open(ids[0], { soulStore: { adapter: first }, tombstoneCopy: copyAt(ids[0]) }),
    open(ids[1], { soulStore: { adapter: second }, tombstoneCopy: copyAt(ids[1]) }),
  ]);
  expect(outcomes.filter((outcome) => outcome.status === 'rejected').length).toBeGreaterThanOrEqual(1);
  await answers(first);
  await answers(second);
  const survivors = ids.filter((_, at) => outcomes[at].status === 'fulfilled');
  // A refused open leaves no row of its own behind: the agent that opened is the database's one agent.
  expect(await brainsIn(first)).toEqual(survivors);
}

async function protectsPrefixedBrain(adapter: StorageAdapter): Promise<void> {
  const old = await Brain.openWithAdapter(adapter, { brainId: 'original', tablePrefix: 'agentos_brain_' });
  const statements = recordingStatements(adapter);
  await expect(open('new-agent', {
    soulStore: { adapter: statements.adapter },
    tombstoneCopy: copyAt('new-agent'),
  })).rejects.toThrow(ANOTHER_AGENT);
  expect(statements.written).toEqual([]);
  expect(fs.existsSync(copyAt('new-agent').path)).toBe(false);
  const { a: restored } = await open('original', { soulStore: { adapter }, tombstoneCopy: copyAt('original') });
  await restored.session('restored', { userId: 'owner' }).send('A fixture turn.');
  await closed(restored);
  expect(await adapter.get(`SELECT 1 AS n FROM ${old.tables.memory_traces} WHERE brain_id = ? LIMIT 1`, [old.brainId])).toEqual({ n: 1 });
}

async function refusesCustomPrefix(adapter: StorageAdapter): Promise<void> {
  await Brain.openWithAdapter(adapter, { brainId: 'original', tablePrefix: 'tenant_' });
  const statements = recordingStatements(adapter);
  await expect(open('new-agent', {
    soulStore: { adapter: statements.adapter },
    tombstoneCopy: copyAt('new-agent'),
  })).rejects.toThrow(ANOTHER_AGENT);
  expect(statements.written).toEqual([]);
  expect(fs.existsSync(copyAt('new-agent').path)).toBe(false);
}

async function ignoresHostBrainLikeTable(adapter: StorageAdapter): Promise<void> {
  await adapter.exec('CREATE TABLE host_memory_traces (brain_id TEXT, value TEXT)');
  await adapter.run('INSERT INTO host_memory_traces VALUES (?, ?)', ['host', 'fixture']);
  const { a } = await open('original', { soulStore: { adapter }, tombstoneCopy: copyAt('original') });
  await closed(a);
  expect(await adapter.all('SELECT value FROM host_memory_traces')).toEqual([{ value: 'fixture' }]);
}

describe(`a souled agent's store on the host's adapter, on runtime ${RUNTIME}`, () => {
  it('ignores a host table with a Brain-like name on SQLite', async () => {
    await ignoresHostBrainLikeTable(await sqliteAdapter());
  });
  it('refuses another agent’s custom-prefix Brain before writing on SQLite', async () => {
    await refusesCustomPrefix(await sqliteAdapter());
  });
  it('protects and reopens the prefixed store on the host’s adapter', async () => {
    await protectsPrefixedBrain(await sqliteAdapter());
  });

  it("keeps each person's memory on the host's SQLite adapter, and a deletion of one leaves the other's", async () => {
    await keepsEachPersonsMemory(await sqliteAdapter());
  });

  it("refuses to open, with LEDGER_REAPPLY_FAILED, a store on the host's SQLite adapter whose re-application leaves a forgotten person's rows", async () => {
    const adapter = await sqliteAdapter();
    await refusesOpenOverForgottenRows(adapter, sqliteRefusedDeletes(adapter));
  });

  it("refuses to open a store on the host's SQLite adapter whose database skips a forgotten person's deletes without an error", async () => {
    const adapter = await sqliteAdapter();
    await refusesOpenOverForgottenRows(adapter, sqliteRefusedDeletes(adapter, true), true);
  });

  it("refuses each bad open and leaves the host's adapter open", async () => {
    const adapter = await sqliteAdapter();

    // No tombstone copy: the default copy is a file on one machine, and a store on an adapter usually serves several.
    await expect(open('aria-1', { soulStore: { adapter } })).rejects.toThrow(TypeError);
    await expect(open('aria-1', { soulStore: { adapter } })).rejects.toThrow(/tombstoneCopy/);
    // A copy option that names neither a file nor an adapter is no copy either: the store never opens with none.
    await expect(open('aria-1', { soulStore: { adapter }, tombstoneCopy: {} as never })).rejects.toThrow(TypeError);
    await expect(open('aria-1', { soulStore: { adapter }, tombstoneCopy: { adapter: undefined } as never })).rejects.toThrow(TypeError);
    await expect(open('aria-1', { soulStore: { adapter }, tombstoneCopy: { path: '' } })).rejects.toThrow(TypeError);
    await answers(adapter);
    expect(await brainsIn(adapter)).toEqual([]);

    // A copy on the store's own adapter is no second copy.
    const own = await sqliteAdapter('own.sqlite');
    await expect(open('aria-1', { soulStore: { adapter: own }, tombstoneCopy: { adapter: own } })).rejects.toMatchObject({ code: 'COPY_UNAVAILABLE' });
    await answers(own);
    // The database is still this agent's: the refused open took back nothing, so an open of the same agent that is
    // live on it at that moment keeps the rows of its brain. The agent opens there once its copy is a second one.
    expect(await brainsIn(own)).toEqual(['aria-1']);
    const { a: retried } = await open('aria-1', { soulStore: { adapter: own }, tombstoneCopy: copyAt('own') });
    await closed(retried);

    // A database that holds another agent's memory: the tombstone ledger is database-wide.
    const { a: other } = await open('juno-2', { soulStore: { adapter }, tombstoneCopy: copyAt('juno') });
    await other.session('j1', { userId: 'carol' }).send('My canary is TERN-4.');
    await closed(other);
    await answers(adapter);
    const statements = recordingStatements(adapter);
    await expect(open('aria-1', { soulStore: { adapter: statements.adapter }, tombstoneCopy: copyAt('aria') })).rejects.toThrow(ANOTHER_AGENT);
    await answers(adapter);
    expect(await brainsIn(adapter)).toEqual(['juno-2']);
    // Refused before anything opened: the other agent's database was read and never written, no transaction was
    // opened on it, and no copy file was made for the refused agent.
    expect(statements.written).toEqual([]);
    expect(statements.read.length).toBeGreaterThan(0);
    expect(fs.existsSync(copyAt('aria').path)).toBe(false);
    // The agent whose database it is opens again.
    const { a: owner } = await open('juno-2', { soulStore: { adapter }, tombstoneCopy: copyAt('juno') });
    await closed(owner);

    // A store file left in memory/.store/: the memory it holds would be out of reach of every call on the new store.
    const { a: onFile } = await open('kira-3');
    await onFile.session('k1', { userId: 'dana' }).send('My canary is SWIFT-9.');
    await closed(onFile);
    expect(fs.existsSync(storeFileOf('kira-3'))).toBe(true);
    const fresh = await sqliteAdapter('fresh.sqlite');
    await expect(open('kira-3', { soulStore: { adapter: fresh }, tombstoneCopy: copyAt('kira') })).rejects.toThrow(storeFileOf('kira-3'));
    await answers(fresh);
    // Refused before anything opened: no table was made on the host's adapter, and no copy file.
    expect(await fresh.all("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
    expect(fs.existsSync(copyAt('kira').path)).toBe(false);
  });

  it("closes nothing of the host's: close() leaves its adapters open, and a SQLite adapter deletes securely", async () => {
    const adapter = await sqliteAdapter();
    const copy = await sqliteAdapter('copy.sqlite');
    await adapter.exec('PRAGMA secure_delete = OFF');
    const { a } = await open('aria-1', { soulStore: { adapter }, tombstoneCopy: { adapter: copy } });
    await turn(a, adapter, 's1', 'alice', 'My canary is LARK-7.');
    expect(Number(Object.values((await adapter.get<Record<string, number>>('PRAGMA secure_delete'))!)[0])).toBe(1);
    await closed(a);

    await answers(adapter);
    await answers(copy);
    // The host goes on using its database: the store's rows are there to read, and a write lands.
    expect(JSON.stringify(await tracesUnder(adapter, userKey('alice')))).toContain('LARK-7');
    await adapter.exec('CREATE TABLE host_owned (id INTEGER)');
    await adapter.run('INSERT INTO host_owned (id) VALUES (?)', [1]);
    expect(await adapter.all('SELECT id FROM host_owned')).toEqual([{ id: 1 }]);
  });

  it('refuses a PostgreSQL adapter that reads BIGINT as text, before anything opens', async () => {
    const statements: string[] = [];
    const record = (sql: string) => {
      statements.push(sql);
    };
    const textIntegers = {
      kind: 'postgres',
      capabilities: new Set(['transactions']),
      open: async () => undefined,
      close: async () => undefined,
      get: async (sql: string) => {
        record(sql);
        return { n: '1' };
      },
      all: async (sql: string) => {
        record(sql);
        return [];
      },
      run: async (sql: string) => {
        record(sql);
        return { changes: 0 };
      },
      exec: async (sql: string) => {
        record(sql);
      },
      transaction: async () => {
        throw new Error('no transaction was expected');
      },
    } as unknown as StorageAdapter;

    await expect(open('aria-1', { soulStore: { adapter: textIntegers }, tombstoneCopy: copyAt('aria') })).rejects.toThrow(
      /soulStore[\s\S]*typeParsers: \{ int8: 'number' \}/,
    );
    // The probe is the one statement the refused adapter ran, and no copy file was made.
    expect(statements).toHaveLength(1);
    expect(fs.existsSync(copyAt('aria').path)).toBe(false);
    expect(fs.existsSync(storeFileOf('aria-1'))).toBe(false);
  });

  it('refuses at least one of two agents opened at once on one empty SQLite database', async () => {
    // Two connections on one file, as two processes hold them.
    await refusesOneOfTwoAtOnce(await sqliteAdapter('shared.sqlite'), await sqliteAdapter('shared.sqlite'));
  });

  it('refuses a tombstoneCopy whose adapter key holds no adapter, even beside a path, before anything opens', async () => {
    const adapter = await sqliteAdapter();
    const beside = copyAt('aria').path;

    // The open reads an option that has an `adapter` key as an adapter's, whatever else it holds: with none there,
    // the store would open with no second copy of its tombstones, though a path was named.
    await expect(open('aria-1', { soulStore: { adapter }, tombstoneCopy: { path: beside, adapter: undefined } as never })).rejects.toThrow(TypeError);
    await expect(open('aria-1', { soulStore: { adapter }, tombstoneCopy: { path: beside, adapter: null } as never })).rejects.toThrow(/tombstoneCopy/);
    // An object with none of an adapter's calls is no adapter: the store would make its tables before the ledger
    // failed on the copy.
    await expect(open('aria-1', { soulStore: { adapter }, tombstoneCopy: { adapter: {} } as never })).rejects.toThrow(/soulStore needs tombstoneCopy/);
    await answers(adapter);
    // Refused before anything opened: no table on the host's adapter, and no copy file.
    expect(await adapter.all("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
    expect(fs.existsSync(beside)).toBe(false);

    // An option that holds an adapter is an adapter's, with or without a path beside it.
    const copy = await sqliteAdapter('copy.sqlite');
    const { a } = await open('aria-1', { soulStore: { adapter }, tombstoneCopy: { path: beside, adapter: copy } as never });
    await closed(a);
    expect(fs.existsSync(beside)).toBe(false);
    await answers(copy);
  });

  it('refuses, on the file store too, a tombstoneCopy that names no copy, before anything opens', async () => {
    // A copy option built from configuration that is not there ({ path: process.env.X } with X unset) names no copy.
    // The open would keep the second copy in the default file inside the store's own folder, which a restore of that
    // folder replaces, in a file named by an empty path, or nowhere.
    const beside = copyAt('beside').path;
    // An `adapter` key that holds an object with none of an adapter's calls names no adapter either: the store would
    // open its database before the ledger failed on the copy.
    const namesNothing = [null, {}, { path: undefined }, { path: '' }, { adapter: undefined }, { adapter: {} }, { path: beside, adapter: undefined }];
    for (const [i, tombstoneCopy] of namesNothing.entries()) {
      await expect(open(`nemo-${i}`, { tombstoneCopy: tombstoneCopy as never })).rejects.toThrow(/souledAgent: tombstoneCopy names no copy/);
      // Refused before anything opened: no store folder in the soul's folder.
      expect(fs.existsSync(path.join(dir, `nemo-${i}`, 'memory', '.store'))).toBe(false);
    }
    expect(fs.existsSync(beside)).toBe(false);

    // A copy that names a file opens there, and an agent that leaves the option out keeps the default file.
    const { a: named } = await open('nemo-file', { tombstoneCopy: copyAt('nemo-file') });
    await closed(named);
    expect(fs.existsSync(copyAt('nemo-file').path)).toBe(true);
    const { a: byDefault } = await open('nemo-default');
    await closed(byDefault);
    expect(fs.existsSync(path.join(dir, 'nemo-default', 'memory', '.store', 'forgotten.sqlite'))).toBe(true);
  });

  it("needs retention and tombstoneKey on the host's adapter, with or without sharedMemory", async () => {
    const adapter = await sqliteAdapter();
    const onHost = { soulStore: { adapter }, tombstoneCopy: copyAt('aria') };
    const onePerson = { as: 'owner', reason: 'one-persons-machine' as const };

    // The agent counts the people it holds memory of in its own process. A store in the host's database is served by
    // several processes, and each would let its own first person in with no retention period and no tombstone key.
    await expect(open('aria-1', { ...onHost, retention: undefined })).rejects.toThrow(TypeError);
    await expect(open('aria-1', { ...onHost, retention: undefined })).rejects.toThrow(/soulStore[\s\S]*retention/);
    await expect(open('aria-1', { ...onHost, tombstoneKey: undefined })).rejects.toThrow(TypeError);
    await expect(open('aria-1', { ...onHost, tombstoneKey: undefined })).rejects.toThrow(/soulStore[\s\S]*tombstoneKey/);
    await expect(open('aria-1', { ...onHost, retention: undefined, tombstoneKey: undefined })).rejects.toThrow(TypeError);
    // A key that holds nothing is no key: the store would open with unkeyed tombstones.
    await expect(open('aria-1', { ...onHost, tombstoneKey: null as never })).rejects.toThrow(/soulStore[\s\S]*tombstoneKey/);
    // sharedMemory does not lift the rule: two processes that name different users would each open the empty store as
    // one person's.
    await expect(open('aria-1', { ...onHost, retention: undefined, tombstoneKey: undefined, sharedMemory: onePerson })).rejects.toThrow(TypeError);
    await answers(adapter);
    // Refused before anything opened: no table on the host's adapter, and no copy file.
    expect(await adapter.all("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
    expect(fs.existsSync(copyAt('aria').path)).toBe(false);

    // With both, one person's own store opens on the host's adapter and files that person's turns.
    const { a } = await open('aria-1', { ...onHost, sharedMemory: onePerson });
    await turn(a, adapter, 's1', 'owner', 'My canary is LARK-7.');
    expect(JSON.stringify(await tracesUnder(adapter, userKey('owner')))).toContain('LARK-7');
  });

  it("stores nothing once the agent is closed: a write its screen hook held past close() is not stored, and the host's adapters still answer", async () => {
    const adapter = await sqliteAdapter();
    const copy = await sqliteAdapter('copy.sqlite');
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { a } = await open('aria-1', {
      soulStore: { adapter },
      tombstoneCopy: { adapter: copy },
      pendingWritesTimeoutMs: 50,
      screen: async (text: string) => {
        await held;
        return text;
      },
    });
    const remember = vi.spyOn(a.memory!, 'remember');
    await a.session('s1', { userId: 'alice' }).send('My canary is LARK-7.');
    await closed(a);
    // close() waited 50 ms for the turn's two writes, which the hook still holds, and went on without them.
    expect(remember).not.toHaveBeenCalled();
    expect(await tracesUnder(adapter, userKey('alice'))).toEqual([]);

    // The hook answers once the agent is closed, and both writes reach the store. Its adapter is the host's and still
    // open, so nothing but the closed store itself stops them: it stores neither.
    release();
    await vi.waitFor(() => expect(remember).toHaveBeenCalledTimes(2), { timeout: 8_000 });
    await Promise.allSettled(remember.mock.results.map((result) => result.value as Promise<unknown>));
    expect(await tracesUnder(adapter, userKey('alice'))).toEqual([]);
    expect(JSON.stringify(await adapter.all('SELECT content FROM memory_traces WHERE brain_id = ?', ['aria-1']))).not.toContain('LARK-7');
    // The closed store's other calls that add to it are refused the same way: a graph entity, a relation, a page.
    await expect(a.memory!.addEntity({ label: 'late' })).rejects.toThrow(/closed/);
    await expect(a.memory!.addRelation({ sourceId: 'late-a', targetId: 'late-b' })).rejects.toThrow(/closed/);
    await expect(a.memory!.writePageRow(userKey('alice'), { pageId: 'late', content: 'Late.', contentHash: 'late' })).rejects.toThrow(/closed/);
    await answers(adapter);
    await answers(copy);
  });

  it('takes back a write that was already running when close() gave up waiting, once its person is forgotten meanwhile', async () => {
    const host = await sqliteAdapter();
    const copy = await sqliteAdapter('copy.sqlite');
    // The host's adapter with one statement held: the registry row a trace's write files again once the trace itself
    // is stored. Every other call reaches the adapter as it is.
    let hold: Promise<void> | undefined;
    let release!: () => void;
    let reached!: () => void;
    const stored = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const adapter = new Proxy(host, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        const call = (value as (...args: unknown[]) => unknown).bind(target);
        if (property !== 'run') return call;
        return async (...args: unknown[]) => {
          if (hold && String(args[0]).includes('INSERT INTO memory_scopes') && (await tracesUnder(target, userKey('alice'))).length > 0) {
            const held = hold;
            hold = undefined;
            reached();
            await held;
          }
          return call(...args);
        };
      },
    });
    const { a } = await open('aria-1', { soulStore: { adapter }, tombstoneCopy: { adapter: copy }, pendingWritesTimeoutMs: 50, compile: false });
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await a.session('s1', { userId: 'alice' }).send('My canary is LARK-7.');
    // The user's text is in the store, and its write has not finished.
    await stored;
    expect(JSON.stringify(await tracesUnder(host, userKey('alice')))).toContain('LARK-7');
    // close() waits 50 ms for that write and goes on without it.
    await closed(a);

    // Alice is forgotten while the write is still running, as another process on the same database forgets her. The
    // write finds her tombstone once it has finished, and takes its trace back through the closed store.
    expect(await a.memory!.markForgotten({ kind: 'user', id: 'alice' })).toMatchObject({ written: true });
    release();
    await vi.waitFor(async () => expect(await tracesUnder(host, userKey('alice'))).toEqual([]), { timeout: 8_000 });
    expect(JSON.stringify(await host.all('SELECT content FROM memory_traces WHERE brain_id = ?', ['aria-1']))).not.toContain('LARK-7');
    await answers(host);
    await answers(copy);
  });
});

describe.skipIf(!POSTGRES_URL)(`a souled agent's store on a PostgreSQL adapter, on runtime ${RUNTIME}`, () => {
  it('ignores a host table with a Brain-like name on PostgreSQL', async () => {
    await ignoresHostBrainLikeTable(await postgresAdapter(newSchema()));
  });
  it('refuses another agent’s custom-prefix Brain before writing on PostgreSQL', async () => {
    await refusesCustomPrefix(await postgresAdapter(newSchema()));
  });
  it('protects and reopens the prefixed store on the host’s adapter', async () => {
    await protectsPrefixedBrain(await postgresAdapter(newSchema()));
  });

  it("keeps each person's memory on the host's PostgreSQL adapter, and a deletion of one leaves the other's", async () => {
    await keepsEachPersonsMemory(await postgresAdapter(newSchema()));
  });

  it("refuses to open, with LEDGER_REAPPLY_FAILED, a store on the host's PostgreSQL adapter whose re-application leaves a forgotten person's rows", async () => {
    const adapter = await postgresAdapter(newSchema());
    await refusesOpenOverForgottenRows(adapter, postgresRefusedDeletes(adapter));
  });

  it("refuses to open a store on the host's PostgreSQL adapter whose database skips a forgotten person's deletes without an error", async () => {
    const adapter = await postgresAdapter(newSchema());
    await refusesOpenOverForgottenRows(adapter, postgresRefusedDeletes(adapter, true), true);
  });

  it('refuses an adapter opened without the int8 parser, and leaves it open', async () => {
    const adapter = await postgresAdapter(newSchema(), true);
    await expect(open('aria-1', { soulStore: { adapter }, tombstoneCopy: copyAt('aria') })).rejects.toThrow(/typeParsers/);
    await answers(adapter);
  });

  it('serves the agent on a pool of one connection: open, turns, an empty reapply, close, a second open and a deletion', async () => {
    const adapter = await postgresAdapter(newSchema(), false, 1);
    const { a } = await open('aria-1', { soulStore: { adapter }, tombstoneCopy: copyAt('aria') });
    await turn(a, adapter, 's1', 'alice', 'My canary is LARK-7.');
    await turn(a, adapter, 's2', 'bob', 'My canary is WREN-2.');
    // A host that never forgot anyone: the reapply holds the store's write barrier on the pool's one connection.
    expect(await a.applyTombstones!()).toHaveLength(0);
    await closed(a);

    const { a: again } = await open('aria-1', { soulStore: { adapter }, tombstoneCopy: copyAt('aria') });
    expect((await again.forgetUser!('alice')).complete).toBe(true);
    expect(await tracesUnder(adapter, userKey('alice'))).toEqual([]);
    expect(JSON.stringify(await tracesUnder(adapter, userKey('bob')))).toContain('WREN-2');
    await closed(again);
    await answers(adapter);
  });

  it("deletes again, on a pool of one connection, a trace the ledger records as deleted in another Brain on the adapter", async () => {
    const adapter = await postgresAdapter(newSchema(), false, 1);
    const { a } = await open('aria-1', { soulStore: { adapter }, tombstoneCopy: copyAt('aria') });
    await turn(a, adapter, 's1', 'bob', 'My canary is WREN-2.');
    // Another Brain on the adapter, holding a trace the ledger is about to record as deleted.
    const other = await Memory.createWithAdapter(adapter, { brainId: 'other-brain', graph: false, selfImprove: false, leaveAdapterOpen: true });
    let bees: string;
    try {
      bees = (await other.remember('BEES-2', { scope: 'conversation', scopeId: conversationScopeKey('other-agent', { kind: 'user', id: 'bob' }) })).id;
    } finally {
      await other.close();
    }
    await a.memory!.forgotten!.markTracesDeleted([bees]);
    events.length = 0;
    // The re-application reads that Brain through a view of its own while it holds the barrier on the pool's connection.
    await a.applyTombstones!();
    expect(await adapter.all('SELECT id FROM memory_traces WHERE brain_id = ?', ['other-brain'])).toEqual([]);
    expect(events.filter((line) => line.event === 'memory.deletion_step_skipped')).toEqual([]);
    expect(JSON.stringify(await tracesUnder(adapter, userKey('bob')))).toContain('WREN-2');
    await closed(a);
    await answers(adapter);
  });

  it("refuses, through a second handle on a pool of its own, a turn's write and a direct write for a person the first handle forgot", async () => {
    const schema = newSchema();
    const one = await postgresAdapter(schema);
    const two = await postgresAdapter(schema);
    const { a } = await open('aria-1', { soulStore: { adapter: one }, tombstoneCopy: copyAt('aria') });
    const { a: b } = await open('aria-1', { soulStore: { adapter: two }, tombstoneCopy: copyAt('aria') });
    await turn(a, one, 's1', 'alice', 'My canary is LARK-7.');
    await turn(b, two, 's2', 'bob', 'My canary is WREN-2.');
    expect((await a.forgetUser!('alice')).complete).toBe(true);

    // The second handle reads her tombstone after its lock: her turn files nothing, and a direct write throws.
    await b.session('s3', { userId: 'alice' }).send('My canary is LARK-8.');
    await expect(b.memory!.remember('LARK-9', { scope: 'conversation', scopeId: userKey('alice') })).rejects.toThrow(/forgotten/i);
    await turn(b, two, 's4', 'bob', 'My other canary is WREN-3.');
    expect(await tracesUnder(two, userKey('alice'))).toEqual([]);
    expect(events.filter((line) => line.event === 'memory.write_refused' && line.reason === 'forgotten').length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(await tracesUnder(one, userKey('bob')))).toContain('WREN-3');
  });

  it('refuses at least one of two agents opened at once on one empty database', async () => {
    const schema = newSchema();
    await refusesOneOfTwoAtOnce(await postgresAdapter(schema), await postgresAdapter(schema));
  });

  it('runs a sweep of one person, a deletion of another and a turn of a third at once, one transaction at a time, and each leaves the rows it should', async () => {
    const { adapter, count } = countingTransactions(await postgresAdapter(newSchema()));
    const { a } = await open('aria-1', { soulStore: { adapter }, tombstoneCopy: copyAt('aria'), retention: { traces: { days: 1 } } });
    await turn(a, adapter, 's1', 'alice', 'My canary is LARK-7.');
    await turn(a, adapter, 's2', 'bob', 'My canary is WREN-2.');
    // Alice's memory from three days ago, past the one-day period.
    for (let i = 0; i < 3; i += 1) {
      await adapter.run(
        `INSERT INTO memory_traces
           (brain_id, id, type, scope, content, embedding, strength, created_at,
            last_accessed, retrieval_count, tags, emotions, metadata, deleted, scope_id)
         VALUES (?, ?, 'episodic', 'conversation', ?, NULL, 1.0, ?, NULL, 0, '[]', '{}', '{}', 0, ?)`,
        ['aria-1', `old-${i}`, `My old boat was HERON-${i}.`, Date.now() - 3 * DAY_MS, userKey('alice')],
      );
    }

    count.started = 0;
    count.mostAtOnce = 0;
    const [swept, report] = await Promise.all([
      a.sweepRetention!(),
      a.forgetUser!('bob'),
      turn(a, adapter, 's3', 'carol', 'My canary is TERN-4.'),
    ]);
    expect(swept.traces).toBeGreaterThanOrEqual(3);
    expect(report.complete).toBe(true);
    expect(await tracesUnder(adapter, userKey('bob'))).toEqual([]);
    const alice = JSON.stringify(await tracesUnder(adapter, userKey('alice')));
    expect(alice).toContain('LARK-7');
    expect(alice).not.toContain('HERON');
    expect(JSON.stringify(await tracesUnder(adapter, userKey('carol')))).toContain('TERN-4');
    await closed(a);
    await answers(adapter);
    // The sweep, the deletion, the turn and the close each opened transactions on the adapter, and no two were open
    // at once: the agent runs its own one after another.
    expect(count.started).toBeGreaterThanOrEqual(3);
    expect(count.mostAtOnce).toBe(1);

    // The count sees an overlap where there is one: two transactions the host opens itself on the same adapter object
    // are outside the agent's order.
    count.mostAtOnce = 0;
    await Promise.all([
      adapter.transaction((trx) => trx.get('SELECT 1 AS n')),
      adapter.transaction((trx) => trx.get('SELECT 1 AS n')),
    ]);
    expect(count.mostAtOnce).toBe(2);
  });
});
